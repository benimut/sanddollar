/**
 * @file utils.ts
 * @description 投資模組匯入與匯出共用編碼偵測、CSV 解析／跳脫與民國／西元日期正規化工具
 */

import type { ImportRawInput } from './types';

/** UTF-8 BOM 字元 */
export const UTF8_BOM = '\uFEFF';

/** 匯入／備份檔案大小上限（10 MB） */
export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;

/**
 * 檢查檔案大小是否位於允許的匯入上限（10 MB）內
 *
 * @param file - 具備 `size` 屬性的檔案物件
 * @returns 未超過上限回傳 `true`，超過則回傳 `false`
 */
export function isFileWithinImportLimit(file: Pick<File, 'size'>): boolean {
  return file.size <= MAX_IMPORT_FILE_BYTES;
}

/**
 * 剝除字串開頭可能存在的 UTF-8 BOM 字元
 *
 * @param text - 原始字串
 * @returns 去除開頭 BOM 後的字串
 */
export function stripUtf8Bom(text: string): string {
  return text.startsWith(UTF8_BOM) ? text.slice(1) : text;
}

/**
 * 確保匯出字串開頭包含 UTF-8 BOM，以利 Excel 正確開啟繁體中文內容
 *
 * @param text - 原始 CSV 字串
 * @returns 含 UTF-8 BOM 前綴之字串
 */
export function ensureUtf8Bom(text: string): string {
  return text.startsWith(UTF8_BOM) ? text : `${UTF8_BOM}${text}`;
}

/**
 * 將原始匯入檔案內容（字串、ArrayBuffer 或 Uint8Array）自動偵測編碼並解碼為 UTF-8 字串
 * 優先順序：UTF-8 BOM -> UTF-16 BOM -> 嚴格 UTF-8 -> Big5 繁體中文
 *
 * @param rawData - 原始字串或二進位位元組資料
 * @returns 解碼且已剝除 BOM 的標準字串
 */
export function decodeImportText(rawData: ImportRawInput): string {
  if (typeof rawData === 'string') {
    return stripUtf8Bom(rawData);
  }

  const bytes = rawData instanceof Uint8Array ? rawData : new Uint8Array(rawData);
  if (bytes.length === 0) {
    return '';
  }

  // 1. 檢查 UTF-8 BOM (EF BB BF)
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const decoded = new TextDecoder('utf-8').decode(bytes.subarray(3));
    return stripUtf8Bom(decoded);
  }

  // 2. 檢查 UTF-16 LE / BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return stripUtf8Bom(new TextDecoder('utf-16le').decode(bytes.subarray(2)));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return stripUtf8Bom(new TextDecoder('utf-16be').decode(bytes.subarray(2)));
  }

  // 3. 嘗試嚴格 UTF-8 解碼；若失敗則視同傳統券商常見之 Big5 編碼
  try {
    const utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return stripUtf8Bom(utf8Text);
  } catch {
    try {
      const big5Text = new TextDecoder('big5', { fatal: false }).decode(bytes);
      return stripUtf8Bom(big5Text);
    } catch {
      return stripUtf8Bom(new TextDecoder('utf-8').decode(bytes));
    }
  }
}

/**
 * 依據 RFC 4180 規範解析 CSV 文字為二維欄位陣列
 * 支援 CRLF/LF/CR 換行、引號內逗號、引號內換行與雙引號跳脫（""），並自動忽略空白列
 *
 * @param text - 已解碼之 CSV 文字
 * @returns 二維欄位字串陣列
 */
export function parseCsvRows(text: string): string[][] {
  const cleanText = stripUtf8Bom(text);
  if (!cleanText) return [];

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i += 1) {
    const ch = cleanText[i];

    if (inQuotes) {
      if (ch === '"') {
        const next = cleanText[i + 1];
        if (next === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      continue;
    }

    if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && cleanText[i + 1] === '\n') {
        i += 1;
      }
      currentRow.push(currentField);
      if (!isBlankCsvRow(currentRow)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
      continue;
    }

    currentField += ch;
  }

  // 處理檔尾無換行之最後一列
  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    if (!isBlankCsvRow(currentRow)) {
      rows.push(currentRow);
    }
  }

  return rows;
}

