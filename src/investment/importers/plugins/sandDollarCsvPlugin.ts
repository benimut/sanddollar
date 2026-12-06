/**
 * @file sandDollarCsvPlugin.ts
 * @description Sand Dollar 標準投資 CSV 匯入外掛實作
 * 支援完整 22 欄位與精簡欄位標頭映射、民國／西元日期正規化與各類事件欄位驗證；
 * 嚴格阻擋不支援之現金減資（capital_reduction）與非台幣入金。
 */

import type {
  CorporateActionKind,
  InvestmentEventType,
  InvestmentIncomeCategory,
  InvestmentTradeKind,
} from '@/types/investment';
import type {
  BrokerImportPlugin,
  BrokerPluginParseResult,
  ImportRawInput,
  ImportRowDailySyncMeta,
  ParsedCandidateEvent,
  ParsedImportRow,
} from '../types';
import {
  decodeImportText,
  ensureUtf8Bom,
  formatCsvRow,
  normalizeRocOrIsoDate,
  parseCsvRows,
  parseImportNumber,
} from '../utils';

/** 標準 CSV 完整欄位清單 */
export const STANDARD_CSV_HEADERS = [
  'date',
  'type',
  'tradeKind',
  'incomeCategory',
  'currency',
  'amount',
  'twdEquivalent',
  'targetAccountId',
  'fromCurrency',
  'fromAmount',
  'toCurrency',
  'toAmount',
  'symbol',
  'assetName',
  'assetType',
  'quantity',
  'unitPrice',
  'fee',
  'feeCurrency',
  'tax',
  'actionKind',
  'ratioNumerator',
  'ratioDenominator',
  'dailySyncType',
  'dailyCategory',
  'dailyPaymentMethod',
  'dailyIncomeSource',
  'dailyMerchant',
  'note',
] as const;

type StandardHeaderKey = (typeof STANDARD_CSV_HEADERS)[number];

/** 支援之投資事件類型集合 */
const VALID_EVENT_TYPES = new Set<InvestmentEventType>([
  'deposit',
  'withdraw',
  'transfer',
  'dividend',
  'fx_exchange',
  'corporate_action',
  'buy',
  'sell',
]);

/** 事件類型別名映射表（去空白並轉小寫後匹配） */
const TYPE_ALIAS_MAP: Record<
  string,
  {
    type: InvestmentEventType;
    impliedTradeKind?: InvestmentTradeKind;
    impliedIncomeCategory?: InvestmentIncomeCategory;
  }
> = {
  deposit: { type: 'deposit' },
  withdraw: { type: 'withdraw' },
  transfer: { type: 'transfer' },
  dividend: { type: 'dividend' },
  fx_exchange: { type: 'fx_exchange' },
  corporate_action: { type: 'corporate_action' },
  buy: { type: 'buy' },
  sell: { type: 'sell' },
  ipo: { type: 'buy', impliedTradeKind: 'ipo' },
  ipo申購: { type: 'buy', impliedTradeKind: 'ipo' },
  securities_lending: { type: 'dividend', impliedIncomeCategory: 'securities_lending' },
  借券費: { type: 'dividend', impliedIncomeCategory: 'securities_lending' },
  interest: { type: 'dividend', impliedIncomeCategory: 'interest' },
  存款息: { type: 'dividend', impliedIncomeCategory: 'interest' },
};

/** 交易種類別名映射表 */
const TRADE_KIND_ALIAS_MAP: Record<string, InvestmentTradeKind> = {
  market: 'market',
  一般買入: 'market',
  ipo: 'ipo',
  ipo申購: 'ipo',
};

/** 收益分類別名映射表 */
const INCOME_CATEGORY_ALIAS_MAP: Record<string, InvestmentIncomeCategory> = {
  dividend: 'dividend',
  現金股利: 'dividend',
  配息: 'dividend',
  securities_lending: 'securities_lending',
  借券費: 'securities_lending',
  interest: 'interest',
  存款息: 'interest',
};

/** 支援之公司行動種類集合（僅限 split 與 reverse_split） */
const VALID_ACTION_KINDS = new Set<CorporateActionKind>(['split', 'reverse_split']);

