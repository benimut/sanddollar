/**
 * @file investmentBackup.ts
 * @description Sanddollar 投資模組獨立本機 JSON 備份還原與 CSV 報表匯出工具
 * 核心職責：
 * 1. 獨立匯出投資資料庫四張資料表（accounts、events、priceSnapshots、fxSnapshots），與日常記帳庫完全隔離
 * 2. 純唯讀合併差異預覽（previewInvestmentBackupImport）與全時間序防呆檢查
 * 3. 安全合併寫入與嚴格 ID 重編（包含 accountId、targetAccountId 與 lotAllocations[].buyEventId）
 * 4. 交易明細與已實現損益 UTF-8 BOM CSV 匯出
 */

import { investmentDb, type InvestmentDatabase } from '@/db/investmentDb';
import { EVENT_TYPE_PRIORITY, replayLedger } from '@/investment/engine/ledgerEngine';
import { ensureUtf8Bom, formatCsvRow } from '@/investment/importers/utils';
import {
  normalizeEventIncomeCategoryForFingerprint,
  normalizeEventTradeKindForFingerprint,
  type InvestmentAccount,
  type InvestmentEvent,
  type InvestmentSymbolRecord,
  type MarketFxSnapshot,
  type MarketPriceSnapshot,
  type RealizedTrade,
} from '@/types/investment';

/**
 * 投資備份 JSON 檔案標準格式
 */
export interface InvestmentBackupPayload {
  version: number;
  exportedAt: string;
  data: {
    accounts: InvestmentAccount[];
    events: InvestmentEvent[];
    priceSnapshots: MarketPriceSnapshot[];
    fxSnapshots: MarketFxSnapshot[];
    symbols?: InvestmentSymbolRecord[];
  };
}

/**
 * 投資資料表筆數統計
 */
export interface InvestmentBackupTableCounts {
  accounts: number;
  events: number;
  priceSnapshots: number;
  fxSnapshots: number;
  symbols?: number;
}

/**
 * 投資備份合併匯入差異預覽內容
 */
export interface InvestmentBackupPreviewData {
  exportedAt?: string;
  toAdd: {
    accounts: Array<Omit<InvestmentAccount, 'id'>>;
    events: Array<Omit<InvestmentEvent, 'id'>>;
    priceSnapshots: Array<Omit<MarketPriceSnapshot, 'id'>>;
    fxSnapshots: Array<Omit<MarketFxSnapshot, 'id'>>;
    symbols?: Array<Omit<InvestmentSymbolRecord, 'id'>>;
  };
  toAddCount: InvestmentBackupTableCounts;
  skippedCount: InvestmentBackupTableCounts;
  totalToAdd: number;
  totalSkipped: number;
}

/**
 * 投資備份預覽回傳結果
 */
export interface InvestmentBackupPreviewResult {
  success: boolean;
  preview?: InvestmentBackupPreviewData;
  error?: string;
}

/**
 * 投資備份合併匯入執行結果
 */
export interface InvestmentBackupImportResult {
  success: boolean;
  importedCount: InvestmentBackupTableCounts;
  skippedCount: InvestmentBackupTableCounts;
  error?: string;
}

/**
 * 內部用規劃項目（包含負數臨時識別碼，供交易內嚴格 ID 重編）
 */
interface PlannedMergeContext {
  exportedAt?: string;
  accountsToAdd: Array<{ tempId: number; record: Omit<InvestmentAccount, 'id'> }>;
  eventsToAdd: Array<{ tempId: number; record: Omit<InvestmentEvent, 'id'> }>;
  priceSnapshotsToAdd: Array<Omit<MarketPriceSnapshot, 'id'>>;
  fxSnapshotsToAdd: Array<Omit<MarketFxSnapshot, 'id'>>;
  symbolsToAdd: Array<Omit<InvestmentSymbolRecord, 'id'>>;
  toAddCount: InvestmentBackupTableCounts;
  skippedCount: InvestmentBackupTableCounts;
}

function createEmptyCounts(): InvestmentBackupTableCounts {
  return {
    accounts: 0,
    events: 0,
    priceSnapshots: 0,
    fxSnapshots: 0,
    symbols: 0,
  };
}

function sumCounts(counts: InvestmentBackupTableCounts): number {
  return (
    counts.accounts +
    counts.events +
    counts.priceSnapshots +
    counts.fxSnapshots +
    (counts.symbols ?? 0)
  );
}

function normStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 建立投資帳戶去重指紋（忽略 id 與 updatedAt）
 */
function buildAccountFingerprint(account: Pick<InvestmentAccount, 'name' | 'initialCapitalTwd' | 'initialCapitalDate' | 'note'>): string {
  return JSON.stringify({
    name: normStr(account.name),
    initialCapitalTwd: normNum(account.initialCapitalTwd),
    initialCapitalDate: normStr(account.initialCapitalDate),
    note: normStr(account.note),
  });
}

