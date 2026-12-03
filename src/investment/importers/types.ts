/**
 * @file types.ts
 * @description 投資模組券商匯入管線與外掛註冊表之共用型別定義
 */

import type { TrackerDatabase } from '@/db';
import type { InvestmentDatabase } from '@/db/investmentDb';
import type {
  InvestmentAccount,
  InvestmentAssetType,
  InvestmentEvent,
  LedgerIssue,
  LedgerReplayResult,
} from '@/types/investment';

/**
 * 匯入外掛支援之原始輸入資料格式
 */
export type ImportRawInput = string | ArrayBuffer | Uint8Array;

/**
 * 股名對應標的代號查找結果項目
 */
export interface SymbolResolutionEntry {
  /** 標的代號 */
  symbol: string;
  /** 標的顯示名稱 */
  assetName?: string;
  /** 資產類型 */
  assetType?: InvestmentAssetType;
  /** 上市／上櫃市場別 */
  market?: 'TWSE' | 'TPEx';
}

/**
 * 股名正規化鍵值對應標的之查找表型別
 */
export type SymbolByNameLookupMap =
  | ReadonlyMap<string, string | SymbolResolutionEntry>
  | Record<string, string | SymbolResolutionEntry>;

/**
 * 無法自動對應代號之未解析股名彙總項目
 */
export interface UnresolvedSymbolItem {
  /** 首見之原始股名（已修剪前後空白） */
  rawName: string;
  /** 正規化後之股名查找鍵值 */
  normalizedName: string;
  /** 出現列數 */
  rowCount: number;
}

/**
 * 券商外掛解析選填參數
 */
export interface BrokerPluginParseOptions {
  /** 股名正規化鍵值 -> 標的代號或完整對應項目查找表 */
  symbolByNameMap?: SymbolByNameLookupMap;
}

/**
 * 單列 CSV 解析出之跨帳本日常同步中繼資料
 */
export interface ImportRowDailySyncMeta {
  /** 目標同步之日常紀錄類型 */
  targetDailyType: 'expense' | 'income';
  /** CSV 原欄位標記之同步類型（與 targetDailyType 一致） */
  dailySyncType: 'expense' | 'income';
  /** 日常分類名稱（CSV 留空時可由批次預設值補齊） */
  category?: string;
  /** 支出支付方式（同步日常支出時使用） */
  paymentMethod?: string;
  /** 收入來源（同步日常收入時使用） */
  incomeSource?: string;
  /** 消費店家名稱（同步日常支出時使用） */
  merchant?: string;
}

/**
 * 匯入精靈或管線批次補齊之日常同步預設設定
 */
export interface ImportDailySyncDefaults {
  /** 批次預設日常分類 */
  category?: string;
  /** 批次預設支出支付方式 */
  paymentMethod?: string;
  /** 批次預設收入來源 */
  incomeSource?: string;
  /** 批次預設消費店家 */
  merchant?: string;
}

/**
 * 外掛解析單列資料後的候選事件結構（尚未填入最終 accountId 與時間戳記）
 */
export type ParsedCandidateEvent = Omit<InvestmentEvent, 'id' | 'accountId' | 'createdAt' | 'updatedAt'> & {
  accountId?: number;
};

/**
 * 券商外掛解析單一資料列之結果
 */
export interface ParsedImportRow {
  /** 資料列索引（從 0 開始，不含表頭列） */
  rowIndex: number;
  /** 原始檔案行號（含表頭列，從 2 起算） */
  lineNumber: number;
  /** 原始欄位字串陣列 */
  rawRow: string[];
  /** 解析成功並正規化後的事件資料（若格式有誤則可能為 undefined） */
  event?: ParsedCandidateEvent;
  /** 跨帳本日常同步中繼設定（若有標註 dailySyncType 時產出） */
  dailySyncMeta?: ImportRowDailySyncMeta;
  /** 單列格式驗證錯誤訊息清單 */
  errors: string[];
}

/**
 * 券商外掛整體解析結果
 */
export interface BrokerPluginParseResult {
  /** 解析後的資料列清單 */
  rows: ParsedImportRow[];
  /** 檔案級別或表頭欄位缺失錯誤訊息清單 */
  errors: string[];
  /** 非阻斷性提醒或截斷警告清單 */
  warnings?: string[];
  /** 無法對應標的代號之未解析股名清單 */
  unresolvedSymbols?: UnresolvedSymbolItem[];
}

/**
 * 內建券商交易匯入外掛契約
 */
export interface BrokerImportPlugin {
  /** 唯一外掛識別碼 */
  readonly id: string;
  /** 顯示用外掛名稱 */
  readonly name: string;
  /** 外掛格式簡要說明 */
  readonly description: string;
  /** 支援副檔名清單 */
  readonly supportedExtensions: readonly string[];
  /**
   * 產生標準匯入範本 CSV 字串（含 UTF-8 BOM）
   */
  generateTemplateCsv(): string;
  /**
   * 將原始 CSV 位元組或字串解析為標準化事件列清單
   *
   * @param rawData - 原始檔案內容
   * @param options - 選填外掛解析參數（如股名對應查表）
   */
  parse(
    rawData: ImportRawInput,
    options?: BrokerPluginParseOptions,
  ): BrokerPluginParseResult | Promise<BrokerPluginParseResult>;
}

/**
 * 預覽階段單列交易與重複比對狀態
 */
