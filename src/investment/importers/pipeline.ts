/**
 * @file pipeline.ts
 * @description 投資模組券商交易匯入預覽與原子寫入管線
 * 負責：
 * 1. 呼叫註冊外掛解析與格式檢核
 * 2. 與既有資料庫事件比對產生重複警示（預設略過，支援手動切換強匯）
 * 3. 全時間序帳務重放防呆驗證（阻擋資金不足、超賣與無效公司行動）
 * 4. 賣出事件自動執行 FIFO 預配對與標記 allocationMode: 'fifo'
 * 5. 在單一 IndexedDB 交易中原子寫入，並將同批買賣之臨時批次 ID 映射為真實資料庫 ID
 */

import { db } from '@/db';
import {
  investmentDb,
  type InvestmentDatabase,
} from '@/db/investmentDb';
import {
  EVENT_TYPE_PRIORITY,
  replayLedger,
} from '@/investment/engine/ledgerEngine';
import {
  deleteSyncedDailyRecord,
  syncInvestmentEventToDaily,
} from '@/investment/utils/dailySync';
import {
  normalizeEventIncomeCategoryForFingerprint,
  normalizeEventTradeKindForFingerprint,
  type InvestmentEvent,
  type LedgerIssue,
  type LotAllocationItem,
} from '@/types/investment';
import { getBrokerImportPluginById } from './registry';
import type {
  BrokerImportPreviewResult,
  CommitBrokerImportOptions,
  CommitBrokerImportResult,
  ImportDailySyncDefaults,
  ImportRowDailySyncMeta,
  PreviewBrokerImportOptions,
  PreviewImportRow,
} from './types';

/**
 * 將字串正規化為大寫修剪形式（用於幣別與標的比對）
 */
function normUpper(value: string | undefined): string {
  return (value ?? '').trim().toUpperCase();
}

/**
 * 將數值正規化為有限數字或 null
 */