/** 標頭名稱別名映射（小寫或中文別名 -> 標準欄位鍵） */
const HEADER_ALIAS_MAP: Record<string, StandardHeaderKey> = {
  date: 'date',
  日期: 'date',
  type: 'type',
  事件類型: 'type',
  類型: 'type',
  tradekind: 'tradeKind',
  交易種類: 'tradeKind',
  交易方式: 'tradeKind',
  incomecategory: 'incomeCategory',
  收益分類: 'incomeCategory',
  配息分類: 'incomeCategory',
  currency: 'currency',
  幣別: 'currency',
  amount: 'amount',
  金額: 'amount',
  twdequivalent: 'twdEquivalent',
  台幣約當金額: 'twdEquivalent',
  targetaccountid: 'targetAccountId',
  目標帳戶id: 'targetAccountId',
  fromcurrency: 'fromCurrency',
  來源幣別: 'fromCurrency',
  fromamount: 'fromAmount',
  來源金額: 'fromAmount',
  tocurrency: 'toCurrency',
  目標幣別: 'toCurrency',
  toamount: 'toAmount',
  目標金額: 'toAmount',
  symbol: 'symbol',
  標的: 'symbol',
  標的代號: 'symbol',
  assetname: 'assetName',
  標的名稱: 'assetName',
  assettype: 'assetType',
  資產類型: 'assetType',
  quantity: 'quantity',
  股數: 'quantity',
  數量: 'quantity',
  unitprice: 'unitPrice',
  單價: 'unitPrice',
  成交單價: 'unitPrice',
  fee: 'fee',
  手續費: 'fee',
  feecurrency: 'feeCurrency',
  手續費幣別: 'feeCurrency',
  tax: 'tax',
  交易稅: 'tax',
  稅費: 'tax',
  actionkind: 'actionKind',
  公司行動類型: 'actionKind',
  rationumerator: 'ratioNumerator',
  比例分子: 'ratioNumerator',
  ratiodenominator: 'ratioDenominator',
  比例分母: 'ratioDenominator',
  dailysynctype: 'dailySyncType',
  日常同步類型: 'dailySyncType',
  同步日常類型: 'dailySyncType',
  同步類型: 'dailySyncType',
  dailycategory: 'dailyCategory',
  日常分類: 'dailyCategory',
  dailypaymentmethod: 'dailyPaymentMethod',
  日常支付方式: 'dailyPaymentMethod',
  支付方式: 'dailyPaymentMethod',
  dailyincomesource: 'dailyIncomeSource',
  日常收入來源: 'dailyIncomeSource',
  收入來源: 'dailyIncomeSource',
  dailymerchant: 'dailyMerchant',
  日常店家: 'dailyMerchant',
  消費店家: 'dailyMerchant',
  note: 'note',
  備註: 'note',
};

/** 支援之日常同步類型別名映射表 */
const DAILY_SYNC_TYPE_ALIAS_MAP: Record<string, 'expense' | 'income'> = {
  expense: 'expense',
  支出: 'expense',
  消費: 'expense',
  消費支出: 'expense',
  income: 'income',
  收入: 'income',
};

/** 支援跨帳本同步之投資事件類型集合 */
const SYNCABLE_EVENT_TYPES = new Set<InvestmentEventType>(['withdraw', 'deposit', 'dividend']);

/**
 * 僅查詢物件自身自有屬性，阻擋原型鏈屬性（例如 constructor、toString）誤判
 */
function lookupOwnRecord<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/**
 * 依標準鍵名稱讀取對應欄位之修剪後字串
 */
function readCell(
  row: string[],
  columnIndexMap: Partial<Record<StandardHeaderKey, number>>,
  key: StandardHeaderKey,
): string {
  const idx = columnIndexMap[key];
  if (idx === undefined || idx < 0 || idx >= row.length) return '';
  return (row[idx] ?? '').trim();
}

/**
 * 解析標準數值欄位，若出現 NaN 則自動記錄錯誤訊息
 */
function parseNumericCell(
  row: string[],
  columnIndexMap: Partial<Record<StandardHeaderKey, number>>,
  key: StandardHeaderKey,
  label: string,
  errors: string[],
): number | undefined {
  const raw = readCell(row, columnIndexMap, key);
  const parsed = parseImportNumber(raw);
  if (parsed !== undefined && Number.isNaN(parsed)) {
    errors.push(`${label}「${raw}」不是有效的數值`);
    return undefined;
  }
  return parsed;
}

/**
 * 解析單一資料列並進行完整欄位格式檢核
 */
