
import type {
  InvestmentEventType,
  InvestmentTradeKind,
} from '@/types/investment';
import type {
  BrokerImportPlugin,
  BrokerPluginParseOptions,
  BrokerPluginParseResult,
  ImportRawInput,
  ParsedCandidateEvent,
  ParsedImportRow,
  SymbolByNameLookupMap,
  SymbolResolutionEntry,
  UnresolvedSymbolItem,
} from '../types';
import {
  decodeImportText,
  ensureUtf8Bom,
  formatCsvRow,
  normalizeAssetNameForLookup,
  normalizeRocOrIsoDate,
  parseCsvRows,
  parseImportNumber,
} from '../utils';

export { normalizeAssetNameForLookup };

export const CATHAY_SEC_TW_CSV_PLUGIN_ID = 'cathay_sec_tw_csv';

export const CATHAY_SEC_TW_CSV_HEADERS = [
  '股名',
  '日期',
  '成交股數',
  '淨收付金額',
  '買賣別',
  '成交價',
  '成本',
  '手續費',
  '交易稅',
  '稅款',
  '融資金額',
  '利息',
  '借券費',
  '委託書號',
  '幣別',
] as const;

const REQUIRED_CATHAY_HEADERS = [
  '股名',
  '日期',
  '成交股數',
  '淨收付金額',
  '買賣別',
  '成交價',
  '成本',
  '手續費',
  '交易稅',
  '委託書號',
] as const;

const CATHAY_TRUNCATION_PATTERN =
  /總計有\s*(\d+)\s*筆.*?(?:當前資料為|顯示)\s*\d+\s*[-~至]\s*(\d+)\s*筆/;

const CATHAY_BUY_SIDES = new Set(['現股買', '零股買', '定股買', '定期定額買', '現買']);

const CATHAY_SELL_SIDES = new Set(['現股賣', '零股賣', '現賣']);

const TWD_CURRENCY_ALIASES = new Set(['', '新台幣', '台幣', '新臺幣', '臺幣', 'TWD']);

