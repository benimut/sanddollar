/**
 * @file importPipeline.spec.ts
 * @description 投資模組券商匯入管線（utils、registry、sandDollarCsvPlugin、pipeline）與匯入精靈元件行為驗證測試
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick, type ComponentPublicInstance } from 'vue';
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
import {
  decodeImportText,
  parseCsvRows,
  normalizeRocOrIsoDate,
} from '@/investment/importers/utils';
import { getBrokerImportPlugins } from '@/investment/importers/registry';
import { sandDollarCsvPlugin } from '@/investment/importers/plugins/sandDollarCsvPlugin';
import {
  previewBrokerImport,
  commitBrokerImport,
} from '@/investment/importers/pipeline';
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
    /** 輔助：依按鈕文字或 selector 尋找可見按鈕 */
    function findButton(container: HTMLElement, textKeyword: string, fallbackSelector?: string): HTMLButtonElement | null {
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
    ): Promise<HTMLInputElement> {
      // 步驟 1：選取內建格式 sand_dollar_csv
      const formatSelect = (container.querySelector('[data-testid="import-format-select"]') ||
        container.querySelector('#import-format-select') ||
        container.querySelector('select')) as HTMLSelectElement | null;
      expect(formatSelect, '步驟 1 必須提供內建格式選取控制項').not.toBeNull();
      formatSelect!.value = 'sand_dollar_csv';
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

    it('上傳含 dailySyncType=expense（分類與支付方式留空）之標準 CSV 時，步驟三顯示「同步日常消費設定」批次選填區塊，選填後可雙寫投資與日常支出', async () => {
      await db.categories.bulkAdd([
        { name: '餐飲', type: 'expense', isDefault: true, isPreferred: false },
        { name: '交通', type: 'expense', isDefault: true, isPreferred: false },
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

      const csvText = [
        'date,type,currency,amount,dailySyncType,dailyCategory,dailyPaymentMethod,dailyMerchant,note',
        '2026-03-10,withdraw,TWD,1500,expense,,,,測試消費同步',
      ].join('\n');
      dispatchFileUpload(
        fileInput,
        new File([csvText], 'withdraw-expense-sync.csv', { type: 'text/csv' }),
      );
      await flushAsync(120);

      // 步驟三應顯示「同步日常消費設定」批次選填區塊
      expect(container.textContent).toContain('同步日常消費設定');

      const commitBtn =
        findButton(container, '確認匯入', '[data-testid="btn-commit-import"]') ??
        findButton(container, '開始匯入') ??
        findButton(container, '寫入');
      expect(commitBtn).not.toBeNull();
      // 未選填分類與支付方式時應為 disabled
      expect(commitBtn!.disabled, '未選填同步日常消費之分類與支付方式前，確認匯入必須為 disabled').toBe(true);

      // 在「同步日常消費設定」區塊中尋找分類與支付方式選單
      const selects = Array.from(container.querySelectorAll<HTMLSelectElement>('select'));
      const catSelect =
        container.querySelector<HTMLSelectElement>('[data-testid="batch-daily-category"]') ??
        selects.find((sel) =>
          Array.from(sel.options).some((opt) => opt.value === '餐飲' || opt.textContent?.includes('餐飲')),
        );
      const paySelect =
        container.querySelector<HTMLSelectElement>('[data-testid="batch-daily-payment-method"]') ??
        selects.find((sel) =>
          Array.from(sel.options).some((opt) => opt.value === '測試電支' || opt.textContent?.includes('測試電支')),
        );

      expect(catSelect, '步驟三應提供本機日常支出分類選單').toBeDefined();
      expect(paySelect, '步驟三應提供本機支付方式選單').toBeDefined();

      catSelect!.value = '餐飲';
      catSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(60);

      paySelect!.value = '測試電支';
      paySelect!.dispatchEvent(new Event('change', { bubbles: true }));
      await flushAsync(120);

      const merchantInput = container.querySelector<HTMLInputElement>(
        '[data-testid="batch-daily-merchant"], input[name="dailyMerchant"]',
      );
      if (merchantInput) {
        merchantInput.value = '測試消費';
        merchantInput.dispatchEvent(new Event('input', { bubbles: true }));
        merchantInput.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync(80);
      }

      // 選填完整後應自動重算並轉為 enabled
      expect(commitBtn!.disabled, '補齊日常消費分類與支付方式後，確認匯入應轉為 enabled').toBe(false);

      commitBtn!.click();
      await flushAsync(140);

      const invEvents = await getInvestmentEvents(investmentDb);
      const expenses = await getExpenses();

      expect(invEvents).toHaveLength(1);
      expect(expenses).toHaveLength(1);
      expect(invEvents[0].type).toBe('withdraw');
      expect(invEvents[0].syncedDailyType).toBe('expense');
      expect(invEvents[0].syncedDailyRecordId).toBe(expenses[0].id);

      expect(expenses[0].totalAmount).toBe(1500);
      expect(expenses[0].items[0].category).toBe('餐飲');
      expect(expenses[0].paymentMethod).toBe('測試電支');
    });
  });
});