function parseSingleRow(
  rawRow: string[],
  rowIndex: number,
  columnIndexMap: Partial<Record<StandardHeaderKey, number>>,
): ParsedImportRow {
  const lineNumber = rowIndex + 2;
  const errors: string[] = [];

  const rawDate = readCell(rawRow, columnIndexMap, 'date');
  const normalizedDate = normalizeRocOrIsoDate(rawDate);
  if (!normalizedDate) {
    errors.push(`日期格式無效或日期不存在：${rawDate || '(空白)'}`);
  }

  const rawTypeCell = readCell(rawRow, columnIndexMap, 'type');
  const normalizedTypeToken = rawTypeCell.replace(/\s+/g, '').toLowerCase();
  const typeAlias = lookupOwnRecord(TYPE_ALIAS_MAP, normalizedTypeToken);
  if (!typeAlias) {
    errors.push(`不支援的事件類型：${rawTypeCell || '(空白)'}`);
  }
  const type = (typeAlias?.type ?? normalizedTypeToken) as InvestmentEventType;
  const isValidType = Boolean(typeAlias && VALID_EVENT_TYPES.has(type));

  // 解析並檢核選填 tradeKind / incomeCategory 欄位與 type 別名是否衝突
  const rawTradeKindCell = readCell(rawRow, columnIndexMap, 'tradeKind');
  const normalizedTradeKindToken = rawTradeKindCell.replace(/\s+/g, '').toLowerCase();
  let explicitTradeKind: InvestmentTradeKind | undefined;
  if (normalizedTradeKindToken) {
    explicitTradeKind = lookupOwnRecord(TRADE_KIND_ALIAS_MAP, normalizedTradeKindToken);
    if (!explicitTradeKind) {
      errors.push(`無效的 tradeKind「${rawTradeKindCell}」，僅支援 market 或 ipo`);
    } else if (isValidType && type !== 'buy') {
      errors.push(`事件類型「${rawTypeCell}」不支援指定 tradeKind「${rawTradeKindCell}」`);
    } else if (
      typeAlias?.impliedTradeKind &&
      explicitTradeKind !== typeAlias.impliedTradeKind
    ) {
      errors.push(
        `事件類型「${rawTypeCell}」與 tradeKind「${rawTradeKindCell}」並存衝突`,
      );
    }
  }

  const rawIncomeCategoryCell = readCell(rawRow, columnIndexMap, 'incomeCategory');
  const normalizedIncomeCategoryToken = rawIncomeCategoryCell.replace(/\s+/g, '').toLowerCase();
  let explicitIncomeCategory: InvestmentIncomeCategory | undefined;
  if (normalizedIncomeCategoryToken) {
    explicitIncomeCategory = lookupOwnRecord(INCOME_CATEGORY_ALIAS_MAP, normalizedIncomeCategoryToken);
    if (!explicitIncomeCategory) {
      errors.push(
        `無效的 incomeCategory「${rawIncomeCategoryCell}」，僅支援 dividend、securities_lending 或 interest`,
      );
    } else if (isValidType && type !== 'dividend') {
      errors.push(
        `事件類型「${rawTypeCell}」不支援指定 incomeCategory「${rawIncomeCategoryCell}」`,
      );
    } else if (
      typeAlias?.impliedIncomeCategory &&
      explicitIncomeCategory !== typeAlias.impliedIncomeCategory
    ) {
      errors.push(
        `事件類型「${rawTypeCell}」與 incomeCategory「${rawIncomeCategoryCell}」並存衝突`,
      );
    }
  }

  const resolvedTradeKind = typeAlias?.impliedTradeKind ?? explicitTradeKind;
  const resolvedIncomeCategory = typeAlias?.impliedIncomeCategory ?? explicitIncomeCategory;

  const rawCurrency = readCell(rawRow, columnIndexMap, 'currency').toUpperCase();
  const fromCurrency = readCell(rawRow, columnIndexMap, 'fromCurrency').toUpperCase() || undefined;
  const toCurrency = readCell(rawRow, columnIndexMap, 'toCurrency').toUpperCase() || undefined;
  const currency = rawCurrency || (type === 'fx_exchange' ? (fromCurrency ?? '') : '');

  const amount = parseNumericCell(rawRow, columnIndexMap, 'amount', '金額', errors);
  const twdEquivalent = parseNumericCell(rawRow, columnIndexMap, 'twdEquivalent', '台幣約當金額', errors);
  const targetAccountId = parseNumericCell(rawRow, columnIndexMap, 'targetAccountId', '目標帳戶 ID', errors);
  const fromAmount = parseNumericCell(rawRow, columnIndexMap, 'fromAmount', '換匯來源金額', errors);
  const toAmount = parseNumericCell(rawRow, columnIndexMap, 'toAmount', '換匯目標金額', errors);
  const quantity = parseNumericCell(rawRow, columnIndexMap, 'quantity', '股數', errors);
  const unitPrice = parseNumericCell(rawRow, columnIndexMap, 'unitPrice', '成交單價', errors);
  const fee = parseNumericCell(rawRow, columnIndexMap, 'fee', '手續費', errors) ?? 0;
  const tax = parseNumericCell(rawRow, columnIndexMap, 'tax', '交易稅', errors) ?? 0;
  const ratioNumerator = parseNumericCell(rawRow, columnIndexMap, 'ratioNumerator', '比例分子', errors);
  const ratioDenominator = parseNumericCell(rawRow, columnIndexMap, 'ratioDenominator', '比例分母', errors);

  const symbol = readCell(rawRow, columnIndexMap, 'symbol').toUpperCase() || undefined;
  const assetName = readCell(rawRow, columnIndexMap, 'assetName') || undefined;
  const assetType = readCell(rawRow, columnIndexMap, 'assetType') || undefined;
  const feeCurrency = readCell(rawRow, columnIndexMap, 'feeCurrency').toUpperCase() || undefined;
  const rawActionKind = readCell(rawRow, columnIndexMap, 'actionKind').toLowerCase();
  const note = readCell(rawRow, columnIndexMap, 'note') || undefined;

  // 解析跨帳本日常同步選填欄位（不於此階段阻擋 withdraw 留空分類／支付方式，待預覽管線搭配批次預設值驗證）
  const rawDailySyncTypeCell = readCell(rawRow, columnIndexMap, 'dailySyncType');
  const normalizedDailySyncToken = rawDailySyncTypeCell.replace(/\s+/g, '').toLowerCase();
  const dailyCategory = readCell(rawRow, columnIndexMap, 'dailyCategory') || undefined;
  const dailyPaymentMethod = readCell(rawRow, columnIndexMap, 'dailyPaymentMethod') || undefined;
  const dailyIncomeSource = readCell(rawRow, columnIndexMap, 'dailyIncomeSource') || undefined;
  const dailyMerchant = readCell(rawRow, columnIndexMap, 'dailyMerchant') || undefined;

  let dailySyncMeta: ImportRowDailySyncMeta | undefined;
  if (normalizedDailySyncToken) {
    const resolvedDailySyncType = lookupOwnRecord(DAILY_SYNC_TYPE_ALIAS_MAP, normalizedDailySyncToken);
    if (!resolvedDailySyncType) {
      errors.push(`無效的 dailySyncType「${rawDailySyncTypeCell}」，僅支援 expense 或 income`);
    } else if (isValidType && !SYNCABLE_EVENT_TYPES.has(type)) {
      errors.push(`事件類型「${rawTypeCell}」不支援設定 dailySyncType「${rawDailySyncTypeCell}」`);
    } else if (isValidType && type === 'deposit' && resolvedDailySyncType !== 'expense') {
      errors.push('入金事件僅支援同步為日常支出 (expense)');
    } else if (isValidType && type === 'dividend' && resolvedDailySyncType !== 'income') {
      errors.push('配息事件僅支援同步為日常收入 (income)');
    } else {
      dailySyncMeta = {
        targetDailyType: resolvedDailySyncType,
        dailySyncType: resolvedDailySyncType,
        ...(dailyCategory !== undefined ? { category: dailyCategory } : {}),
        ...(dailyPaymentMethod !== undefined ? { paymentMethod: dailyPaymentMethod } : {}),
        ...(dailyIncomeSource !== undefined ? { incomeSource: dailyIncomeSource } : {}),
        ...(dailyMerchant !== undefined ? { merchant: dailyMerchant } : {}),
      };
    }
  }

  if (fee < 0) errors.push('手續費不可為負數');
  if (tax < 0) errors.push('交易稅不可為負數');

  // 依事件類型執行專屬欄位規則驗證
  if (isValidType) {
    switch (type) {
      case 'deposit': {
        if (currency !== 'TWD') {
          errors.push(`入金僅支援新台幣 (TWD)，不允許 ${currency || '(空白)'}`);
        }
        if (amount === undefined || amount <= 0) {
          errors.push('入金金額必須大於 0');
        }
        break;
      }
      case 'withdraw': {
        if (!currency) errors.push('出金缺少幣別');
        if (amount === undefined || amount <= 0) {
          errors.push('出金金額必須大於 0');
        }
        if (twdEquivalent !== undefined && twdEquivalent < 0) {
          errors.push('台幣約當金額不可為負數');
        }
        break;
      }
      case 'transfer': {
        if (!currency) errors.push('轉帳缺少幣別');
        if (amount === undefined || amount <= 0) errors.push('轉帳金額必須大於 0');
        if (targetAccountId === undefined || !Number.isInteger(targetAccountId) || targetAccountId <= 0) {
          errors.push('跨帳戶轉帳必須提供有效的目標帳戶 ID');
        }
        break;
      }
      case 'dividend': {
        if (!currency) errors.push('配息缺少幣別');
        if (amount === undefined || amount < 0) {
          errors.push('配息金額不可為負數或空白');
        }
        break;
      }
      case 'fx_exchange': {
        if (!fromCurrency || !toCurrency) {
          errors.push('換匯必須指定來源幣別與目標幣別');
        } else if (fromCurrency === toCurrency) {
          errors.push('換匯來源幣別與目標幣別不可相同');
        }
        if (fromAmount === undefined || fromAmount <= 0) {
          errors.push('換匯來源金額必須大於 0');
        }
        if (toAmount === undefined || toAmount <= 0) {
          errors.push('換匯目標金額必須大於 0');
        }
        break;
      }
      case 'corporate_action': {
        if (!symbol) errors.push('公司行動必須填寫標的代號');
        if (!VALID_ACTION_KINDS.has(rawActionKind as CorporateActionKind)) {
          errors.push(
            `無效的公司行動類型「${rawActionKind || '(空白)'}」，僅支援 split（分割）或 reverse_split（反分割）`,
          );
        }
        if (ratioNumerator === undefined || ratioNumerator <= 0) {
          errors.push('公司行動比例分子必須大於 0');
        }
        if (ratioDenominator === undefined || ratioDenominator <= 0) {
          errors.push('公司行動比例分母必須大於 0');
        }
        if (amount !== undefined && amount < 0) {
          errors.push('反分割畸零股退現金額不可為負數');
        }
        break;
      }
      case 'buy':
      case 'sell': {
        if (!currency) errors.push('買賣交易缺少幣別');
        if (!symbol) errors.push('買賣交易必須填寫標的代號');
        if (quantity === undefined || quantity <= 0) {
          errors.push('買賣股數必須大於 0');
        }
        if (unitPrice === undefined || unitPrice < 0) {
          errors.push('成交單價不可為負數或空白');
        }
        break;
      }
    }
  }

  if (errors.length > 0 || !normalizedDate) {
    return {
      rowIndex,
      lineNumber,
      rawRow,
      errors,
    };
  }

  const event: ParsedCandidateEvent = {
    date: normalizedDate,
    type,
    ...(type === 'buy' && resolvedTradeKind ? { tradeKind: resolvedTradeKind } : {}),
    ...(type === 'dividend' && resolvedIncomeCategory
      ? { incomeCategory: resolvedIncomeCategory }
      : {}),
    currency: currency || 'TWD',
    ...(amount !== undefined ? { amount } : {}),
    ...(twdEquivalent !== undefined ? { twdEquivalent } : {}),
    ...(targetAccountId !== undefined ? { targetAccountId } : {}),
    ...(fromCurrency !== undefined ? { fromCurrency } : {}),
    ...(fromAmount !== undefined ? { fromAmount } : {}),
    ...(toCurrency !== undefined ? { toCurrency } : {}),
    ...(toAmount !== undefined ? { toAmount } : {}),
    ...(symbol !== undefined ? { symbol } : {}),
    ...(assetName !== undefined ? { assetName } : {}),
    ...(assetType !== undefined ? { assetType } : {}),
    ...(quantity !== undefined ? { quantity } : {}),
    ...(unitPrice !== undefined ? { unitPrice } : {}),
    fee,
    ...(feeCurrency !== undefined ? { feeCurrency } : {}),
    tax,
    ...(VALID_ACTION_KINDS.has(rawActionKind as CorporateActionKind)
      ? { actionKind: rawActionKind as CorporateActionKind }
      : {}),
    ...(ratioNumerator !== undefined ? { ratioNumerator } : {}),
    ...(ratioDenominator !== undefined ? { ratioDenominator } : {}),
    ...(note !== undefined ? { note } : {}),
  };

  return {
    rowIndex,
    lineNumber,
    rawRow,
    event,
    ...(dailySyncMeta !== undefined ? { dailySyncMeta } : {}),
    errors: [],
  };
}