/**
 * 建立投資事件去重指紋（採用解析重編後之目標帳戶與買進批次識別碼）
 */
function buildEventFingerprint(
  event: InvestmentEvent,
  resolvedAccountId: number,
  resolvedTargetAccountId: number | null,
  resolvedAllocations: Array<{ buyEventId: number; quantity: number }> | null,
): string {
  return JSON.stringify({
    accountId: resolvedAccountId,
    date: normStr(event.date),
    type: normStr(event.type),
    tradeKind: normalizeEventTradeKindForFingerprint(event),
    incomeCategory: normalizeEventIncomeCategoryForFingerprint(event),
    currency: normStr(event.currency).toUpperCase(),
    amount: normNum(event.amount),
    twdEquivalent: normNum(event.twdEquivalent),
    targetAccountId: resolvedTargetAccountId,
    fromCurrency: normStr(event.fromCurrency).toUpperCase(),
    fromAmount: normNum(event.fromAmount),
    toCurrency: normStr(event.toCurrency).toUpperCase(),
    toAmount: normNum(event.toAmount),
    symbol: normStr(event.symbol).toUpperCase(),
    assetName: normStr(event.assetName),
    assetType: normStr(event.assetType),
    quantity: normNum(event.quantity),
    unitPrice: normNum(event.unitPrice),
    fee: normNum(event.fee ?? 0) ?? 0,
    feeCurrency: normStr(event.feeCurrency).toUpperCase(),
    tax: normNum(event.tax ?? 0) ?? 0,
    allocationMode: normStr(event.allocationMode),
    lotAllocations: resolvedAllocations,
    actionKind: normStr(event.actionKind),
    ratioNumerator: normNum(event.ratioNumerator),
    ratioDenominator: normNum(event.ratioDenominator),
    note: normStr(event.note),
    externalRefHash: normStr(event.externalRefHash).toLowerCase(),
    createdAt: normNum(event.createdAt),
  });
}

/**
 * 解析並驗證投資備份 JSON 字串結構完整性
 */
function parseAndValidateBackupJson(
  jsonString: string,
): { valid: true; payload: InvestmentBackupPayload } | { valid: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    return { valid: false, error: '無效的 JSON 字串格式' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: '投資備份格式錯誤：根節點必須為物件' };
  }

  const raw = parsed as Partial<InvestmentBackupPayload>;
  if (typeof raw.version !== 'number' || Number.isNaN(raw.version)) {
    return { valid: false, error: '投資備份格式錯誤：缺少或無效的 version 版本號' };
  }

  if (!raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) {
    return { valid: false, error: '投資備份格式錯誤：缺少或無效的 data 結構' };
  }

  const { accounts, events, priceSnapshots, fxSnapshots, symbols } = raw.data;
  if (!Array.isArray(accounts)) {
    return { valid: false, error: '投資備份格式錯誤：accounts 必須為陣列' };
  }
  if (!Array.isArray(events)) {
    return { valid: false, error: '投資備份格式錯誤：events 必須為陣列' };
  }
  if (!Array.isArray(priceSnapshots)) {
    return { valid: false, error: '投資備份格式錯誤：priceSnapshots 必須為陣列' };
  }
  if (!Array.isArray(fxSnapshots)) {
    return { valid: false, error: '投資備份格式錯誤：fxSnapshots 必須為陣列' };
  }
  if (symbols !== undefined && !Array.isArray(symbols)) {
    return { valid: false, error: '投資備份格式錯誤：symbols 必須為陣列' };
  }

  for (const acc of accounts) {
    if (
      !acc ||
      typeof acc !== 'object' ||
      Array.isArray(acc) ||
      typeof acc.name !== 'string' ||
      !acc.name.trim() ||
      typeof acc.initialCapitalTwd !== 'number' ||
      !Number.isFinite(acc.initialCapitalTwd) ||
      typeof acc.initialCapitalDate !== 'string' ||
      !acc.initialCapitalDate.trim()
    ) {
      return { valid: false, error: '投資備份格式錯誤：accounts 包含不合法的帳戶資料' };
    }
  }

  for (const ev of events) {
    if (
      !ev ||
      typeof ev !== 'object' ||
      Array.isArray(ev) ||
      typeof ev.accountId !== 'number' ||
      typeof ev.date !== 'string' ||
      !ev.date.trim() ||
      typeof ev.type !== 'string' ||
      typeof ev.currency !== 'string'
    ) {
      return { valid: false, error: '投資備份格式錯誤：events 包含不合法的事件資料' };
    }
  }

  for (const snap of priceSnapshots) {
    if (
      !snap ||
      typeof snap !== 'object' ||
      Array.isArray(snap) ||
      typeof snap.symbol !== 'string' ||
      !snap.symbol.trim() ||
      typeof snap.date !== 'string' ||
      !snap.date.trim() ||
      typeof snap.price !== 'number' ||
      !Number.isFinite(snap.price) ||
      snap.price <= 0
    ) {
      return { valid: false, error: '投資備份格式錯誤：priceSnapshots 包含不合法的行情快照資料' };
    }
  }

  for (const fx of fxSnapshots) {
    if (
      !fx ||
      typeof fx !== 'object' ||
      Array.isArray(fx) ||
      typeof fx.baseCurrency !== 'string' ||
      !fx.baseCurrency.trim() ||
      typeof fx.quoteCurrency !== 'string' ||
      !fx.quoteCurrency.trim() ||
      typeof fx.date !== 'string' ||
      !fx.date.trim() ||
      typeof fx.rate !== 'number' ||
      !Number.isFinite(fx.rate) ||
      fx.rate <= 0
    ) {
      return { valid: false, error: '投資備份格式錯誤：fxSnapshots 包含不合法的匯率快照資料' };
    }
  }

  return {
    valid: true,
    payload: {
      version: raw.version,
      exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : '',
      data: {
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        ...(Array.isArray(symbols) ? { symbols } : {}),
      },
    },
  };
}