/**
 * 判斷解析後的一列是否為全空列
 */
function isBlankCsvRow(row: string[]): boolean {
  return row.every((cell) => cell.trim() === '');
}

/**
 * 將單一欄位值跳脫為符合 RFC 4180 之 CSV 儲存格字串，並防範試算表公式注入
 *
 * @param value - 原始欄位值
 * @returns 已視需要加上防公式注入單引號與 RFC 4180 雙引號跳脫的字串
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);

  const str = String(value);
  const isPlainDecimalNumber = /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(str.trim());
  const hasFormulaPrefix = /^[\t\r]/.test(str) || /^[=+\-@]/.test(str.trimStart());
  const safeStr = hasFormulaPrefix && !isPlainDecimalNumber ? `'${str}` : str;

  if (/[",\r\n]/.test(safeStr)) {
    return `"${safeStr.replace(/"/g, '""')}"`;
  }
  return safeStr;
}

/**
 * 將欄位陣列串接為單行 CSV 文字
 *
 * @param cells - 欄位值陣列
 * @returns 單行 CSV 字串
 */
export function formatCsvRow(cells: unknown[]): string {
  return cells.map(escapeCsvCell).join(',');
}

/**
 * 驗證西元年月日是否為真實存在的曆法日期，並格式化為 YYYY-MM-DD
 */
function formatValidatedIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return null;
  }

  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * 將民國年（斜線、連字號、緊湊 6~7 碼）或西元年日期字串正規化為 YYYY-MM-DD
 * 若日期不存在（如 2026-02-30、非閏年 115/02/29）或格式無效則回傳 null
 *
 * @param raw - 原始日期字串
 * @returns 標準 YYYY-MM-DD 字串或 null
 */
export function normalizeRocOrIsoDate(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. 分隔符格式：YYYY/M/D、YYYY-M-D、YYY/M/D、YYY-M-D
  const sepMatch = /^(\d{2,4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(trimmed);
  if (sepMatch) {
    const rawYear = Number(sepMatch[1]);
    const month = Number(sepMatch[2]);
    const day = Number(sepMatch[3]);
    const year = sepMatch[1].length <= 3 ? rawYear + 1911 : rawYear;
    return formatValidatedIsoDate(year, month, day);
  }

  // 2. 緊湊純數字格式：8 碼西元 YYYYMMDD、7 碼民國 YYYMMDD、6 碼民國 YYMMDD
  if (/^\d{8}$/.test(trimmed)) {
    const year = Number(trimmed.slice(0, 4));
    const month = Number(trimmed.slice(4, 6));
    const day = Number(trimmed.slice(6, 8));
    return formatValidatedIsoDate(year, month, day);
  }

  if (/^\d{7}$/.test(trimmed)) {
    const year = Number(trimmed.slice(0, 3)) + 1911;
    const month = Number(trimmed.slice(3, 5));
    const day = Number(trimmed.slice(5, 7));
    return formatValidatedIsoDate(year, month, day);
  }

  if (/^\d{6}$/.test(trimmed)) {
    const year = Number(trimmed.slice(0, 2)) + 1911;
    const month = Number(trimmed.slice(2, 4));
    const day = Number(trimmed.slice(4, 6));
    return formatValidatedIsoDate(year, month, day);
  }

  return null;
}

/**
 * 解析含有千分位逗號的數字字串
 *
 * @param raw - 原始字串
 * @returns 欄位空白回傳 undefined；格式合法回傳數值；無法解析回傳 NaN
 */
export function parseImportNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : Number.NaN;
}

/**
 * 將標的名稱正規化為查找鍵值（用於券商股名比對）
 * 規則：NFKC 全半形統一 -> 去除半形／全形空白 -> 「臺」轉「台」 -> 轉大寫
 *
 * @param name - 原始標的名稱
 * @returns 正規化後之查找鍵值字串
 */
export function normalizeAssetNameForLookup(name: string): string {
  return (name ?? '')
    .normalize('NFKC')
    .replace(/[\s\u3000]+/g, '')
    .replace(/臺/g, '台')
    .toUpperCase();
}