/**
 * Sand Dollar 標準投資 CSV 匯入外掛實體
 */
export const sandDollarCsvPlugin: BrokerImportPlugin = {
  id: 'sand_dollar_csv',
  name: 'Sand Dollar 標準 CSV',
  description: '支援 Sand Dollar 標準欄位格式（含 UTF-8 / Big5 編碼及民國／西元日期自動正規化）',
  supportedExtensions: ['.csv'],

  generateTemplateCsv(): string {
    const sampleObjects: Array<Partial<Record<StandardHeaderKey, string>>> = [
      { date: '2026-01-02', type: 'deposit', currency: 'TWD', amount: '200000', fee: '0', feeCurrency: 'TWD', tax: '0', note: '起始加碼入金' },
      { date: '2026-01-05', type: 'buy', tradeKind: 'market', currency: 'TWD', symbol: '2330', assetName: '台積電', assetType: 'tw_stock', quantity: '100', unitPrice: '900', fee: '128', feeCurrency: 'TWD', tax: '0', note: '台股買進範例' },
      { date: '2026-01-10', type: 'fx_exchange', currency: 'TWD', fromCurrency: 'TWD', fromAmount: '32500', toCurrency: 'USD', toAmount: '1000', fee: '0', feeCurrency: 'TWD', tax: '0', note: '換匯美元範例' },
      { date: '2026-01-15', type: 'buy', tradeKind: 'market', currency: 'USD', symbol: 'VOO', assetName: 'Vanguard S&P 500 ETF', assetType: 'us_etf', quantity: '2', unitPrice: '480', fee: '0', feeCurrency: 'USD', tax: '0', note: '美股買進範例' },
      { date: '2026-02-01', type: 'dividend', incomeCategory: 'dividend', currency: 'TWD', amount: '450', symbol: '2330', assetName: '台積電', assetType: 'tw_stock', fee: '0', feeCurrency: 'TWD', tax: '0', note: '現金股利範例' },
      { date: '2026-02-15', type: 'corporate_action', currency: 'TWD', symbol: '2330', assetName: '台積電', assetType: 'tw_stock', fee: '0', feeCurrency: 'TWD', tax: '0', actionKind: 'split', ratioNumerator: '2', ratioDenominator: '1', note: '股票分割範例' },
      { date: '2026-03-01', type: 'sell', currency: 'TWD', symbol: '2330', assetName: '台積電', assetType: 'tw_stock', quantity: '50', unitPrice: '520', fee: '37', feeCurrency: 'TWD', tax: '78', note: '賣出範例（系統將自動採 FIFO 配對）' },
    ];

    const sampleRows: unknown[][] = [
      [...STANDARD_CSV_HEADERS],
      ...sampleObjects.map((obj) => STANDARD_CSV_HEADERS.map((key) => obj[key] ?? '')),
    ];

    const body = sampleRows.map(formatCsvRow).join('\r\n');
    return ensureUtf8Bom(`${body}\r\n`);
  },

  parse(rawData: ImportRawInput): BrokerPluginParseResult {
    const text = decodeImportText(rawData);
    const matrix = parseCsvRows(text);

    if (matrix.length === 0) {
      return {
        rows: [],
        errors: ['CSV 檔案內容為空，請確認是否包含表頭與交易資料列'],
      };
    }

    const headerRow = matrix[0];
    const columnIndexMap: Partial<Record<StandardHeaderKey, number>> = {};

    headerRow.forEach((col, index) => {
      const normalizedKey = col.trim().toLowerCase().replace(/\s+/g, '');
      const mapped = lookupOwnRecord(HEADER_ALIAS_MAP, normalizedKey);
      if (mapped && columnIndexMap[mapped] === undefined) {
        columnIndexMap[mapped] = index;
      }
    });

    if (columnIndexMap.date === undefined || columnIndexMap.type === undefined) {
      return {
        rows: [],
        errors: ['CSV 表頭缺少必要欄位「date（日期）」或「type（事件類型）」'],
      };
    }

    const dataRows = matrix.slice(1);
    if (dataRows.length === 0) {
      return {
        rows: [],
        errors: ['CSV 檔案僅包含表頭，沒有任何交易資料列'],
      };
    }

    const rows = dataRows.map((rawRow, rowIndex) =>
      parseSingleRow(rawRow, rowIndex, columnIndexMap),
    );

    return {
      rows,
      errors: [],
    };
  },
};