function normNum(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 建立用於重複交易偵測之事件內容指紋
 * 忽略資料庫主鍵、時間戳記、備註，並正規化預設手續費與稅費欄位
 */
function buildImportDuplicateFingerprint(
  event: Pick<
    InvestmentEvent,
    | 'accountId'
    | 'date'
    | 'type'
    | 'tradeKind'
    | 'incomeCategory'
    | 'currency'
    | 'amount'
    | 'twdEquivalent'
    | 'targetAccountId'
    | 'fromCurrency'
    | 'fromAmount'
    | 'toCurrency'
    | 'toAmount'
    | 'symbol'
    | 'quantity'
    | 'unitPrice'
    | 'fee'
    | 'feeCurrency'
    | 'tax'
    | 'actionKind'
    | 'ratioNumerator'
    | 'ratioDenominator'
    | 'externalRefHash'
  >,
): string {
  const defaultFeeCurrency =
    event.type === 'fx_exchange'
      ? normUpper(event.fromCurrency ?? event.currency)
      : normUpper(event.currency);

  return JSON.stringify({
    accountId: event.accountId,
    date: event.date.trim(),
    type: event.type,
    tradeKind: normalizeEventTradeKindForFingerprint(event),
    incomeCategory: normalizeEventIncomeCategoryForFingerprint(event),
    currency: normUpper(event.currency),
    amount: normNum(event.amount),
    twdEquivalent: normNum(event.twdEquivalent),
    targetAccountId: normNum(event.targetAccountId),
    fromCurrency: normUpper(event.fromCurrency),
    fromAmount: normNum(event.fromAmount),
    toCurrency: normUpper(event.toCurrency),
    toAmount: normNum(event.toAmount),
    symbol: normUpper(event.symbol),
    quantity: normNum(event.quantity),
    unitPrice: normNum(event.unitPrice),
    fee: normNum(event.fee ?? 0) ?? 0,
    feeCurrency: normUpper(event.feeCurrency) || defaultFeeCurrency,
    tax: normNum(event.tax ?? 0) ?? 0,
    actionKind: event.actionKind ?? '',
    ratioNumerator: normNum(event.ratioNumerator),
    ratioDenominator: normNum(event.ratioDenominator),
    externalRefHash: (event.externalRefHash ?? '').trim().toLowerCase(),
  });
}

/**
 * 依確定性時間序與事件類型優先序排序待寫入項目，確保同批買進先於賣出寫入
 */
function sortCommitEntriesDeterministically<T extends { event: Omit<InvestmentEvent, 'id'>; tempId: number }>(
  entries: T[],
): T[] {
  return [...entries].sort((a, b) => {
    const dateCmp = a.event.date.localeCompare(b.event.date);
    if (dateCmp !== 0) return dateCmp;

    const prioA = EVENT_TYPE_PRIORITY[a.event.type] ?? 99;
    const prioB = EVENT_TYPE_PRIORITY[b.event.type] ?? 99;
    if (prioA !== prioB) return prioA - prioB;

    // 臨時 ID 為遞減負數（-1, -2, ...），反向比較可保持原 CSV 列順序
    return b.tempId - a.tempId;
  });
}

/**
 * 彙整待寫入事件與外部傳入標的字典清單，去重並補齊缺漏名稱
 */
function mergeSymbolsToUpsert(
  events: Array<Pick<InvestmentEvent, 'symbol' | 'assetName'>>,
  explicitItems: Array<{ symbol: string; assetName?: string }> = [],
): Array<{ symbol: string; assetName?: string }> {
  const symbolUpsertMap = new Map<string, string | undefined>();
  for (const ev of events) {
    const cleanSym = ev.symbol?.trim();
    if (!cleanSym) continue;
    const cleanName = ev.assetName?.trim() || undefined;
    if (!symbolUpsertMap.has(cleanSym) || (!symbolUpsertMap.get(cleanSym) && cleanName)) {
      symbolUpsertMap.set(cleanSym, cleanName);
    }
  }
  for (const item of explicitItems) {
    const cleanSym = item.symbol?.trim();
    if (!cleanSym) continue;
    const cleanName = item.assetName?.trim() || undefined;
    if (!symbolUpsertMap.has(cleanSym) || cleanName) {
      symbolUpsertMap.set(cleanSym, cleanName);
    }
  }
  return Array.from(symbolUpsertMap.entries()).map(([symbol, assetName]) => ({
    symbol,
    ...(assetName ? { assetName } : {}),
  }));
}

/**
 * 合併單列 CSV 日常同步中繼設定與批次預設值（單列有填寫時優先採用單列設定）
 */
function mergeDailySyncMeta(
  rowMeta?: ImportRowDailySyncMeta,
  defaults?: ImportDailySyncDefaults,
): ImportRowDailySyncMeta | undefined {
  if (!rowMeta) return undefined;
  const category = rowMeta.category?.trim() || defaults?.category?.trim() || undefined;
  const paymentMethod = rowMeta.paymentMethod?.trim() || defaults?.paymentMethod?.trim() || undefined;
  const incomeSource = rowMeta.incomeSource?.trim() || defaults?.incomeSource?.trim() || undefined;
  const merchant = rowMeta.merchant?.trim() || defaults?.merchant?.trim() || undefined;

  return {
    targetDailyType: rowMeta.targetDailyType,
    dailySyncType: rowMeta.dailySyncType,
    ...(category !== undefined ? { category } : {}),
    ...(paymentMethod !== undefined ? { paymentMethod } : {}),
    ...(incomeSource !== undefined ? { incomeSource } : {}),
    ...(merchant !== undefined ? { merchant } : {}),
  };
}

/**
 * 驗證合併批次預設值後之日常同步設定是否齊全
 */
function validateMergedDailySyncMeta(meta: ImportRowDailySyncMeta): string[] {
  const errors: string[] = [];
  if (!meta.category?.trim()) {
    errors.push('啟用同步至日常帳本時，必須指定日常分類（可於 CSV 填寫或由精靈批次補齊）');
  }
  if (meta.targetDailyType === 'expense' && !meta.paymentMethod?.trim()) {
    errors.push('同步至日常支出帳本時，必須指定支付方式（可於 CSV 填寫或由精靈批次補齊）');
  }
  if (meta.targetDailyType === 'income' && !meta.incomeSource?.trim()) {
    errors.push('同步至日常收入帳本時，必須指定收入來源（可於 CSV 填寫或由精靈批次補齊）');
  }
  return errors;
}

/**
 * 預覽券商或標準 CSV 匯入結果
 * 執行格式檢查、重複列偵測、全時間序帳務重放防呆及賣出 FIFO 預配對
 *
 * @param options - 匯入預覽設定參數
 * @returns 完整匯入預覽與檢核結果
 */
export async function previewBrokerImport(
  options: PreviewBrokerImportOptions,
): Promise<BrokerImportPreviewResult> {
  const {
    pluginId,
    rawData,
    accountId,
    existingAccounts,
    existingEvents,
    forceIncludeDuplicateIndices = [],
    dailySyncDefaults,
    dailySyncOverridesByRowIndex,
    disabledDailySyncRowIndices = [],
    symbolByNameMap,
    extraEvents = [],
    symbolsToUpsert: inputSymbolsToUpsert = [],
  } = options;
  const disabledDailySyncSet = new Set(disabledDailySyncRowIndices);

  const plugin = getBrokerImportPluginById(pluginId);
  if (!plugin) {
    return {
      valid: false,
      pluginId,
      accountId,
      fileErrors: [`找不到指定的匯入格式外掛：${pluginId}`],
      rows: [],
      duplicateCount: 0,
      eventsToCommit: [],
      ledgerIssues: [],
    };
  }

  const targetAccount = existingAccounts.find((a) => a.id === accountId);
  const fileErrors: string[] = [];
  if (!targetAccount) {
    fileErrors.push(`找不到目標投資帳戶 (ID: ${accountId})`);
  }

  const parseResult = await plugin.parse(rawData, { symbolByNameMap });
  fileErrors.push(...parseResult.errors);

  // 建立既有事件重複指紋對照表（映射至既有事件 ID）與同帳戶既有公司行動去重鍵
  const existingFingerprintMap = new Map<string, number>();
  const existingCorpActionKeys = new Set<string>();
  for (const ev of existingEvents) {
    if (ev.accountId !== accountId) continue;
    const fp = buildImportDuplicateFingerprint(ev);
    if (!existingFingerprintMap.has(fp) && ev.id !== undefined) {
      existingFingerprintMap.set(fp, ev.id);
    }
    if (ev.type === 'corporate_action' && ev.symbol) {
      existingCorpActionKeys.add(
        `${ev.date.trim()}__${normUpper(ev.symbol)}__${ev.actionKind ?? ''}`,
      );
    }
  }

  const forceSet = new Set(forceIncludeDuplicateIndices);
  const now = Date.now();
  const previewRows: PreviewImportRow[] = [];
  let duplicateCount = 0;

  interface CandidateCommitEntry {
    rowIndex: number;
    tempId: number;
    event: Omit<InvestmentEvent, 'id'>;
    dailySyncMeta?: ImportRowDailySyncMeta;
  }
  const candidateEntries: CandidateCommitEntry[] = [];

  for (const parsedRow of parseResult.rows) {
    if (parsedRow.errors.length > 0 || !parsedRow.event) {
      previewRows.push({
        rowIndex: parsedRow.rowIndex,
        lineNumber: parsedRow.lineNumber,
        rawRow: parsedRow.rawRow,
        ...(parsedRow.dailySyncMeta ? { dailySyncMeta: parsedRow.dailySyncMeta } : {}),
        errors: [...parsedRow.errors],
        isDuplicate: false,
        included: false,
      });
      continue;
    }

    const isDailySyncDisabled = disabledDailySyncSet.has(parsedRow.rowIndex);
    const rowOverride =
      !isDailySyncDisabled && parsedRow.dailySyncMeta
        ? dailySyncOverridesByRowIndex?.[parsedRow.rowIndex]
        : undefined;
    const effectiveRowMeta = isDailySyncDisabled
      ? undefined
      : parsedRow.dailySyncMeta && rowOverride
        ? {
            ...parsedRow.dailySyncMeta,
            ...('category' in rowOverride ? { category: rowOverride.category } : {}),
            ...('paymentMethod' in rowOverride ? { paymentMethod: rowOverride.paymentMethod } : {}),
            ...('incomeSource' in rowOverride ? { incomeSource: rowOverride.incomeSource } : {}),
            ...('merchant' in rowOverride ? { merchant: rowOverride.merchant } : {}),
          }
        : parsedRow.dailySyncMeta;
    const mergedMeta = mergeDailySyncMeta(effectiveRowMeta, dailySyncDefaults);
    const dailySyncErrors = mergedMeta ? validateMergedDailySyncMeta(mergedMeta) : [];

    const fullEvent: Omit<InvestmentEvent, 'id'> = {
      ...parsedRow.event,
      accountId,
      createdAt: now + parsedRow.rowIndex,
      updatedAt: now + parsedRow.rowIndex,
      ...(parsedRow.event.type === 'sell' ? { allocationMode: 'fifo' as const } : {}),
    };

    if (dailySyncErrors.length > 0) {
      previewRows.push({
        rowIndex: parsedRow.rowIndex,
        lineNumber: parsedRow.lineNumber,
        rawRow: parsedRow.rawRow,
        event: fullEvent,
        ...(mergedMeta ? { dailySyncMeta: mergedMeta } : {}),
        errors: dailySyncErrors,
        isDuplicate: false,
        included: false,
      });
      continue;
    }

    const fp = buildImportDuplicateFingerprint(fullEvent);
    const matchedExistingId = existingFingerprintMap.get(fp);
    const isDuplicate = matchedExistingId !== undefined;
    if (isDuplicate) {
      duplicateCount += 1;
    }

    const included = !isDuplicate || forceSet.has(parsedRow.rowIndex);

    previewRows.push({
      rowIndex: parsedRow.rowIndex,
      lineNumber: parsedRow.lineNumber,
      rawRow: parsedRow.rawRow,
      event: fullEvent,
      ...(mergedMeta ? { dailySyncMeta: mergedMeta } : {}),
      errors: [],
      isDuplicate,
      duplicateOfEventId: matchedExistingId,
      included,
    });

    if (included) {
      // 使用安全之遞減負數作為同批預配對臨時識別碼，與真實資料庫正數 ID 隔離
      const tempId = -(candidateEntries.length + 1);
      candidateEntries.push({
        rowIndex: parsedRow.rowIndex,
        tempId,
        event: fullEvent,
        ...(mergedMeta ? { dailySyncMeta: mergedMeta } : {}),
      });
    }
  }

  // 合併額外附加事件（例如市場建議股票分割事件），檢查指紋與同日公司行動去重後參與重放與寫入
  const seenExtraFingerprints = new Set<string>();
  const seenCorpActionKeys = new Set<string>(existingCorpActionKeys);
  for (const entry of candidateEntries) {
    if (entry.event.type === 'corporate_action' && entry.event.symbol) {
      seenCorpActionKeys.add(
        `${entry.event.date.trim()}__${normUpper(entry.event.symbol)}__${entry.event.actionKind ?? ''}`,
      );
    }
  }

  for (let i = 0; i < extraEvents.length; i += 1) {
    const rawExtra = extraEvents[i];
    const extraEvent: Omit<InvestmentEvent, 'id'> = {
      ...rawExtra,
      accountId,
      createdAt: rawExtra.createdAt ?? now + parseResult.rows.length + i,
      updatedAt: rawExtra.updatedAt ?? now + parseResult.rows.length + i,
    };

    const extraFp = buildImportDuplicateFingerprint(extraEvent);
    if (existingFingerprintMap.has(extraFp) || seenExtraFingerprints.has(extraFp)) {
      continue;
    }

    if (extraEvent.type === 'corporate_action' && extraEvent.symbol) {
      const corpKey = `${extraEvent.date.trim()}__${normUpper(extraEvent.symbol)}__${extraEvent.actionKind ?? ''}`;
      if (seenCorpActionKeys.has(corpKey)) {
        continue;
      }
      seenCorpActionKeys.add(corpKey);
    }

    seenExtraFingerprints.add(extraFp);
    const tempId = -(candidateEntries.length + 1);
    candidateEntries.push({
      rowIndex: -(i + 1),
      tempId,
      event: extraEvent,
    });
  }

  // 依確定性順序排列待寫入事件並以臨時負數 ID 執行全時間序帳務重放
  const sortedEntries = sortCommitEntriesDeterministically(candidateEntries);
  const simulatedIncomingEvents: InvestmentEvent[] = sortedEntries.map((entry) => ({
    ...entry.event,
    id: entry.tempId,
  }));

  const replayResult = replayLedger(existingAccounts, [
    ...existingEvents,
    ...simulatedIncomingEvents,
  ]);

  // 從重放結果中擷取每筆待寫入賣出事件所計算出的 FIFO 配對結果
  const realizedByTempSellId = new Map<number, LotAllocationItem[]>();
  for (const trade of replayResult.realizedTrades) {
    if (trade.sellEventId < 0) {
      realizedByTempSellId.set(
        trade.sellEventId,
        trade.allocations.map((alloc) => ({
          buyEventId: alloc.buyEventId,
          quantity: alloc.quantity,
        })),
      );
    }
  }

  // 依原始順序將預配對結果回填至 eventsToCommit 與預覽列
  const allocationsByRowIndex = new Map<number, LotAllocationItem[]>();
  const orderedEntriesByCommitOrder = sortedEntries.map((entry) => {
    if (entry.event.type !== 'sell') {
      return entry;
    }
    const fifoAllocations = realizedByTempSellId.get(entry.tempId) ?? [];
    allocationsByRowIndex.set(entry.rowIndex, fifoAllocations);
    return {
      ...entry,
      event: {
        ...entry.event,
        allocationMode: 'fifo' as const,
        lotAllocations: fifoAllocations,
      },
    };
  });

  for (const row of previewRows) {
    if (row.event?.type === 'sell' && allocationsByRowIndex.has(row.rowIndex)) {
      row.event = {
        ...row.event,
        allocationMode: 'fifo',
        lotAllocations: allocationsByRowIndex.get(row.rowIndex),
      };
    }
  }

  const hasRowErrors = previewRows.some((row) => row.errors.length > 0);
  const ledgerIssues: LedgerIssue[] = replayResult.issues;
  const valid =
    fileErrors.length === 0 &&
    !hasRowErrors &&
    replayResult.valid;

  // 彙整並去重隨本次匯入需同步 upsert 至本機標的字典之項目
  const symbolsToUpsert = mergeSymbolsToUpsert(
    orderedEntriesByCommitOrder.map((entry) => entry.event),
    inputSymbolsToUpsert,
  );

  return {
    valid,
    pluginId,
    accountId,
    fileErrors,
    ...(parseResult.warnings && parseResult.warnings.length > 0
      ? { warnings: parseResult.warnings }
      : {}),
    ...(parseResult.unresolvedSymbols && parseResult.unresolvedSymbols.length > 0
      ? { unresolvedSymbols: parseResult.unresolvedSymbols }
      : {}),
    ...(symbolsToUpsert.length > 0 ? { symbolsToUpsert } : {}),
    rows: previewRows,
    duplicateCount,
    eventsToCommit: orderedEntriesByCommitOrder.map((entry) => entry.event),
    commitDailySyncMetas: orderedEntriesByCommitOrder.map((entry) => entry.dailySyncMeta),
    dailySyncDefaults,
    commitTempIds: orderedEntriesByCommitOrder.map((entry) => entry.tempId),
    ledgerIssues,
    replayResult,
  };
}

/**
 * 清理事件物件中的負數臨時批次 ID 與巢狀屬性，確保寫入 IndexedDB 時為純物件
 */
function buildPersistableEvent(
  rawEvent: Omit<InvestmentEvent, 'id'>,
  tempToRealBuyIdMap: Map<number, number>,
): Omit<InvestmentEvent, 'id'> {
  const cloned: Omit<InvestmentEvent, 'id'> = { ...rawEvent };
  if (cloned.type === 'sell') {
    cloned.allocationMode = 'fifo';
    if (Array.isArray(rawEvent.lotAllocations)) {
      cloned.lotAllocations = rawEvent.lotAllocations.map((alloc) => {
        const mappedBuyId =
          alloc.buyEventId < 0
            ? (tempToRealBuyIdMap.get(alloc.buyEventId) ?? alloc.buyEventId)
            : alloc.buyEventId;
        return {
          buyEventId: Number(mappedBuyId),
          quantity: Number(alloc.quantity),
        };
      });
    }
  }
  return cloned;
}

/**
 * 將通過預覽檢核的交易事件原子性寫入投資資料庫，並支援跨庫日常消費／收入同步與失敗補償清理
 *
 * 跨庫交易順序：
 * 1. 先以記憶體 replayLedger 進行防呆預檢，未過則不觸及任何資料庫。
 * 2. 於進入投資庫 Dexie transaction 前，先寫入日常帳本並追蹤已建紀錄清單。
 * 3. 再進入投資庫單一原子交易寫入投資事件（含回填 syncedDailyType / syncedDailyRecordId）。
 * 4. 若任一步失敗（包含投資庫 transaction 回滾），於 catch 逐筆補償刪除已建日常紀錄，確保零孤兒紀錄。
 *
 * @param options - 匯入寫入參數
 * @returns 原子寫入結果
 */
export async function commitBrokerImport(
  options: CommitBrokerImportOptions,
): Promise<CommitBrokerImportResult> {
  const {
    accountId,
    previewResult,
    dbInstance = investmentDb,
    dailyDb = db,
    dailySyncDefaults,
  } = options;

  if (
    !previewResult.valid ||
    previewResult.fileErrors.length > 0 ||
    previewResult.rows.some((r) => r.errors.length > 0) ||
    previewResult.ledgerIssues.length > 0
  ) {
    const errors = [
      ...previewResult.fileErrors,
      ...previewResult.ledgerIssues.map((i) => i.message),
    ];
    if (errors.length === 0) {
      errors.push('匯入預覽包含格式或帳務驗證錯誤，已阻擋寫入');
    }
    return {
      success: false,
      importedCount: 0,
      errors,
      ledgerIssues: previewResult.ledgerIssues,
    };
  }

  if (previewResult.eventsToCommit.length === 0) {
    return {
      success: true,
      importedCount: 0,
      errors: [],
    };
  }

  const effectiveDefaults = dailySyncDefaults ?? previewResult.dailySyncDefaults;
  const createdDailyRecords: Array<{ type: 'expense' | 'income'; id: number }> = [];

  try {
    // 1. 交易前先行讀取快照並執行記憶體全時間序重放檢核，避免誤寫入日常庫
    const [preCheckAccounts, preCheckEvents] = await Promise.all([
      dbInstance.accounts.toArray(),
      dbInstance.events.toArray(),
    ]);
    const accountName =
      preCheckAccounts.find((a) => a.id === accountId)?.name ?? '投資帳戶';

    const commitItems = previewResult.eventsToCommit.map((ev, idx) => ({
      tempId: previewResult.commitTempIds?.[idx] ?? -(idx + 1),
      event: { ...ev, accountId },
      dailySyncMeta: mergeDailySyncMeta(
        previewResult.commitDailySyncMetas?.[idx],
        effectiveDefaults,
      ),
    }));
    const sortedCommitItems = sortCommitEntriesDeterministically(commitItems);

    const preSimulatedEvents: InvestmentEvent[] = sortedCommitItems.map((item) => ({
      ...item.event,
      id: item.tempId,
    }));
    const preCheck = replayLedger(preCheckAccounts, [
      ...preCheckEvents,
      ...preSimulatedEvents,
    ]);
    if (!preCheck.valid) {
      return {
        success: false,
        importedCount: 0,
        errors: preCheck.issues.map((i) => i.message),
        ledgerIssues: preCheck.issues,
      };
    }

    // 2. 進入投資庫 Dexie transaction 前先寫入日常帳本（避免跨庫 TransactionInactiveError）
    const itemsWithDailyLink: typeof sortedCommitItems = [];
    for (const item of sortedCommitItems) {
      if (!item.dailySyncMeta) {
        itemsWithDailyLink.push(item);
        continue;
      }

      const meta = item.dailySyncMeta;
      const validationErrors = validateMergedDailySyncMeta(meta);
      if (validationErrors.length > 0) {
        throw new Error(validationErrors.join('；'));
      }

      const syncRes = await syncInvestmentEventToDaily(
        { ...item.event, id: item.tempId },
        {
          enabled: true,
          targetDailyType: meta.targetDailyType,
          category: meta.category ?? '',
          paymentMethod: meta.paymentMethod,
          incomeSource: meta.incomeSource,
          merchant: meta.merchant,
          accountName,
        },
        dailyDb,
      );

      if (syncRes) {
        createdDailyRecords.push({
          type: syncRes.syncedDailyType,
          id: syncRes.syncedDailyRecordId,
        });
        itemsWithDailyLink.push({
          ...item,
          event: {
            ...item.event,
            syncedDailyType: syncRes.syncedDailyType,
            syncedDailyRecordId: syncRes.syncedDailyRecordId,
          },
        });
      } else {
        itemsWithDailyLink.push(item);
      }
    }

    let importedCount = 0;

    // 彙整本次交易結束前需同步 upsert 至本機標的字典之資料
    const symbolsToUpsertList = mergeSymbolsToUpsert(
      itemsWithDailyLink.map((item) => item.event),
      previewResult.symbolsToUpsert,
    );

    const txTables = [
      dbInstance.accounts,
      dbInstance.events,
      ...(dbInstance.symbols ? [dbInstance.symbols] : []),
    ];

    // 3. 進入單一投資資料庫原子交易寫入投資事件並安全 upsert 標的字典
    await dbInstance.transaction('rw', txTables, async () => {
      const currentAccounts = await dbInstance.accounts.toArray();
      const currentEvents = await dbInstance.events.toArray();

      const simulatedEvents: InvestmentEvent[] = itemsWithDailyLink.map((item) => ({
        ...item.event,
        id: item.tempId,
      }));

      const liveCheck = replayLedger(currentAccounts, [...currentEvents, ...simulatedEvents]);
      if (!liveCheck.valid) {
        const msg = liveCheck.issues.map((i) => i.message).join('；') || '帳務時間序重放檢核未通過';
        throw new Error(msg);
      }

      // 重新由即時重放結果取得最新賣出 FIFO 配對
      const liveFifoMap = new Map<number, LotAllocationItem[]>();
      for (const trade of liveCheck.realizedTrades) {
        if (trade.sellEventId < 0) {
          liveFifoMap.set(
            trade.sellEventId,
            trade.allocations.map((alloc) => ({
              buyEventId: alloc.buyEventId,
              quantity: alloc.quantity,
            })),
          );
        }
      }

      const tempToRealIdMap = new Map<number, number>();

      for (const item of itemsWithDailyLink) {
        const eventWithLatestAlloc: Omit<InvestmentEvent, 'id'> =
          item.event.type === 'sell'
            ? {
                ...item.event,
                allocationMode: 'fifo',
                lotAllocations: liveFifoMap.get(item.tempId) ?? item.event.lotAllocations,
              }
            : item.event;

        const persistable = buildPersistableEvent(eventWithLatestAlloc, tempToRealIdMap);

        // 雙重確認賣出配對中不殘留任何尚未映射的負數臨時買進 ID
        if (
          persistable.type === 'sell' &&
          persistable.lotAllocations?.some((alloc) => alloc.buyEventId <= 0)
        ) {
          throw new Error('賣出事件之同批買進批次關聯映射異常，已終止匯入');
        }

        const realId = (await dbInstance.events.add(persistable)) as number;
        tempToRealIdMap.set(item.tempId, realId);
        importedCount += 1;
      }

      // 單一原子交易內安全 upsert 標的字典（不存在才新增；已存在但無名稱時補寫名稱）
      if (dbInstance.symbols && symbolsToUpsertList.length > 0) {
        const upsertNow = Date.now();
        for (const { symbol, assetName } of symbolsToUpsertList) {
          const existingSym = await dbInstance.symbols.where('symbol').equals(symbol).first();
          if (!existingSym) {
            await dbInstance.symbols.add({
              symbol,
              ...(assetName ? { assetName } : {}),
              updatedAt: upsertNow,
            });
          } else if (existingSym.id !== undefined && !existingSym.assetName?.trim() && assetName) {
            await dbInstance.symbols.update(existingSym.id, {
              assetName,
              updatedAt: upsertNow,
            });
          }
        }
      }
    });

    return {
      success: true,
      importedCount,
      errors: [],
    };
  } catch (err) {
    // 4. 失敗補償清理：逐筆刪除已建立的日常帳本紀錄，確保零孤兒紀錄
    for (const rec of createdDailyRecords) {
      try {
        await deleteSyncedDailyRecord(rec.type, rec.id, dailyDb);
      } catch {
        // 單筆補償失敗不中斷其餘已建紀錄清理
      }
    }

    return {
      success: false,
      importedCount: 0,
      errors: [err instanceof Error ? err.message : '原子寫入投資資料庫時發生未知錯誤'],
    };
  }
}
