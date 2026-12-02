/**
 * @file types.ts
 * @description 投資模組券商匯入管線與外掛註冊表之共用型別定義
 */

import type { InvestmentDatabase } from '@/db/investmentDb';
import type {
  InvestmentAccount,
  InvestmentEvent,
  LedgerIssue,
  LedgerReplayResult,
} from '@/types/investment';

/**
 * 匯入外掛支援之原始輸入資料格式
 */
export type ImportRawInput = string | ArrayBuffer | Uint8Array;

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
   */
  parse(rawData: ImportRawInput): BrokerPluginParseResult;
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
  /** 逐列預覽清單 */
  rows: PreviewImportRow[];
  /** 偵測為疑似重複的總列數 */
  duplicateCount: number;
  /** 本次預計寫入的事件陣列（賣出事件已完成 FIFO 預配對與 allocationMode: 'fifo' 標記） */
  eventsToCommit: Array<Omit<InvestmentEvent, 'id'>>;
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