export interface PreviewImportRow {
  /** 資料列索引（從 0 開始） */
  rowIndex: number;
  /** 原始檔案行號 */
  lineNumber: number;
  /** 原始欄位值 */
  rawRow: string[];
  /** 結合目標帳戶後的完整待寫入事件（無 id） */
  event?: Omit<InvestmentEvent, 'id'>;
  /** 結合批次預設值後的日常同步中繼設定 */
  dailySyncMeta?: ImportRowDailySyncMeta;
  /** 單列格式驗證錯誤 */
  errors: string[];
  /** 是否與資料庫既有事件重複 */
  isDuplicate: boolean;
  /** 命中重複之既有事件 ID */
  duplicateOfEventId?: number;
  /** 是否納入本次寫入清單 */
  included: boolean;
}

/**
 * 執行匯入預覽之輸入參數
 */
export interface PreviewBrokerImportOptions {
  /** 外掛識別碼 */
  pluginId: string;
  /** 原始檔案內容 */
  rawData: ImportRawInput;
  /** 目標匯入投資帳戶 ID */
  accountId: number;
  /** 目前系統內所有投資帳戶 */
  existingAccounts: InvestmentAccount[];
  /** 目前系統內所有既有投資事件 */
  existingEvents: InvestmentEvent[];
  /** 強制納入寫入之重複列 rowIndex 清單 */
  forceIncludeDuplicateIndices?: number[];
  /** 批次補齊日常同步設定預設值（用於補齊 CSV 留空之分類、支付方式或店家） */
  dailySyncDefaults?: ImportDailySyncDefaults;
  /** 單列逐筆日常同步設定覆寫（key 為 rowIndex，優先序高於 CSV 原值與批次預設） */
  dailySyncOverridesByRowIndex?: Record<number, Partial<ImportRowDailySyncMeta>>;
  /** 停用日常同步之資料列 rowIndex 清單（列入時僅寫入投資帳本、不雙寫日常帳本） */
  disabledDailySyncRowIndices?: number[];
  /** 股名對應標的查找表 */
  symbolByNameMap?: SymbolByNameLookupMap;
  /** 額外併入本次匯入與重放試算的事件（例如市場建議股票分割公司行動） */
  extraEvents?: Array<Omit<InvestmentEvent, 'id'>>;
  /** 隨本次匯入同步更新至本機標的字典之項目清單 */
  symbolsToUpsert?: Array<{ symbol: string; assetName?: string }>;
}

/**
 * 匯入預覽完整檢核結果
 */
export interface BrokerImportPreviewResult {
  /** 是否完全合法且可執行原子寫入 */
  valid: boolean;
  /** 所使用之外掛 ID */
  pluginId: string;
  /** 目標帳戶 ID */
  accountId: number;
  /** 檔案級錯誤清單 */
  fileErrors: string[];
  /** 非阻斷性提醒或截斷警告清單 */
  warnings?: string[];
  /** 無法對應標的代號之未解析股名清單 */
  unresolvedSymbols?: UnresolvedSymbolItem[];
  /** 隨本次匯入同步寫入或補齊至本機標的字典之項目清單 */
  symbolsToUpsert?: Array<{ symbol: string; assetName?: string }>;
  /** 逐列預覽清單 */
  rows: PreviewImportRow[];
  /** 偵測為疑似重複的總列數 */
  duplicateCount: number;
  /** 本次預計寫入的事件陣列（賣出事件已完成 FIFO 預配對與 allocationMode: 'fifo' 標記） */
  eventsToCommit: Array<Omit<InvestmentEvent, 'id'>>;
  /** 內部使用：每個待寫入事件對應之日常同步中繼設定（索引對齊 eventsToCommit） */
  commitDailySyncMetas?: Array<ImportRowDailySyncMeta | undefined>;
  /** 本次預覽所套用之批次日常同步預設值 */
  dailySyncDefaults?: ImportDailySyncDefaults;
  /** 全時間序重放防呆衝突清單 */
  ledgerIssues: LedgerIssue[];
  /** 模擬重放完整帳務結果 */
  replayResult?: LedgerReplayResult;
  /** 內部使用：每個待寫入事件對應之預配對臨時識別碼（索引對齊 eventsToCommit） */
  commitTempIds?: number[];
}

/**
 * 執行原子寫入之輸入參數
 */
export interface CommitBrokerImportOptions {
  /** 目標匯入投資帳戶 ID */
  accountId: number;
  /** 由 previewBrokerImport 產出的預覽結果 */
  previewResult: BrokerImportPreviewResult;
  /** 選填之投資資料庫實例（預設使用全域 investmentDb） */
  dbInstance?: InvestmentDatabase;
  /** 選填之日常帳本資料庫實例（預設使用全域 db，供測試隔離） */
  dailyDb?: TrackerDatabase;
  /** 選填之批次日常同步預設設定（未提供時採用預覽結果內已合併設定） */
  dailySyncDefaults?: ImportDailySyncDefaults;
}

/**
 * 原子寫入執行結果
 */
export interface CommitBrokerImportResult {
  /** 是否寫入成功 */
  success: boolean;
  /** 實際寫入的事件筆數 */
  importedCount: number;
  /** 失敗原因訊息清單 */
  errors: string[];
  /** 帳務重放防呆問題清單 */
  ledgerIssues?: LedgerIssue[];
}