/**
 * 以明確欄位白名單清洗備份投資帳戶資料，剝除 `id` 與任何未知屬性
 */
function sanitizeBackupAccount(src: InvestmentAccount): Omit<InvestmentAccount, 'id'> {
  const now = Date.now();
  return {
    name: src.name,
    initialCapitalTwd: src.initialCapitalTwd,
    initialCapitalDate: src.initialCapitalDate,
    ...(typeof src.note === 'string' ? { note: src.note } : {}),
    createdAt: normNum(src.createdAt) ?? now,
    updatedAt: normNum(src.updatedAt) ?? now,
  };
}

/**
 * 以明確欄位白名單清洗備份投資事件資料，刻意排除 `id`、`syncedDailyType`、`syncedDailyRecordId` 與未知屬性
 */
function sanitizeBackupEvent(
  src: InvestmentEvent,
  resolvedAccountId: number,
  resolvedTargetAccountId: number | undefined,
  resolvedLotAllocations: Array<{ buyEventId: number; quantity: number }> | undefined,
): Omit<InvestmentEvent, 'id'> {
  const now = Date.now();
  return {
    accountId: resolvedAccountId,
    date: src.date,
    type: src.type,
    ...(src.tradeKind !== undefined ? { tradeKind: src.tradeKind } : {}),
    ...(src.incomeCategory !== undefined ? { incomeCategory: src.incomeCategory } : {}),
    currency: src.currency,
    ...(src.amount !== undefined ? { amount: src.amount } : {}),
    ...(src.twdEquivalent !== undefined ? { twdEquivalent: src.twdEquivalent } : {}),
    ...(resolvedTargetAccountId !== undefined ? { targetAccountId: resolvedTargetAccountId } : {}),
    ...(src.fromCurrency !== undefined ? { fromCurrency: src.fromCurrency } : {}),
    ...(src.fromAmount !== undefined ? { fromAmount: src.fromAmount } : {}),
    ...(src.toCurrency !== undefined ? { toCurrency: src.toCurrency } : {}),
    ...(src.toAmount !== undefined ? { toAmount: src.toAmount } : {}),
    ...(src.symbol !== undefined ? { symbol: src.symbol } : {}),
    ...(src.assetName !== undefined ? { assetName: src.assetName } : {}),
    ...(src.assetType !== undefined ? { assetType: src.assetType } : {}),
    ...(src.quantity !== undefined ? { quantity: src.quantity } : {}),
    ...(src.unitPrice !== undefined ? { unitPrice: src.unitPrice } : {}),
    ...(src.fee !== undefined ? { fee: src.fee } : {}),
    ...(src.feeCurrency !== undefined ? { feeCurrency: src.feeCurrency } : {}),
    ...(src.tax !== undefined ? { tax: src.tax } : {}),
    ...(src.allocationMode !== undefined ? { allocationMode: src.allocationMode } : {}),
    ...(resolvedLotAllocations !== undefined ? { lotAllocations: resolvedLotAllocations } : {}),
    ...(src.actionKind !== undefined ? { actionKind: src.actionKind } : {}),
    ...(src.ratioNumerator !== undefined ? { ratioNumerator: src.ratioNumerator } : {}),
    ...(src.ratioDenominator !== undefined ? { ratioDenominator: src.ratioDenominator } : {}),
    ...(src.note !== undefined ? { note: src.note } : {}),
    ...(src.externalRefHash !== undefined ? { externalRefHash: src.externalRefHash } : {}),
    createdAt: normNum(src.createdAt) ?? now,
    updatedAt: normNum(src.updatedAt) ?? now,
  };
}

