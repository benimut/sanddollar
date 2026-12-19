
import type { TrackerDatabase } from '@/db';
import type { InvestmentDatabase } from '@/db/investmentDb';
import type {
  InvestmentAccount,
  InvestmentAssetType,
  InvestmentEvent,
  LedgerIssue,
  LedgerReplayResult,
} from '@/types/investment';

export type ImportRawInput = string | ArrayBuffer | Uint8Array;

export interface SymbolResolutionEntry {
  symbol: string;
  assetName?: string;
  assetType?: InvestmentAssetType;
  market?: 'TWSE' | 'TPEx';
}

export type SymbolByNameLookupMap =
  | ReadonlyMap<string, string | SymbolResolutionEntry>
  | Record<string, string | SymbolResolutionEntry>;

export interface UnresolvedSymbolItem {
  rawName: string;
  normalizedName: string;
  rowCount: number;
}

export interface BrokerPluginParseOptions {
  symbolByNameMap?: SymbolByNameLookupMap;
}

export interface ImportRowDailySyncMeta {
  targetDailyType: 'expense' | 'income';
  dailySyncType: 'expense' | 'income';
  category?: string;
  paymentMethod?: string;
  incomeSource?: string;
  merchant?: string;
}

export interface ImportDailySyncDefaults {
  category?: string;
  paymentMethod?: string;
  incomeSource?: string;
  merchant?: string;
}

export type ParsedCandidateEvent = Omit<InvestmentEvent, 'id' | 'accountId' | 'createdAt' | 'updatedAt'> & {
  accountId?: number;
};

export interface ParsedImportRow {
  rowIndex: number;
  lineNumber: number;
  rawRow: string[];
  event?: ParsedCandidateEvent;
  dailySyncMeta?: ImportRowDailySyncMeta;
  errors: string[];
}

export interface BrokerPluginParseResult {
  rows: ParsedImportRow[];
  errors: string[];
  warnings?: string[];
  unresolvedSymbols?: UnresolvedSymbolItem[];
}

export interface BrokerImportPlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly supportedExtensions: readonly string[];
  generateTemplateCsv(): string;
  parse(
    rawData: ImportRawInput,
    options?: BrokerPluginParseOptions,
  ): BrokerPluginParseResult | Promise<BrokerPluginParseResult>;
}

export interface PreviewImportRow {
  rowIndex: number;
  lineNumber: number;
  rawRow: string[];
  event?: Omit<InvestmentEvent, 'id'>;
  dailySyncMeta?: ImportRowDailySyncMeta;
  errors: string[];
  isDuplicate: boolean;
  duplicateOfEventId?: number;
  included: boolean;
}

export interface PreviewBrokerImportOptions {
  pluginId: string;
  rawData: ImportRawInput;
  accountId: number;
  existingAccounts: InvestmentAccount[];
  existingEvents: InvestmentEvent[];
  forceIncludeDuplicateIndices?: number[];
  dailySyncDefaults?: ImportDailySyncDefaults;
  dailySyncOverridesByRowIndex?: Record<number, Partial<ImportRowDailySyncMeta>>;
  disabledDailySyncRowIndices?: number[];
  symbolByNameMap?: SymbolByNameLookupMap;
  extraEvents?: Array<Omit<InvestmentEvent, 'id'>>;
  symbolsToUpsert?: Array<{ symbol: string; assetName?: string }>;
}

export interface BrokerImportPreviewResult {
  valid: boolean;
  pluginId: string;
  accountId: number;
  fileErrors: string[];
  warnings?: string[];
  unresolvedSymbols?: UnresolvedSymbolItem[];
  symbolsToUpsert?: Array<{ symbol: string; assetName?: string }>;
  rows: PreviewImportRow[];
  duplicateCount: number;
  eventsToCommit: Array<Omit<InvestmentEvent, 'id'>>;
  commitDailySyncMetas?: Array<ImportRowDailySyncMeta | undefined>;
  dailySyncDefaults?: ImportDailySyncDefaults;
  /** 全時間序重放防呆衝突清單 */
  ledgerIssues: LedgerIssue[];
  replayResult?: LedgerReplayResult;
  commitTempIds?: number[];
}

export interface CommitBrokerImportOptions {
  accountId: number;
  previewResult: BrokerImportPreviewResult;
  dbInstance?: InvestmentDatabase;
  dailyDb?: TrackerDatabase;
  dailySyncDefaults?: ImportDailySyncDefaults;
}

export interface CommitBrokerImportResult {
  success: boolean;
  importedCount: number;
  errors: string[];
  /** 帳務重放防呆問題清單 */
  ledgerIssues?: LedgerIssue[];
}