const SHA256_INIT_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256HexSync(inputBytes: Uint8Array): string {
  const msgLen = inputBytes.length;
  const totalLen = Math.ceil((msgLen + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(inputBytes, 0);
  padded[msgLen] = 0x80;

  const bitLen = msgLen * 8;
  const bitLenHigh = Math.floor(bitLen / 0x100000000);
  const bitLenLow = bitLen >>> 0;
  const lenView = new DataView(padded.buffer);
  lenView.setUint32(totalLen - 8, bitLenHigh, false);
  lenView.setUint32(totalLen - 4, bitLenLow, false);

  const h = new Uint32Array(SHA256_INIT_H);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = lenView.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let hex = '';
  for (let i = 0; i < h.length; i += 1) {
    hex += h[i].toString(16).padStart(8, '0');
  }
  return hex;
}

/**
 * 計算外部券商委託書號之單向不可逆短雜湊（16 位小寫 hex）
 * 以標準 SHA-256 針對 `${date}|${symbol}|${orderNo}` 之 UTF-8 位元組運算，絕不保存原始明文委託書號。
 *
 * @param date - 正規化後之交易日期（YYYY-MM-DD）
 * @param symbol - 標的代號
 * @param orderNo - 原始委託書號
 * @returns 前 16 位小寫十六進位雜湊字串
 */
export function computeExternalRefHash(date: string, symbol: string, orderNo: string): string {
  const payload = `${date.trim()}|${symbol.trim()}|${orderNo.trim()}`;
  const bytes = new TextEncoder().encode(payload);
  return sha256HexSync(bytes).slice(0, 16);
}

function normalizeSymbolLookupMap(
  input?: SymbolByNameLookupMap,
): Map<string, SymbolResolutionEntry> {
  const map = new Map<string, SymbolResolutionEntry>();
  if (!input) return map;

  const insertEntry = (rawKey: string, val: string | SymbolResolutionEntry | undefined) => {
    if (!val) return;
    const normKey = normalizeAssetNameForLookup(rawKey);
    if (!normKey) return;

    if (typeof val === 'string') {
      const sym = val.trim();
      if (sym) {
        map.set(normKey, { symbol: sym });
      }
      return;
    }

    const sym = typeof val.symbol === 'string' ? val.symbol.trim() : '';
    if (!sym) return;
    map.set(normKey, {
      symbol: sym,
      ...(val.assetName?.trim() ? { assetName: val.assetName.trim() } : {}),
      ...(val.assetType ? { assetType: val.assetType } : {}),
      ...(val.market ? { market: val.market } : {}),
    });
  };

  if (typeof (input as ReadonlyMap<string, string | SymbolResolutionEntry>).forEach === 'function') {
    (input as ReadonlyMap<string, string | SymbolResolutionEntry>).forEach((val, key) => {
      insertEntry(key, val);
    });
    return map;
  }

  for (const [key, val] of Object.entries(input as Record<string, string | SymbolResolutionEntry>)) {
    insertEntry(key, val);
  }
  return map;
}

function mapCathayTradeSide(
  tradeSide: string,
): { type: InvestmentEventType; tradeKind?: InvestmentTradeKind } | null {
  if (CATHAY_BUY_SIDES.has(tradeSide)) {
    return { type: 'buy', tradeKind: 'market' };
  }
  if (CATHAY_SELL_SIDES.has(tradeSide)) {
    return { type: 'sell' };
  }
  return null;
}

function normalizeCathayCurrency(rawCurrency: string): string {
  const trimmed = rawCurrency.replace(/\s+/g, '');
  if (TWD_CURRENCY_ALIASES.has(trimmed) || TWD_CURRENCY_ALIASES.has(trimmed.toUpperCase())) {
    return 'TWD';
  }
  return trimmed.toUpperCase();
}

export const cathaySecTwCsvPlugin: BrokerImportPlugin = {
  id: CATHAY_SEC_TW_CSV_PLUGIN_ID,
  name: '國泰證券（台股歷史成交明細 CSV）',
  description:
    '支援國泰證券匯出之 15 欄台股歷史成交明細 CSV（自動跳過截斷提示行、換算零股成本尾差、去識別化委託書號雜湊去重）。',
  supportedExtensions: ['.csv'],

  generateTemplateCsv(): string {
    const headerRow = formatCsvRow([...CATHAY_SEC_TW_CSV_HEADERS]);
    const sample1 = formatCsvRow([
      '範例電子',
      '2026/02/03',
      '100',
      '-10014',
      '現股買',
      '100',
      '10000',
      '14',
      '0',
      '0',
      '0',
      '0',
      '0',
      'DEMO001',
      'TWD',
    ]);
    const sample2 = formatCsvRow([
      '範例電子',
      '2026/03/10',
      '100',
      '10953',
      '現股賣',
      '110',
      '11000',
      '15',
      '32',
      '0',
      '0',
      '0',
      '0',
      'DEMO002',
      'TWD',
    ]);
    return ensureUtf8Bom(`${[headerRow, sample1, sample2].join('\r\n')}\r\n`);
  },

  parse(
    rawData: ImportRawInput,
    options?: BrokerPluginParseOptions,
  ): BrokerPluginParseResult {
    const text = decodeImportText(rawData);
    const allRows = parseCsvRows(text);

    if (allRows.length === 0) {
      return {
        rows: [],
        errors: ['CSV 檔案內容為空，請確認檔案是否包含國泰證券成交明細資料'],
      };
    }

    const scanLimit = Math.min(allRows.length, 10);
    let headerRowIndex = -1;
    let headerCells: string[] = [];

    for (let i = 0; i < scanLimit; i += 1) {
      const candidate = allRows[i].map((c) => c.trim());
      const cellSet = new Set(candidate);
      if (REQUIRED_CATHAY_HEADERS.every((req) => cellSet.has(req))) {
        headerRowIndex = i;
        headerCells = candidate;
        break;
      }
    }

    if (headerRowIndex === -1) {
      return {
        rows: [],
        errors: [
          `無法於前 10 列找到國泰證券台股歷史成交明細必要表頭欄位（缺少：${REQUIRED_CATHAY_HEADERS.join('、')}）`,
        ],
      };
    }

    const warnings: string[] = [];
    for (let i = 0; i < headerRowIndex; i += 1) {
      const joinedPrompt = allRows[i].join(',');
      const match = CATHAY_TRUNCATION_PATTERN.exec(joinedPrompt);
      if (match) {
        const total = Number(match[1]);
        const shownEnd = Number(match[2]);
        if (Number.isFinite(total) && Number.isFinite(shownEnd) && total > shownEnd) {
          warnings.push(
            `偵測到國泰證券單次匯出疑似已達 ${shownEnd} 筆顯示上限（僅匯出前 ${shownEnd} 筆，篩選總計 ${total} 筆），請縮小券商查詢區間分批匯出後再分別匯入。`,
          );
        }
      }
    }

    const headerIndexMap = new Map<string, number>();
    headerCells.forEach((name, index) => {
      if (name && !headerIndexMap.has(name)) {
        headerIndexMap.set(name, index);
      }
    });

    const getCell = (row: string[], headerName: string): string => {
      const idx = headerIndexMap.get(headerName);
      if (idx === undefined) return '';
      return (row[idx] ?? '').trim();
    };

    const lookupMap = normalizeSymbolLookupMap(options?.symbolByNameMap);
    const unresolvedMap = new Map<string, UnresolvedSymbolItem>();

    const dataRows = allRows.slice(headerRowIndex + 1);
    if (dataRows.length === 0) {
      return {
        rows: [],
        errors: ['CSV 檔案僅包含表頭列，缺少任何交易明細資料'],
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const parsedRows: ParsedImportRow[] = [];

    for (let idx = 0; idx < dataRows.length; idx += 1) {
      const rawRow = dataRows[idx];
      const lineNumber = headerRowIndex + 2 + idx;
      const rowErrors: string[] = [];

      const rawAssetName = getCell(rawRow, '股名');
      const rawDate = getCell(rawRow, '日期');
      const rawQuantity = getCell(rawRow, '成交股數');
      const rawNetAmount = getCell(rawRow, '淨收付金額');
      const rawTradeSide = getCell(rawRow, '買賣別');
      const rawUnitPrice = getCell(rawRow, '成交價');
      const rawCost = getCell(rawRow, '成本');
      const rawFee = getCell(rawRow, '手續費');
      const rawTax = getCell(rawRow, '交易稅');
      const rawOrderNo = getCell(rawRow, '委託書號');
      const rawCurrency = getCell(rawRow, '幣別');

      const isoDate = normalizeRocOrIsoDate(rawDate);
      if (!isoDate) {
        rowErrors.push(`第 ${lineNumber} 列：交易日期格式無效（${rawDate || '空白'}）`);
      }

      const sideMapping = mapCathayTradeSide(rawTradeSide);
      if (!sideMapping) {
        rowErrors.push(
          `第 ${lineNumber} 列：不支援的買賣別「${rawTradeSide || '空白'}」（僅支援現股／零股／定期定額買賣）`,
        );
      }

      const quantity = parseImportNumber(rawQuantity);
      if (quantity === undefined || Number.isNaN(quantity) || quantity <= 0) {
        rowErrors.push(`第 ${lineNumber} 列：成交股數必須為大於 0 的數字`);
      }

      const netAmount = parseImportNumber(rawNetAmount);
      if (netAmount === undefined || Number.isNaN(netAmount)) {
        rowErrors.push(`第 ${lineNumber} 列：淨收付金額格式無效`);
      }

      const rawPrice = parseImportNumber(rawUnitPrice);
      if (rawPrice === undefined || Number.isNaN(rawPrice) || rawPrice < 0) {
        rowErrors.push(`第 ${lineNumber} 列：成交價格式無效`);
      }

      const cost = parseImportNumber(rawCost);
      if (cost === undefined || Number.isNaN(cost) || cost <= 0) {
        rowErrors.push(`第 ${lineNumber} 列：成本金額必須為大於 0 的數字`);
      }

      const parsedFee = parseImportNumber(rawFee);
      const fee = parsedFee === undefined ? 0 : parsedFee;
      if (Number.isNaN(fee) || fee < 0) {
        rowErrors.push(`第 ${lineNumber} 列：手續費格式無效或不可小於 0`);
      }

      const parsedTax = parseImportNumber(rawTax);
      const tax = parsedTax === undefined ? 0 : parsedTax;
      if (Number.isNaN(tax) || tax < 0) {
        rowErrors.push(`第 ${lineNumber} 列：交易稅格式無效或不可小於 0`);
      }

      // D. 淨收付金額公式驗算（僅在欄位合法且支援該買賣別時驗算）
      if (
        sideMapping &&
        netAmount !== undefined &&
        !Number.isNaN(netAmount) &&
        cost !== undefined &&
        !Number.isNaN(cost) &&
        !Number.isNaN(fee) &&
        !Number.isNaN(tax)
      ) {
        const expectedNet =
          sideMapping.type === 'buy' ? -(cost + fee + tax) : cost - fee - tax;
        if (Math.abs(netAmount - expectedNet) > 1) {
          rowErrors.push(
            `第 ${lineNumber} 列：淨收付金額（${netAmount}）與成本／手續費／交易稅驗算值（${expectedNet}）誤差超過 1 元`,
          );
        }
      }

      let resolved: SymbolResolutionEntry | undefined;
      if (!rawAssetName) {
        rowErrors.push(`第 ${lineNumber} 列：缺少股名欄位內容`);
      } else {
        const normalizedName = normalizeAssetNameForLookup(rawAssetName);
        resolved = lookupMap.get(normalizedName);
        if (!resolved || !resolved.symbol) {
          rowErrors.push(
            `第 ${lineNumber} 列：找不到股名「${rawAssetName}」對應的股票代號，請先手動補填代號`,
          );
          const existingUnresolved = unresolvedMap.get(normalizedName);
          if (existingUnresolved) {
            existingUnresolved.rowCount += 1;
          } else {
            unresolvedMap.set(normalizedName, {
              rawName: rawAssetName,
              normalizedName,
              rowCount: 1,
            });
          }
        }
      }

      let event: ParsedCandidateEvent | undefined;
      if (
        rowErrors.length === 0 &&
        isoDate &&
        sideMapping &&
        resolved &&
        quantity !== undefined &&
        cost !== undefined &&
        rawPrice !== undefined
      ) {
        const effectiveUnitPrice = Number((cost / quantity).toFixed(8));
        const note =
          Math.abs(effectiveUnitPrice - rawPrice) > 1e-6
            ? `原成交價 ${rawPrice}`
            : undefined;
        const currency = normalizeCathayCurrency(rawCurrency);
        const externalRefHash = rawOrderNo
          ? computeExternalRefHash(isoDate, resolved.symbol, rawOrderNo)
          : undefined;

        event = {
          date: isoDate,
          type: sideMapping.type,
          ...(sideMapping.tradeKind ? { tradeKind: sideMapping.tradeKind } : {}),
          currency,
          symbol: resolved.symbol,
          assetName: resolved.assetName || rawAssetName,
          ...(resolved.assetType ? { assetType: resolved.assetType } : {}),
          quantity,
          unitPrice: effectiveUnitPrice,
          fee,
          feeCurrency: currency,
          tax,
          ...(note ? { note } : {}),
          ...(externalRefHash ? { externalRefHash } : {}),
        };
      }

      parsedRows.push({
        rowIndex: idx,
        lineNumber,
        rawRow,
        event,
        errors: rowErrors,
      });
    }

    const unresolvedSymbols = Array.from(unresolvedMap.values());
    return {
      rows: parsedRows,
      errors: [],
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(unresolvedSymbols.length > 0 ? { unresolvedSymbols } : {}),
    };
  },
};