/**
 * 以明確欄位白名單清洗備份行情快照資料，剝除 `id` 與未知屬性並補齊選填欄位預設值
 */
function sanitizeBackupPriceSnapshot(src: MarketPriceSnapshot): Omit<MarketPriceSnapshot, 'id'> {
  return {
    symbol: src.symbol,
    date: src.date,
    price: src.price,
    currency: normStr(src.currency) || 'TWD',
    source: normStr(src.source),
    updatedAt: normNum(src.updatedAt) ?? Date.now(),
  };
}

/**
 * 以明確欄位白名單清洗備份匯率快照資料，剝除 `id` 與未知屬性並補齊選填欄位預設值
 */
function sanitizeBackupFxSnapshot(src: MarketFxSnapshot): Omit<MarketFxSnapshot, 'id'> {
  return {
    baseCurrency: src.baseCurrency,
    quoteCurrency: src.quoteCurrency,
    date: src.date,
    rate: src.rate,
    source: normStr(src.source),
    updatedAt: normNum(src.updatedAt) ?? Date.now(),
  };
}

/**
 * 計算投資備份合併計畫，包含帳戶與事件去重、ID 重編映射以及全時間序帳務重放驗證
 */
async function computeInvestmentMergePlan(
  payload: InvestmentBackupPayload,
  targetDb: InvestmentDatabase,
): Promise<{ valid: true; plan: PlannedMergeContext } | { valid: false; error: string }> {
  const existingAccounts = await targetDb.accounts.toArray();
  const existingEvents = await targetDb.events.toArray();
  const existingPrices = await targetDb.priceSnapshots.toArray();
  const existingFx = await targetDb.fxSnapshots.toArray();
  const existingSymbols = targetDb.symbols ? await targetDb.symbols.toArray() : [];

  const skippedCount = createEmptyCounts();

  // 1. 帳戶去重與建立 oldAccountId -> resolvedAccountId 映射（既有帳戶為正數 ID，新帳戶為負數臨時 ID）
  const existingAccountByFp = new Map<string, number>();
  for (const acc of existingAccounts) {
    if (acc.id !== undefined) {
      const fp = buildAccountFingerprint(acc);
      if (!existingAccountByFp.has(fp)) {
        existingAccountByFp.set(fp, acc.id);
      }
    }
  }

  const accountIdMap = new Map<number, number>();
  const accountsToAdd: Array<{ tempId: number; record: Omit<InvestmentAccount, 'id'> }> = [];
  let nextTempAccountId = -1;

  for (const srcAcc of payload.data.accounts) {
    const fp = buildAccountFingerprint(srcAcc);
    const matchedExistingId = existingAccountByFp.get(fp);

    if (matchedExistingId !== undefined) {
      skippedCount.accounts += 1;
      if (srcAcc.id !== undefined) {
        accountIdMap.set(srcAcc.id, matchedExistingId);
      }
    } else {
      const tempId = nextTempAccountId;
      nextTempAccountId -= 1;
      const oldId = srcAcc.id;
      accountsToAdd.push({ tempId, record: sanitizeBackupAccount(srcAcc) });
      if (oldId !== undefined) {
        accountIdMap.set(oldId, tempId);
      }
      // 防止同一份備份重複包含相同新帳戶
      existingAccountByFp.set(fp, tempId);
    }
  }

  // 2. 將備份事件依確定性順序排列（確保 buy 先於同日或後續引用之 sell 處理），再進行事件重編與去重
  const sortedSourceEvents = [...payload.data.events].sort((a, b) => {
    const dateCmp = a.date.localeCompare(b.date);
    if (dateCmp !== 0) return dateCmp;
    const prioA = EVENT_TYPE_PRIORITY[a.type] ?? 99;
    const prioB = EVENT_TYPE_PRIORITY[b.type] ?? 99;
    if (prioA !== prioB) return prioA - prioB;
    const createdCmp = (a.createdAt ?? 0) - (b.createdAt ?? 0);
    if (createdCmp !== 0) return createdCmp;
    return (a.id ?? 0) - (b.id ?? 0);
  });

  // 先建立既有事件指紋對照表
  const existingEventByFp = new Map<string, number>();
  for (const ev of existingEvents) {
    if (ev.id === undefined) continue;
    const allocs = Array.isArray(ev.lotAllocations)
      ? ev.lotAllocations.map((a) => ({ buyEventId: a.buyEventId, quantity: a.quantity }))
      : null;
    const fp = buildEventFingerprint(ev, ev.accountId, ev.targetAccountId ?? null, allocs);
    if (!existingEventByFp.has(fp)) {
      existingEventByFp.set(fp, ev.id);
    }
  }

  const eventIdMap = new Map<number, number>();
  const validBuyEventIds = new Set<number>(
    existingEvents.filter((e) => e.type === 'buy' && e.id !== undefined).map((e) => e.id as number),
  );
  const eventsToAdd: Array<{ tempId: number; record: Omit<InvestmentEvent, 'id'> }> = [];
  let nextTempEventId = -100001;

  for (const srcEv of sortedSourceEvents) {
    const resolvedAccountId = accountIdMap.get(srcEv.accountId);
    if (resolvedAccountId === undefined) {
      return {
        valid: false,
        error: `備份資料關聯錯誤：事件 (${srcEv.date} ${srcEv.type}) 找不到對應帳戶 ID (${srcEv.accountId})`,
      };
    }

    let resolvedTargetAccountId: number | undefined;
    if (srcEv.targetAccountId !== undefined) {
      resolvedTargetAccountId = accountIdMap.get(srcEv.targetAccountId);
      if (resolvedTargetAccountId === undefined) {
        return {
          valid: false,
          error: `備份資料關聯錯誤：轉帳事件 (${srcEv.date}) 找不到目標帳戶 ID (${srcEv.targetAccountId})`,
        };
      }
    }

    let resolvedLotAllocations: Array<{ buyEventId: number; quantity: number }> | undefined;
    if (Array.isArray(srcEv.lotAllocations) && srcEv.lotAllocations.length > 0) {
      resolvedLotAllocations = [];
      for (const alloc of srcEv.lotAllocations) {
        const mappedBuyId = eventIdMap.get(alloc.buyEventId);
        if (mappedBuyId === undefined || !validBuyEventIds.has(mappedBuyId)) {
          return {
            valid: false,
            error: `備份資料關聯錯誤：賣出事件 (${srcEv.date}) 引用了不存在的買進批次 ID (${alloc.buyEventId})`,
          };
        }
        resolvedLotAllocations.push({
          buyEventId: mappedBuyId,
          quantity: Number(alloc.quantity),
        });
      }
    }

    const fp = buildEventFingerprint(
      srcEv,
      resolvedAccountId,
      resolvedTargetAccountId ?? null,
      resolvedLotAllocations ?? null,
    );

    const matchedExistingEventId = existingEventByFp.get(fp);
    if (matchedExistingEventId !== undefined) {
      skippedCount.events += 1;
      if (srcEv.id !== undefined) {
        eventIdMap.set(srcEv.id, matchedExistingEventId);
      }
      continue;
    }

    const tempEventId = nextTempEventId;
    nextTempEventId -= 1;

    const oldEventId = srcEv.id;
    const remappedRecord = sanitizeBackupEvent(
      srcEv,
      resolvedAccountId,
      resolvedTargetAccountId,
      resolvedLotAllocations,
    );

    eventsToAdd.push({ tempId: tempEventId, record: remappedRecord });
    if (oldEventId !== undefined) {
      eventIdMap.set(oldEventId, tempEventId);
    }
    if (remappedRecord.type === 'buy') {
      validBuyEventIds.add(tempEventId);
    }
    existingEventByFp.set(fp, tempEventId);
  }

  // 3. 市場快照去重（依複合鍵 [symbol+date] 與 [baseCurrency+quoteCurrency+date]）
  const existingPriceKeys = new Set(existingPrices.map((p) => `${p.symbol}__${p.date}`));
  const priceSnapshotsToAdd: Array<Omit<MarketPriceSnapshot, 'id'>> = [];
  for (const snap of payload.data.priceSnapshots) {
    const key = `${snap.symbol}__${snap.date}`;
    if (existingPriceKeys.has(key)) {
      skippedCount.priceSnapshots += 1;
    } else {
      existingPriceKeys.add(key);
      priceSnapshotsToAdd.push(sanitizeBackupPriceSnapshot(snap));
    }
  }

  const existingFxKeys = new Set(
    existingFx.map((fx) => `${fx.baseCurrency}__${fx.quoteCurrency}__${fx.date}`),
  );
  const fxSnapshotsToAdd: Array<Omit<MarketFxSnapshot, 'id'>> = [];
  for (const snap of payload.data.fxSnapshots) {
    const key = `${snap.baseCurrency}__${snap.quoteCurrency}__${snap.date}`;
    if (existingFxKeys.has(key)) {
      skippedCount.fxSnapshots += 1;
    } else {
      existingFxKeys.add(key);
      fxSnapshotsToAdd.push(sanitizeBackupFxSnapshot(snap));
    }
  }

  const existingSymbolKeys = new Set(existingSymbols.map((s) => s.symbol));
  const symbolsToAdd: Array<Omit<InvestmentSymbolRecord, 'id'>> = [];
  for (const symRec of payload.data.symbols ?? []) {
    const cleanSym = normStr(symRec?.symbol);
    if (!cleanSym) continue;
    if (existingSymbolKeys.has(cleanSym)) {
      skippedCount.symbols = (skippedCount.symbols ?? 0) + 1;
    } else {
      existingSymbolKeys.add(cleanSym);
      const cleanName = normStr(symRec.assetName);
      symbolsToAdd.push({
        symbol: cleanSym,
        ...(cleanName ? { assetName: cleanName } : {}),
        updatedAt:
          typeof symRec.updatedAt === 'number' && Number.isFinite(symRec.updatedAt)
            ? symRec.updatedAt
            : Date.now(),
      });
    }
  }

  // 4. 合併既有資料與擬新增資料進行全時間序帳務重放防呆驗證
  const mergedAccounts: InvestmentAccount[] = [
    ...existingAccounts,
    ...accountsToAdd.map((item) => ({ ...item.record, id: item.tempId })),
  ];
  const mergedEvents: InvestmentEvent[] = [
    ...existingEvents,
    ...eventsToAdd.map((item) => ({ ...item.record, id: item.tempId })),
  ];

  const replayResult = replayLedger(mergedAccounts, mergedEvents);
  if (!replayResult.valid) {
    const firstIssues = replayResult.issues
      .slice(0, 3)
      .map((i) => i.message)
      .join('；');
    return {
      valid: false,
      error: `合併後帳務時間序檢核失敗，已阻擋還原：${firstIssues}`,
    };
  }

  const toAddCount: InvestmentBackupTableCounts = {
    accounts: accountsToAdd.length,
    events: eventsToAdd.length,
    priceSnapshots: priceSnapshotsToAdd.length,
    fxSnapshots: fxSnapshotsToAdd.length,
    symbols: symbolsToAdd.length,
  };

  return {
    valid: true,
    plan: {
      exportedAt: payload.exportedAt || undefined,
      accountsToAdd,
      eventsToAdd,
      priceSnapshotsToAdd,
      fxSnapshotsToAdd,
      symbolsToAdd,
      toAddCount,
      skippedCount,
    },
  };
}

/**
 * 匯出投資資料庫（SandDollarInvestmentDB）核心資料表為格式化 JSON 字串
 *
 * @param dbInstance - 選填之投資資料庫實例，預設為全域 investmentDb
 * @returns 格式化後之 JSON 備份字串
 */
export async function exportInvestmentBackupData(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<string> {
  const [accounts, events, priceSnapshots, fxSnapshots, symbols] = await Promise.all([
    dbInstance.accounts.toArray(),
    dbInstance.events.toArray(),
    dbInstance.priceSnapshots.toArray(),
    dbInstance.fxSnapshots.toArray(),
    dbInstance.symbols ? dbInstance.symbols.toArray() : Promise.resolve([]),
  ]);

  const payload: InvestmentBackupPayload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    data: {
      accounts,
      events,
      priceSnapshots,
      fxSnapshots,
      symbols,
    },
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * 純唯讀差異預覽投資備份 JSON（絕不改動資料庫）
 * 驗證格式、檢查關聯完整與合併後全時間序合法性，回傳預計新增與略過筆數
 *
 * @param jsonString - 待預覽之投資備份 JSON 字串
 * @param dbInstance - 選填之目標投資資料庫實例，預設為全域 investmentDb
 * @returns 合併差異預覽結果
 */
export async function previewInvestmentBackupImport(
  jsonString: string,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<InvestmentBackupPreviewResult> {
  const validated = parseAndValidateBackupJson(jsonString);
  if (!validated.valid) {
    return { success: false, error: validated.error };
  }

  try {
    const mergeRes = await computeInvestmentMergePlan(validated.payload, dbInstance);
    if (!mergeRes.valid) {
      return { success: false, error: mergeRes.error };
    }

    const { plan } = mergeRes;
    return {
      success: true,
      preview: {
        exportedAt: plan.exportedAt,
        toAdd: {
          accounts: plan.accountsToAdd.map((a) => a.record),
          events: plan.eventsToAdd.map((e) => e.record),
          priceSnapshots: plan.priceSnapshotsToAdd,
          fxSnapshots: plan.fxSnapshotsToAdd,
          symbols: plan.symbolsToAdd,
        },
        toAddCount: plan.toAddCount,
        skippedCount: plan.skippedCount,
        totalToAdd: sumCounts(plan.toAddCount),
        totalSkipped: sumCounts(plan.skippedCount),
      },
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : '預覽投資備份時發生未知錯誤',
    };
  }
}

/**
 * 以安全合併模式匯入投資備份 JSON 至目標投資資料庫
 * 在單一 Dexie 交易中原子執行驗證與寫入，並將所有新記錄之 accountId、targetAccountId 與 lotAllocations[].buyEventId 嚴格重編為目標資料庫真實 ID
 *
 * @param jsonString - 待還原之投資備份 JSON 字串
 * @param dbInstance - 選填之目標投資資料庫實例，預設為全域 investmentDb
 * @returns 合併寫入結果與筆數統計
 */
export async function importInvestmentBackupData(
  jsonString: string,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<InvestmentBackupImportResult> {
  const emptyCounts = createEmptyCounts();
  const validated = parseAndValidateBackupJson(jsonString);
  if (!validated.valid) {
    return {
      success: false,
      importedCount: emptyCounts,
      skippedCount: createEmptyCounts(),
      error: validated.error,
    };
  }

  try {
    let importedCount = createEmptyCounts();
    let skippedCount = createEmptyCounts();

    const txTables = [
      dbInstance.accounts,
      dbInstance.events,
      dbInstance.priceSnapshots,
      dbInstance.fxSnapshots,
      ...(dbInstance.symbols ? [dbInstance.symbols] : []),
    ];

    await dbInstance.transaction(
      'rw',
      txTables,
      async () => {
        const mergeRes = await computeInvestmentMergePlan(validated.payload, dbInstance);
        if (!mergeRes.valid) {
          throw new Error(mergeRes.error);
        }

        const { plan } = mergeRes;
        const tempAccountIdToReal = new Map<number, number>();
        const tempEventIdToReal = new Map<number, number>();

        // 1. 寫入新帳戶並建立臨時負數 ID -> 真實自增 ID 對照表
        for (const item of plan.accountsToAdd) {
          const realAccId = (await dbInstance.accounts.add({ ...item.record })) as number;
          tempAccountIdToReal.set(item.tempId, realAccId);
        }

        // 2. 依確定性順序寫入新事件並嚴格重編 accountId、targetAccountId 與 lotAllocations[].buyEventId
        for (const item of plan.eventsToAdd) {
          const rec = item.record;
          const realAccountId =
            rec.accountId < 0
              ? (tempAccountIdToReal.get(rec.accountId) ?? rec.accountId)
              : rec.accountId;

          const realTargetAccountId =
            rec.targetAccountId !== undefined
              ? rec.targetAccountId < 0
                ? (tempAccountIdToReal.get(rec.targetAccountId) ?? rec.targetAccountId)
                : rec.targetAccountId
              : undefined;

          const remappedAllocations = Array.isArray(rec.lotAllocations)
            ? rec.lotAllocations.map((alloc) => ({
                buyEventId:
                  alloc.buyEventId < 0
                    ? (tempEventIdToReal.get(alloc.buyEventId) ?? alloc.buyEventId)
                    : alloc.buyEventId,
                quantity: Number(alloc.quantity),
              }))
            : undefined;

          if (realAccountId <= 0) {
            throw new Error('帳戶 ID 重編失敗，已中止寫入');
          }
          if (realTargetAccountId !== undefined && realTargetAccountId <= 0) {
            throw new Error('轉帳目標帳戶 ID 重編失敗，已中止寫入');
          }
          if (remappedAllocations?.some((a) => a.buyEventId <= 0)) {
            throw new Error('賣出沖銷買進批次 ID 重編失敗，已中止寫入');
          }

          const persistRecord: Omit<InvestmentEvent, 'id'> = {
            ...rec,
            accountId: realAccountId,
            ...(realTargetAccountId !== undefined ? { targetAccountId: realTargetAccountId } : {}),
            ...(remappedAllocations !== undefined ? { lotAllocations: remappedAllocations } : {}),
          };

          const realEventId = (await dbInstance.events.add(persistRecord)) as number;
          tempEventIdToReal.set(item.tempId, realEventId);
        }

        // 3. 寫入市場股價、匯率快照與標的字典
        if (plan.priceSnapshotsToAdd.length > 0) {
          await dbInstance.priceSnapshots.bulkAdd(plan.priceSnapshotsToAdd);
        }
        if (plan.fxSnapshotsToAdd.length > 0) {
          await dbInstance.fxSnapshots.bulkAdd(plan.fxSnapshotsToAdd);
        }
        if (dbInstance.symbols && plan.symbolsToAdd.length > 0) {
          await dbInstance.symbols.bulkAdd(plan.symbolsToAdd);
        }

        importedCount = plan.toAddCount;
        skippedCount = plan.skippedCount;
      },
    );

    return {
      success: true,
      importedCount,
      skippedCount,
    };
  } catch (err) {
    return {
      success: false,
      importedCount: createEmptyCounts(),
      skippedCount: createEmptyCounts(),
      error: err instanceof Error ? err.message : '合併還原投資備份時發生未知錯誤',
    };
  }
}

/**
 * 將所有投資交易事件匯出為含 UTF-8 BOM 的 CSV 字串
 *
 * @param events - 投資事件陣列
 * @param accounts - 投資帳戶清單（用於解析帳戶名稱）
 * @returns 含 UTF-8 BOM 之 CSV 字串
 */
export function exportInvestmentEventsCsv(
  events: InvestmentEvent[],
  accounts: InvestmentAccount[],
): string {
  const accountNameById = new Map<number, string>();
  for (const acc of accounts) {
    if (acc.id !== undefined) {
      accountNameById.set(acc.id, acc.name);
    }
  }

  const header = [
    '日期',
    '帳戶名稱',
    '事件類型',
    '交易種類(tradeKind)',
    '收益分類(incomeCategory)',
    '幣別',
    '標的代號',
    '標的名稱',
    '資產類型',
    '股數',
    '單價',
    '金額',
    '手續費',
    '手續費幣別',
    '交易稅',
    '台幣約當金額',
    '目標帳戶',
    '換匯來源幣別',
    '換匯來源金額',
    '換匯目標幣別',
    '換匯目標金額',
    '沖銷模式',
    '公司行動種類',
    '比例分子',
    '比例分母',
    '備註',
    'externalRefHash',
  ];

  const rows: string[] = [formatCsvRow(header)];

  const sorted = [...events].sort((a, b) => {
    const dateCmp = a.date.localeCompare(b.date);
    if (dateCmp !== 0) return dateCmp;
    return (a.id ?? 0) - (b.id ?? 0);
  });

  for (const ev of sorted) {
    const accountName = accountNameById.get(ev.accountId) ?? `#${ev.accountId}`;
    const targetName =
      ev.targetAccountId !== undefined
        ? (accountNameById.get(ev.targetAccountId) ?? `#${ev.targetAccountId}`)
        : '';

    rows.push(
      formatCsvRow([
        ev.date,
        accountName,
        ev.type,
        ev.tradeKind ?? '',
        ev.incomeCategory ?? '',
        ev.currency,
        ev.symbol ?? '',
        ev.assetName ?? '',
        ev.assetType ?? '',
        ev.quantity ?? '',
        ev.unitPrice ?? '',
        ev.amount ?? '',
        ev.fee ?? 0,
        ev.feeCurrency ?? '',
        ev.tax ?? 0,
        ev.twdEquivalent ?? '',
        targetName,
        ev.fromCurrency ?? '',
        ev.fromAmount ?? '',
        ev.toCurrency ?? '',
        ev.toAmount ?? '',
        ev.allocationMode ?? '',
        ev.actionKind ?? '',
        ev.ratioNumerator ?? '',
        ev.ratioDenominator ?? '',
        ev.note ?? '',
        ev.externalRefHash ?? '',
      ]),
    );
  }

  return ensureUtf8Bom(`${rows.join('\r\n')}\r\n`);
}

/**
 * 將已實現損益交易明細匯出為含 UTF-8 BOM 的 CSV 字串
 *
 * @param realizedTrades - 由帳務引擎計算出之已實現損益明細陣列
 * @param accounts - 投資帳戶清單（用於解析帳戶名稱）
 * @returns 含 UTF-8 BOM 之 CSV 字串
 */
export function exportRealizedPnlCsv(
  realizedTrades: RealizedTrade[],
  accounts: InvestmentAccount[],
): string {
  const accountNameById = new Map<number, string>();
  for (const acc of accounts) {
    if (acc.id !== undefined) {
      accountNameById.set(acc.id, acc.name);
    }
  }

  const header = [
    '賣出日期',
    '帳戶名稱',
    '標的代號',
    '標的名稱',
    '交易幣別',
    '賣出股數',
    '賣出單價',
    '手續費',
    '交易稅',
    '賣出毛額',
    '賣出淨額',
    '成本基礎',
    '已實現損益',
    '報酬率(%)',
    '台幣賣出淨額',
    '台幣成本基礎',
    '台幣已實現損益',
    '沖銷模式',
    '沖銷明細',
  ];

  const rows: string[] = [formatCsvRow(header)];

  for (const trade of realizedTrades) {
    const accountName = accountNameById.get(trade.accountId) ?? `#${trade.accountId}`;
    const allocSummary = trade.allocations
      .map((a) => `#${a.buyEventId}:${a.quantity}`)
      .join(' | ');
    const returnPct = Number((trade.realizedPnlRate * 100).toFixed(2));

    rows.push(
      formatCsvRow([
        trade.date,
        accountName,
        trade.symbol,
        trade.assetName ?? '',
        trade.currency,
        trade.quantity,
        trade.unitPrice,
        trade.fee,
        trade.tax,
        trade.grossProceeds,
        trade.netProceeds,
        trade.costBasis,
        trade.realizedPnl,
        returnPct,
        trade.twdNetProceeds,
        trade.twdCostBasis,
        trade.realizedPnlTwd,
        trade.allocationMode,
        allocSummary,
      ]),
    );
  }

  return ensureUtf8Bom(`${rows.join('\r\n')}\r\n`);
}
