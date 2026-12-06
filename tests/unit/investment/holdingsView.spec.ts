/**
 * @file holdingsView.spec.ts
 * @description Sand Dollar 投資模組 PR 2 行為驗證測試套件
 *
 * 涵蓋測試範疇：
 * 1. 損益樣式與格式化工具 (`src/investment/utils/pnlStyle.ts`)
 * 2. 投資偏好設定 Composable (`src/investment/composables/useInvestmentPreferences.ts`)
 * 3. 投資帳戶新增／編輯彈窗 (`src/components/investment/InvestmentAccountModal.vue`)
 * 4. 手動改價／改匯率彈窗 (`src/components/investment/ManualPriceModal.vue`)
 * 5. 投資持倉主視圖 (`src/components/investment/InvestmentHoldingsView.vue`)
 * 6. 根元件日常／投資雙模式切換與路由意圖 (`src/App.vue`)
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick, defineComponent, reactive } from 'vue';
import App from '@/App.vue';
import { db } from '@/db';
import {
  investmentDb,
  addInvestmentAccount,
  getInvestmentAccounts,
  addInvestmentEvent,
  upsertPriceSnapshot,
  upsertFxSnapshot,
  getLatestPriceSnapshots,
  getLatestFxSnapshots,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import type { InvestmentAccount, InvestmentEvent } from '@/types/investment';
import {
  type PnlColorScheme,
  getPnlTextClass,
  getPnlBadgeClass,
  formatSignedCurrency,
  formatPercent,
  formatQuantityWithLots,
} from '@/investment/utils/pnlStyle';
import {
  INVESTMENT_PNL_SCHEME_STORAGE_KEY,
  useInvestmentPreferences,
} from '@/investment/composables/useInvestmentPreferences';
import InvestmentAccountModal from '@/components/investment/InvestmentAccountModal.vue';
import ManualPriceModal from '@/components/investment/ManualPriceModal.vue';
import InvestmentHoldingsView from '@/components/investment/InvestmentHoldingsView.vue';
import * as marketApi from '@/investment/utils/marketApi';

// ============================================================================
// 測試輔助工具
// ============================================================================

interface MountResult {
  app: any;
  vm: any;
  container: HTMLElement;
  cleanup: () => void;
}

/**
 * 掛載 Vue 元件至 happy-dom 容器中
 */
function mountComponent(Component: any, props: Record<string, any> = {}): MountResult {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(Component, props);
  const vm = app.mount(container);

  return {
    app,
    vm,
    container,
    cleanup: () => {
      app.unmount();
      container.remove();
    },
  };
}

/**
 * 等待 Vue 響應式更新與 IndexedDB 非同步微任務完成
 */
async function flushAsync(ms = 60): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

/**
 * 取得可搜尋的根節點（同時支援一般掛載容器與 Teleport 至 document.body 的彈窗）
 */
function getSearchRoots(container: HTMLElement): HTMLElement[] {
  return container === document.body ? [document.body] : [container, document.body];
}

/**
 * 依按鈕顯示文字或 aria-label 尋找按鈕元素
 */
function findButtonByText(
  container: HTMLElement,
  pattern: RegExp | string,
): HTMLButtonElement | undefined {
  const matcher = typeof pattern === 'string' ? (txt: string) => txt.includes(pattern) : (txt: string) => pattern.test(txt);
  for (const root of getSearchRoots(container)) {
    const buttons = Array.from(root.querySelectorAll('button')) as HTMLButtonElement[];
    const matched = buttons.find((btn) => {
      const text = (btn.textContent || '').trim();
      const aria = btn.getAttribute('aria-label') || '';
      const title = btn.getAttribute('title') || '';
      return matcher(text) || matcher(aria) || matcher(title);
    });
    if (matched) return matched;
  }
  return undefined;
}

/**
 * 依對應標籤文字、placeholder 或 aria-label 尋找輸入控制項
 */
function findControlByLabel(
  container: HTMLElement,
  pattern: RegExp,
  selector = 'input, select, textarea',
): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | undefined {
  for (const root of getSearchRoots(container)) {
    const labels = Array.from(root.querySelectorAll('label')) as HTMLLabelElement[];
    for (const label of labels) {
      if (!pattern.test(label.textContent || '')) continue;
      if (label.htmlFor) {
        const byFor = root.querySelector(`#${CSS.escape(label.htmlFor)}`);
        if (byFor) return byFor as HTMLInputElement;
      }
      const nested = label.querySelector(selector);
      if (nested) return nested as HTMLInputElement;
      const sibling = label.parentElement?.querySelector(selector);
      if (sibling) return sibling as HTMLInputElement;
    }

    const controls = Array.from(root.querySelectorAll(selector)) as Array<
      HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    >;
    const byAttr = controls.find((el) => {
      const placeholder = el.getAttribute('placeholder') || '';
      const aria = el.getAttribute('aria-label') || '';
      const name = el.getAttribute('name') || '';
      return pattern.test(placeholder) || pattern.test(aria) || pattern.test(name);
    });
    if (byAttr) return byAttr;
  }
  return undefined;
}

/**
 * 設定表單控制項數值並觸發 input / change 事件讓 Vue v-model 同步
 */
async function setControlValue(
  el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await nextTick();
}

/**
 * 取得容器或 body 中所有文字內容（供驗證畫面狀態與錯誤訊息）
 */
function getVisibleText(container: HTMLElement): string {
  return container.textContent || document.body.textContent || '';
}

// ============================================================================
// 主測試套件
// ============================================================================

describe('Sand Dollar 投資模組 PR 2 行為驗證測試 (holdingsView.spec.ts)', () => {
  let activeCleanups: Array<() => void> = [];

  beforeEach(async () => {
    localStorage.clear();

    // 清理日常資料庫（供 App.vue 掛載時安全初始化）
    if (db) {
      if (db.expenses) await db.expenses.clear();
      if (db.incomes) await db.incomes.clear();
      if (db.rewards) await db.rewards.clear();
      if (db.categories) await db.categories.clear();
      if (db.paymentMethods) await db.paymentMethods.clear();
      if (db.incomeSources) await db.incomeSources.clear();
      if (db.rewardSources) await db.rewardSources.clear();
    }

    // 清理投資獨立資料庫
    await clearAllInvestmentData(investmentDb);

    // 確保每個測試開始時網址查詢參數乾淨
    try {
      window.history.replaceState(null, '', '/');
    } catch {
      // 安全忽略
    }
  });

  afterEach(async () => {
    activeCleanups.forEach((cleanup) => cleanup());
    activeCleanups = [];
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    await clearAllInvestmentData(investmentDb);
    localStorage.clear();
    try {
      window.history.replaceState(null, '', '/');
    } catch {
      // 安全忽略
    }
  });

  // ==========================================================================
  // 1. pnlStyle.ts 損益樣式與格式化工具
  // ==========================================================================
  describe('1. 損益樣式與格式化工具 (src/investment/utils/pnlStyle.ts)', () => {
    it('getPnlTextClass 應依 green_up（預設）與 red_up 配色正確回傳正、負與零損益文字樣式', () => {
      const greenUp: PnlColorScheme = 'green_up';
      const redUp: PnlColorScheme = 'red_up';

      // 預設為 green_up：漲綠跌紅
      expect(getPnlTextClass(1500)).toBe('text-emerald-600');
      expect(getPnlTextClass(1500, greenUp)).toBe('text-emerald-600');
      expect(getPnlTextClass(-320, greenUp)).toBe('text-rose-600');
      expect(getPnlTextClass(0, greenUp)).toBe('text-slate-500');
      expect(getPnlTextClass(-0, greenUp)).toBe('text-slate-500');

      // red_up：紅漲綠跌
      expect(getPnlTextClass(1500, redUp)).toBe('text-rose-600');
      expect(getPnlTextClass(-320, redUp)).toBe('text-emerald-600');
      expect(getPnlTextClass(0, redUp)).toBe('text-slate-500');

      // 非有限數值應安全退回中性樣式
      expect(getPnlTextClass(Number.NaN, greenUp)).toBe('text-slate-500');
      expect(getPnlTextClass(Number.POSITIVE_INFINITY, redUp)).toBe('text-slate-500');
    });

    it('getPnlBadgeClass 應依配色方案回傳對應正、負、零徽章樣式且區分漲跌方向', () => {
      const posGreen = getPnlBadgeClass(500, 'green_up');
      const negGreen = getPnlBadgeClass(-500, 'green_up');
      const zeroGreen = getPnlBadgeClass(0, 'green_up');

      expect(posGreen).toContain('emerald');
      expect(negGreen).toContain('rose');
      expect(zeroGreen).toContain('slate');
      expect(posGreen).not.toBe(negGreen);

      const posRed = getPnlBadgeClass(500, 'red_up');
      const negRed = getPnlBadgeClass(-500, 'red_up');
      const zeroRed = getPnlBadgeClass(0, 'red_up');

      expect(posRed).toContain('rose');
      expect(negRed).toContain('emerald');
      expect(zeroRed).toContain('slate');
      expect(posRed).not.toBe(posGreen);
    });

    it('formatSignedCurrency 應正確格式化正數（+）、負數（-）、零值與多幣別（TWD / USD / JPY）', () => {
      const posTwd = formatSignedCurrency(12345, 'TWD');
      expect(posTwd.startsWith('+')).toBe(true);
      expect(posTwd).toContain('12,345');

      const negTwd = formatSignedCurrency(-5000, 'TWD');
      expect(negTwd.startsWith('-')).toBe(true);
      expect(negTwd).not.toContain('+-');
      expect(negTwd).toContain('5,000');

      const zeroTwd = formatSignedCurrency(0, 'TWD');
      expect(zeroTwd).not.toContain('+');
      expect(zeroTwd).not.toContain('-');
      expect(zeroTwd).toContain('0');

      const negZero = formatSignedCurrency(-0, 'TWD');
      expect(negZero).not.toContain('-');

      const posUsd = formatSignedCurrency(1234.56, 'USD');
      expect(posUsd.startsWith('+')).toBe(true);
      expect(posUsd).toContain('1,234.56');

      const negUsd = formatSignedCurrency(-88.5, 'USD');
      expect(negUsd.startsWith('-')).toBe(true);
      expect(negUsd).toContain('88.5');

      const jpy = formatSignedCurrency(15000, 'JPY');
      expect(jpy.startsWith('+')).toBe(true);
      expect(jpy).toContain('15,000');

      // 無效數值不得顯示 NaN
      const invalid = formatSignedCurrency(Number.NaN, 'TWD');
      expect(invalid).not.toContain('NaN');
    });

    it('formatPercent 應正確將小數轉換為帶符號百分比，無效輸入回傳 "—"', () => {
      expect(formatPercent(0.1234)).toBe('+12.34%');
      expect(formatPercent(-0.05)).toBe('-5.00%');
      expect(formatPercent(0)).toBe('0.00%');
      expect(formatPercent(-0.000001)).toBe('0.00%');

      expect(formatPercent(undefined)).toBe('—');
      expect(formatPercent(null)).toBe('—');
      expect(formatPercent(Number.NaN)).toBe('—');
      expect(formatPercent(Number.POSITIVE_INFINITY)).toBe('—');
    });

    it('formatQuantityWithLots 對台股（tw_stock / tw_etf）應顯示股數與張數換算，其他資產保留小數且不含張數', () => {
      const twWhole = formatQuantityWithLots(1000, 'tw_stock');
      expect(twWhole).toContain('1,000');
      expect(twWhole).toContain('股');
      expect(twWhole).toMatch(/1(?:\.0+)?\s*張/);

      const twEtfMixed = formatQuantityWithLots(2500, 'tw_etf');
      expect(twEtfMixed).toContain('2,500');
      expect(twEtfMixed).toContain('股');
      expect(twEtfMixed).toContain('張');

      const twOddLot = formatQuantityWithLots(350, 'tw_stock');
      expect(twOddLot).toContain('350');
      expect(twOddLot).toContain('股');

      const usFractional = formatQuantityWithLots(12.3456, 'us_stock');
      expect(usFractional).toContain('12.3456');
      expect(usFractional).not.toContain('張');

      const defaultAsset = formatQuantityWithLots(0.005, 'crypto');
      expect(defaultAsset).toContain('0.005');
      expect(defaultAsset).not.toContain('張');
    });
  });

  // ==========================================================================
  // 2. useInvestmentPreferences.ts 漲跌配色偏好設定
  // ==========================================================================
  describe('2. 投資偏好設定 Composable (useInvestmentPreferences.ts)', () => {
    it('儲存鍵名應為 sanddollar_inv_pnl_scheme，無設定時預設為 green_up', () => {
      expect(INVESTMENT_PNL_SCHEME_STORAGE_KEY).toBe('sanddollar_inv_pnl_scheme');

      const { pnlScheme } = useInvestmentPreferences();
      expect(pnlScheme.value).toBe('green_up');
    });

    it('初始化時應讀取 localStorage 既有設定，並忽略無效值回退至預設 green_up', () => {
      localStorage.setItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY, 'red_up');
      const prefsRed = useInvestmentPreferences();
      expect(prefsRed.pnlScheme.value).toBe('red_up');

      localStorage.setItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY, 'unknown_scheme');
      const prefsInvalid = useInvestmentPreferences();
      expect(prefsInvalid.pnlScheme.value).toBe('green_up');
    });

    it('setPnlScheme 與 togglePnlScheme 應更新響應式狀態並持久化寫入 localStorage', () => {
      const { pnlScheme, setPnlScheme, togglePnlScheme } = useInvestmentPreferences();

      setPnlScheme('red_up');
      expect(pnlScheme.value).toBe('red_up');
      expect(localStorage.getItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY)).toBe('red_up');

      togglePnlScheme();
      expect(pnlScheme.value).toBe('green_up');
      expect(localStorage.getItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY)).toBe('green_up');

      togglePnlScheme();
      expect(pnlScheme.value).toBe('red_up');
      expect(localStorage.getItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY)).toBe('red_up');
    });
  });

  // ==========================================================================
  // 3. InvestmentAccountModal.vue 新增／編輯帳戶彈窗與全時間序防呆
  // ==========================================================================
  describe('3. 投資帳戶彈窗 (InvestmentAccountModal.vue)', () => {
    it('isOpen 為 false 時不顯示表單；開啟後點擊取消應觸發 cancel 事件且不寫入資料庫', async () => {
      const onCancel = vi.fn();
      const onSaved = vi.fn();

      const Host = defineComponent({
        setup() {
          const state = reactive({
            isOpen: false,
            existingAccounts: [] as InvestmentAccount[],
            existingEvents: [] as InvestmentEvent[],
          });
          return { state, onCancel, onSaved };
        },
        components: { InvestmentAccountModal },
        template: `
          <InvestmentAccountModal
            :is-open="state.isOpen"
            :existing-accounts="state.existingAccounts"
            :existing-events="state.existingEvents"
            @cancel="onCancel"
            @saved="onSaved"
          />
        `,
      });

      const { vm, container, cleanup } = mountComponent(Host);
      activeCleanups.push(cleanup);
      await flushAsync();

      expect(findControlByLabel(container, /帳戶名稱/)).toBeUndefined();

      vm.state.isOpen = true;
      await flushAsync();

      expect(findControlByLabel(container, /帳戶名稱|名稱/)).toBeDefined();
      const cancelBtn = findButtonByText(container, /取消|關閉/);
      expect(cancelBtn).toBeDefined();

      cancelBtn!.click();
      await flushAsync();

      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onSaved).not.toHaveBeenCalled();
      expect(await getInvestmentAccounts(investmentDb)).toHaveLength(0);
    });

    it('新增帳戶時若欄位無效應阻擋送出，填入有效資料送出後應持久化至 IndexedDB 並 emit saved(accountId)', async () => {
      const onSaved = vi.fn();
      const onCancel = vi.fn();

      const { container, cleanup } = mountComponent(InvestmentAccountModal, {
        isOpen: true,
        editingAccount: null,
        existingAccounts: [],
        existingEvents: [],
        onSaved,
        onCancel,
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      // 先測試空名稱送出應被阻擋
      const submitBtn = findButtonByText(container, /儲存|建立|新增|確定/);
      expect(submitBtn).toBeDefined();
      submitBtn!.click();
      await flushAsync();

      expect(onSaved).not.toHaveBeenCalled();
      expect(await getInvestmentAccounts(investmentDb)).toHaveLength(0);

      // 填入有效資料
      const nameInput = findControlByLabel(container, /帳戶名稱|名稱/) as HTMLInputElement;
      const capitalInput = findControlByLabel(container, /起始資金|初始資金|起始本金|資金/) as HTMLInputElement;
      const dateInput = findControlByLabel(container, /起始日期|基準日期|日期/) as HTMLInputElement;

      expect(nameInput).toBeDefined();
      expect(capitalInput).toBeDefined();
      expect(dateInput).toBeDefined();

      await setControlValue(nameInput, '永豐複委託');
      await setControlValue(capitalInput, '300000');
      await setControlValue(dateInput, '2026-01-01');

      submitBtn!.click();
      await flushAsync();

      expect(onSaved).toHaveBeenCalledTimes(1);
      const savedId = onSaved.mock.calls[0][0];
      expect(typeof savedId).toBe('number');

      const accounts = await getInvestmentAccounts(investmentDb);
      expect(accounts).toHaveLength(1);
      expect(accounts[0].id).toBe(savedId);
      expect(accounts[0].name).toBe('永豐複委託');
      expect(accounts[0].initialCapitalTwd).toBe(300000);
      expect(accounts[0].initialCapitalDate).toBe('2026-01-01');
    });

    it('編輯帳戶時調降起始資金導致現金成為負數，仍應允許儲存並更新 IndexedDB', async () => {
      const now = Date.now();
      const accountId = await addInvestmentAccount(
        {
          name: '台股主力帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );
      const buyEventId = await addInvestmentEvent(
        {
          accountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 800,
          fee: 100,
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );

      const accounts = await getInvestmentAccounts(investmentDb);
      const events: InvestmentEvent[] = [
        {
          id: buyEventId,
          accountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 800,
          fee: 100,
          createdAt: now,
          updatedAt: now,
        },
      ];

      const onSaved = vi.fn();
      const { container, cleanup } = mountComponent(InvestmentAccountModal, {
        isOpen: true,
        editingAccount: accounts[0],
        existingAccounts: accounts,
        existingEvents: events,
        onSaved,
        onCancel: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const capitalInput = findControlByLabel(container, /起始資金|初始資金|起始本金|資金/) as HTMLInputElement;
      const submitBtn = findButtonByText(container, /儲存|更新|確定/)!;

      // 調降起始資金至 50000，雖然 2026-01-10 買進 80100 會產生負現金 -30100，但應允許儲存
      await setControlValue(capitalInput, '50000');
      submitBtn.click();
      await flushAsync();

      expect(onSaved).toHaveBeenCalledWith(accountId);
      expect((await getInvestmentAccounts(investmentDb))[0].initialCapitalTwd).toBe(50000);
    });

    it('編輯帳戶時若起始日期晚於既有事件日期，仍應透過 validateLedgerMutation 阻擋儲存並顯示錯誤', async () => {
      const now = Date.now();
      const accountId = await addInvestmentAccount(
        {
          name: '台股主力帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );
      const buyEventId = await addInvestmentEvent(
        {
          accountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 800,
          fee: 100,
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );

      const accounts = await getInvestmentAccounts(investmentDb);
      const events: InvestmentEvent[] = [
        {
          id: buyEventId,
          accountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 800,
          fee: 100,
          createdAt: now,
          updatedAt: now,
        },
      ];

      const onSaved = vi.fn();
      const { container, cleanup } = mountComponent(InvestmentAccountModal, {
        isOpen: true,
        editingAccount: accounts[0],
        existingAccounts: accounts,
        existingEvents: events,
        onSaved,
        onCancel: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const capitalInput = findControlByLabel(container, /起始資金|初始資金|起始本金|資金/) as HTMLInputElement;
      const dateInput = findControlByLabel(container, /起始日期|基準日期|日期/) as HTMLInputElement;
      const submitBtn = findButtonByText(container, /儲存|更新|確定/)!;

      // 資金充足，但將起始日期延後至 2026-01-15（晚於 2026-01-10 交易）仍須阻擋
      await setControlValue(capitalInput, '120000');
      await setControlValue(dateInput, '2026-01-15');
      submitBtn.click();
      await flushAsync();

      expect(onSaved).not.toHaveBeenCalled();
      expect(getVisibleText(container)).toMatch(/早於|起始日期|2026-01-10/);
      expect((await getInvestmentAccounts(investmentDb))[0].initialCapitalDate).toBe('2026-01-01');

      // 調整回合法起始日期 2026-01-01 後應放行
      await setControlValue(dateInput, '2026-01-01');
      submitBtn.click();
      await flushAsync();

      expect(onSaved).toHaveBeenCalledWith(accountId);
      const updated = await getInvestmentAccounts(investmentDb);
      expect(updated[0].initialCapitalTwd).toBe(120000);
    });
  });

  // ==========================================================================
  // 4. ManualPriceModal.vue 手動改價／改匯率彈窗
  // ==========================================================================
  describe('4. 手動改價／改匯率彈窗 (ManualPriceModal.vue)', () => {
    it('price 模式下應預填現價、阻擋無效價格，並將有效價格寫入 priceSnapshots（source 為「手動輸入」）', async () => {
      const onSaved = vi.fn();
      const onCancel = vi.fn();

      const { container, cleanup } = mountComponent(ManualPriceModal, {
        isOpen: true,
        target: {
          mode: 'price',
          symbol: '2330',
          assetName: '台積電',
          currency: 'TWD',
          currentPrice: 950,
        },
        onSaved,
        onCancel,
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const visibleText = getVisibleText(container);
      expect(visibleText).toContain('2330');
      expect(visibleText).toContain('手動修改市價');
      expect(visibleText).not.toContain('手動更新標的價格');

      const labelsText = Array.from(container.querySelectorAll('label'))
        .map((el) => el.textContent || '')
        .join(' ');
      expect(labelsText).toContain('市價（');
      expect(labelsText).not.toContain('最新市價／單價');

      const priceInput = findControlByLabel(container, /市價（|單價|價格|市價|收盤價/) as HTMLInputElement;
      expect(priceInput).toBeDefined();
      expect(Number(priceInput.value)).toBe(950);

      const submitBtn = findButtonByText(container, /儲存|更新|確定/)!;
      expect(submitBtn).toBeDefined();

      // 無效價格（<= 0）應阻擋送出
      await setControlValue(priceInput, '0');
      submitBtn.click();
      await flushAsync();
      expect(onSaved).not.toHaveBeenCalled();
      expect(await getLatestPriceSnapshots(investmentDb)).toHaveLength(0);

      // 有效新價格 1080 應成功寫入 priceSnapshots
      await setControlValue(priceInput, '1080');
      submitBtn.click();
      await flushAsync();

      expect(onSaved).toHaveBeenCalledTimes(1);
      const snapshots = await getLatestPriceSnapshots(investmentDb);
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0].symbol).toBe('2330');
      expect(snapshots[0].price).toBe(1080);
      expect(snapshots[0].currency).toBe('TWD');
      expect(snapshots[0].source).toBe('手動輸入');
    });

    it('fx 模式下應支援修改匯率並寫入 fxSnapshots（source 為「手動輸入」）', async () => {
      const onSaved = vi.fn();
      const onCancel = vi.fn();

      const { container, cleanup } = mountComponent(ManualPriceModal, {
        isOpen: true,
        target: {
          mode: 'fx',
          baseCurrency: 'USD',
          quoteCurrency: 'TWD',
          currentRate: 31.8,
        },
        onSaved,
        onCancel,
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      expect(getVisibleText(container)).toContain('USD');
      expect(getVisibleText(container)).toContain('TWD');

      const rateInput = findControlByLabel(container, /匯率/) as HTMLInputElement;
      expect(rateInput).toBeDefined();
      expect(Number(rateInput.value)).toBeCloseTo(31.8, 4);

      await setControlValue(rateInput, '32.65');
      const submitBtn = findButtonByText(container, /儲存|更新|確定/)!;
      submitBtn.click();
      await flushAsync();

      expect(onSaved).toHaveBeenCalledTimes(1);
      const fxSnapshots = await getLatestFxSnapshots(investmentDb);
      expect(fxSnapshots).toHaveLength(1);
      expect(fxSnapshots[0].baseCurrency).toBe('USD');
      expect(fxSnapshots[0].quoteCurrency).toBe('TWD');
      expect(fxSnapshots[0].rate).toBeCloseTo(32.65, 4);
      expect(fxSnapshots[0].source).toBe('手動輸入');
    });

    it('點擊取消按鈕應觸發 cancel 且不寫入任何快照', async () => {
      const onSaved = vi.fn();
      const onCancel = vi.fn();

      const { container, cleanup } = mountComponent(ManualPriceModal, {
        isOpen: true,
        target: {
          mode: 'price',
          symbol: 'AAPL',
          assetName: 'Apple',
          currency: 'USD',
          currentPrice: 220,
        },
        onSaved,
        onCancel,
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const cancelBtn = findButtonByText(container, /取消|關閉/)!;
      expect(cancelBtn).toBeDefined();
      cancelBtn.click();
      await flushAsync();

      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onSaved).not.toHaveBeenCalled();
      expect(await getLatestPriceSnapshots(investmentDb)).toHaveLength(0);
    });
  });

  // ==========================================================================
  // 5. InvestmentHoldingsView.vue 持倉視圖核心互動
  // ==========================================================================
  describe('5. 投資持倉主視圖 (InvestmentHoldingsView.vue)', () => {
    /**
     * 建立多帳戶多幣別測試資料：
     * - 帳戶 1「台股主帳戶」：起始 500,000 (2026-01-01)，分兩批買入 2330 台積電（1000 股 @800 與 500 股 @900）
     * - 帳戶 2「美股複委託」：起始 200,000 (2026-01-01)，換匯 TWD 160,000 -> USD 5,000，買入 AAPL 10 股 @200
     * - 市價快照：2330 @1000、AAPL @230；匯率快照：USD/TWD 32.5
     */
    async function seedMultiAccountPortfolio() {
      const now = Date.now();
      const twAccountId = await addInvestmentAccount(
        {
          name: '台股主帳戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );
      const usAccountId = await addInvestmentAccount(
        {
          name: '美股複委託',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );

      // 帳戶 1 兩批次買入台積電（共 1500 股；保留 TWD 現金 = 500000 - 1250000? 須調整金額確保現金為正）
      // 調整：第一批 300 股 @800 = 240,000；第二批 200 股 @900 = 180,000 -> 合計花費 420,000，餘 TWD 80,000
      await addInvestmentEvent(
        {
          accountId: twAccountId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 300,
          unitPrice: 800,
          fee: 0,
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );
      await addInvestmentEvent(
        {
          accountId: twAccountId,
          date: '2026-02-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 200,
          unitPrice: 900,
          fee: 0,
          createdAt: now + 1,
          updatedAt: now + 1,
        },
        investmentDb,
      );

      // 帳戶 2 換匯與買入 AAPL（TWD 餘 40,000，USD 5,000 - 2,000 = 3,000）
      await addInvestmentEvent(
        {
          accountId: usAccountId,
          date: '2026-01-06',
          type: 'fx_exchange',
          currency: 'TWD',
          fromCurrency: 'TWD',
          fromAmount: 160000,
          toCurrency: 'USD',
          toAmount: 5000,
          fee: 0,
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );
      await addInvestmentEvent(
        {
          accountId: usAccountId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'USD',
          symbol: 'AAPL',
          assetName: 'Apple Inc.',
          assetType: 'us_stock',
          quantity: 10,
          unitPrice: 200,
          fee: 0,
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );

      await upsertPriceSnapshot(
        {
          symbol: '2330',
          date: '2026-03-01',
          price: 1000,
          currency: 'TWD',
          source: 'TWSE',
          updatedAt: now,
        },
        investmentDb,
      );
      await upsertPriceSnapshot(
        {
          symbol: 'AAPL',
          date: '2026-03-01',
          price: 230,
          currency: 'USD',
          source: 'Yahoo Finance',
          updatedAt: now,
        },
        investmentDb,
      );
      await upsertFxSnapshot(
        {
          baseCurrency: 'USD',
          quoteCurrency: 'TWD',
          date: '2026-03-01',
          rate: 32.5,
          source: 'Yahoo Finance',
          updatedAt: now,
        },
        investmentDb,
      );

      return { twAccountId, usAccountId };
    }

    it('無帳戶時只顯示「尚未建立帳戶」，不再渲染 2 步驟引導按鈕', async () => {
      const onGoToTrade = vi.fn();
      const onGoToImport = vi.fn();

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade,
        onGoToImport,
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const emptyText = getVisibleText(container);
      expect(emptyText).toContain('尚未建立帳戶');
      expect(findButtonByText(container, /新增投資帳戶|建立.*帳戶/)).toBeUndefined();
      expect(findButtonByText(container, /匯入交易明細|匯入明細/)).toBeUndefined();
    });

    it('有帳戶但無持有標的時只顯示「目前尚無持有標的」，不再渲染引導文字與按鈕', async () => {
      const now = Date.now();
      await addInvestmentAccount(
        {
          name: '空倉帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const emptyText = getVisibleText(container);
      expect(emptyText).toContain('目前尚無持有標的');
      expect(emptyText).not.toContain('可前往『✍️ 紀錄』');
      expect(findButtonByText(container, /記一筆買入/)).toBeUndefined();
      expect(findButtonByText(container, /匯入明細/)).toBeUndefined();
    });

    it('應顯示總資產核心卡，並支援帳戶篩選下拉在「全部帳戶」與「單一帳戶」間切換', async () => {
      const { twAccountId } = await seedMultiAccountPortfolio();

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      // 全部帳戶模式：
      // 台股帳戶：持倉 500 股 * 1000 = 500,000 + 現金 80,000 = 580,000
      // 美股帳戶：持倉 10 股 * 230 * 32.5 = 74,750 + 現金 (40,000 + 3,000 * 32.5 = 137,500) = 212,250
      // 合計總資產 = 792,250；雙標的皆應出現
      const allText = getVisibleText(container);
      expect(allText).toContain('2330');
      expect(allText).toContain('AAPL');
      expect(allText).toContain('792,250');

      // 找出帳戶篩選下拉並切換至「台股主帳戶」
      const accountSelect = Array.from(container.querySelectorAll('select')).find((sel) =>
        Array.from(sel.options).some((opt) => opt.textContent?.includes('台股主帳戶')),
      ) as HTMLSelectElement | undefined;
      expect(accountSelect).toBeDefined();

      await setControlValue(accountSelect!, String(twAccountId));
      await flushAsync();

      const twOnlyText = getVisibleText(container);
      expect(twOnlyText).toContain('2330');
      expect(twOnlyText).not.toContain('AAPL');
      expect(twOnlyText).toContain('580,000');
    });

    it('應可展開多幣別現金池檢視 TWD 與 USD 餘額及外幣均匯', async () => {
      await seedMultiAccountPortfolio();

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      // 若多幣別現金池預設折疊，點擊展開按鈕
      const cashPoolToggle = findButtonByText(container, /現金池|多幣別|現金明細/);
      if (cashPoolToggle) {
        cashPoolToggle.click();
        await flushAsync();
      }

      const textAfterExpand = getVisibleText(container);
      expect(textAfterExpand).toContain('TWD');
      expect(textAfterExpand).toContain('USD');
      // 總 TWD 現金 = 80,000 + 40,000 = 120,000；USD 現金 = 3,000
      expect(textAfterExpand).toContain('120,000');
      expect(textAfterExpand).toContain('3,000');
    });

    it('當外幣現金池為負值（如 USD -500）時，多幣別現金池仍須顯示該負外幣現金池並正確扣減總現金', async () => {
      const now = Date.now();
      const usAccountId = await addInvestmentAccount(
        {
          name: '外幣負餘額測試帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );

      // 換匯 30,000 TWD -> 1,000 USD（剩餘 TWD 70,000）
      await addInvestmentEvent(
        {
          accountId: usAccountId,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 30000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 0,
          createdAt: now,
          updatedAt: now,
        },
        investmentDb,
      );

      // 買入 1,500 USD 美股 -> USD 成為 -500
      await addInvestmentEvent(
        {
          accountId: usAccountId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'USD',
          symbol: 'AAPL',
          assetName: 'Apple Inc.',
          assetType: 'us_stock',
          quantity: 15,
          unitPrice: 100,
          fee: 0,
          createdAt: now + 1,
          updatedAt: now + 1,
        },
        investmentDb,
      );

      await upsertPriceSnapshot(
        {
          symbol: 'AAPL',
          date: '2026-03-01',
          price: 120,
          currency: 'USD',
          source: 'Yahoo Finance',
          updatedAt: now,
        },
        investmentDb,
      );
      await upsertFxSnapshot(
        {
          baseCurrency: 'USD',
          quoteCurrency: 'TWD',
          date: '2026-03-01',
          rate: 32,
          source: 'Yahoo Finance',
          updatedAt: now,
        },
        investmentDb,
      );

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const cashPoolToggle = findButtonByText(container, /現金池|多幣別|現金明細/);
      if (cashPoolToggle) {
        cashPoolToggle.click();
        await flushAsync();
      }

      const textAfterExpand = getVisibleText(container);
      // 必須顯示 2 種幣別（含負餘額 USD，不可被隱藏）
      expect(textAfterExpand).toContain('USD');
      expect(textAfterExpand).toContain('-500');
      // 總現金 = TWD 70,000 + (-500 * 32) = 54,000；持倉現值 = 15 * 120 * 32 = 57,600；總資產 = 111,600
      expect(textAfterExpand).toContain('54,000');
      expect(textAfterExpand).toContain('111,600');
    });

    it('應支援標的清單類別篩選（如台股／美股／全部）', async () => {
      await seedMultiAccountPortfolio();

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      // 點擊「美股」分類篩選
      const usFilterBtn = findButtonByText(container, /^美股/);
      expect(usFilterBtn).toBeDefined();
      usFilterBtn!.click();
      await flushAsync();

      const usFilteredText = getVisibleText(container);
      expect(usFilteredText).toContain('AAPL');
      expect(usFilteredText).not.toContain('2330');

      // 點擊「台股」分類篩選
      const twFilterBtn = findButtonByText(container, /^台股/);
      expect(twFilterBtn).toBeDefined();
      twFilterBtn!.click();
      await flushAsync();

      const twFilteredText = getVisibleText(container);
      expect(twFilteredText).toContain('2330');
      expect(twFilteredText).not.toContain('AAPL');

      // 切回「全部」
      const allFilterBtn = findButtonByText(container, /^全部/);
      expect(allFilterBtn).toBeDefined();
      allFilterBtn!.click();
      await flushAsync();

      const restoredText = getVisibleText(container);
      expect(restoredText).toContain('2330');
      expect(restoredText).toContain('AAPL');
    });

    it('手風琴 [交易紀錄 ▾] 展開後應顯示「未賣出持倉」，點擊「賣出」應 emit goToTrade 並帶入 assetName', async () => {
      const { twAccountId } = await seedMultiAccountPortfolio();
      const onGoToTrade = vi.fn();

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade,
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      // 先點擊 2330 對應的 [交易紀錄 (2) ▾] 展開按鈕
      const lotBtn = findButtonByText(container, /交易紀錄\s*\(2\)/);
      expect(lotBtn).toBeDefined();
      expect(findButtonByText(container, /批次\s*\(2\)/)).toBeUndefined();
      lotBtn!.click();
      await flushAsync();

      // 展開後應可看見「未賣出持倉」及兩個買進批次的日期與個別數量
      const expandedText = getVisibleText(container);
      expect(expandedText).toContain('未賣出持倉');
      expect(expandedText).not.toContain('未沖銷買進批次（個別辨認）');
      expect(expandedText).toContain('2026-01-05');
      expect(expandedText).toContain('2026-02-05');
      expect(expandedText).toContain('300');
      expect(expandedText).toContain('200');

      // 點擊「賣出」按鈕應觸發 goToTrade({ mode: 'sell', accountId, symbol, assetName })
      expect(findButtonByText(container, /賣出此標的/)).toBeUndefined();
      const sellBtn = findButtonByText(container, /^賣出$/);
      expect(sellBtn).toBeDefined();
      sellBtn!.click();
      await flushAsync();

      expect(onGoToTrade).toHaveBeenCalledTimes(1);
      expect(onGoToTrade).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'sell',
          accountId: twAccountId,
          symbol: '2330',
          assetName: '台積電',
        }),
      );
    });

    it('點擊「手動修改市價」開啟 ManualPriceModal，更新價格後應持久化並即時重算市值與未實現損益', async () => {
      await seedMultiAccountPortfolio();

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      // 修改前 2330 現價為 1000，500 股成本 420,000，未實現損益 +80,000
      expect(getVisibleText(container)).toContain('80,000');

      const editPriceBtn = findButtonByText(container, /手動修改市價/);
      expect(editPriceBtn).toBeDefined();
      editPriceBtn!.click();
      await flushAsync();

      const priceInput = findControlByLabel(container, /市價（|單價|價格|市價|收盤價/) as HTMLInputElement;
      expect(priceInput).toBeDefined();
      await setControlValue(priceInput, '1200');

      const saveBtn = findButtonByText(container, /儲存|更新|確定/)!;
      saveBtn.click();
      await flushAsync(80);

      // 修改後 2330 現價為 1200，500 股新市值 600,000，未實現損益 +180,000
      const updatedText = getVisibleText(container);
      expect(updatedText).toContain('600,000');
      expect(updatedText).toContain('180,000');

      const latestSnapshots = await getLatestPriceSnapshots(investmentDb);
      const tsmcSnap = latestSnapshots.find((s) => s.symbol === '2330');
      expect(tsmcSnap?.price).toBe(1200);
      expect(tsmcSnap?.source).toBe('手動輸入');
    });

    it('頂部列不應存在「＋ 帳戶」與「配色：」切換按鈕，且透過偏好設定切換漲跌配色後損益顏色類別應即時更新', async () => {
      await seedMultiAccountPortfolio();

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      // 持倉 #3：頂部列不應存在「＋ 帳戶」與「配色：綠漲紅跌 / 紅漲綠跌」切換按鈕
      expect(findButtonByText(container, /＋\s*帳戶/)).toBeUndefined();
      expect(findButtonByText(container, /配色：|紅漲綠跌|綠漲紅跌/)).toBeUndefined();

      // 預設 green_up：正損益應有 text-emerald-600
      expect(container.querySelector('.text-emerald-600')).not.toBeNull();

      // 透過偏好設定切換為 red_up 後，正損益應即時改為 text-rose-600
      const { setPnlScheme } = useInvestmentPreferences();
      setPnlScheme('red_up');
      await flushAsync();

      expect(localStorage.getItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY)).toBe('red_up');
      expect(container.querySelector('.text-rose-600')).not.toBeNull();
    });

    it('「同步最新報價」按鈕內不包含時間文字，且回傳 auth_required 時應顯示「前往 Cloudflare Access 登入」按鈕', async () => {
      await seedMultiAccountPortfolio();

      vi.spyOn(marketApi, 'checkAndSyncMarketBackup').mockResolvedValue({
        updated: false,
        statusKind: 'auth_required',
        message: '需要 Cloudflare Access 驗證',
      } as any);

      const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
        onGoToTrade: vi.fn(),
        onGoToImport: vi.fn(),
      });
      activeCleanups.push(cleanup);
      await flushAsync();

      const syncBtn = findButtonByText(container, /同步最新報價/);
      expect(syncBtn).toBeDefined();
      // 按鈕內部不應包含時間文字（如 HH:mm 或 更新時間）
      expect(syncBtn!.textContent).not.toMatch(/\d{2}:\d{2}|更新於|最後同步|最新資料/);

      syncBtn!.click();
      await flushAsync();

      const accessLoginBtn = container.querySelector(
        '[data-testid="btn-holdings-access-login"]',
      ) as HTMLButtonElement | null;
      expect(accessLoginBtn).not.toBeNull();
      expect(accessLoginBtn!.textContent).toContain('前往 Cloudflare Access 登入');
    });
  });

  // ==========================================================================
  // 6. App.vue 頂部模式切換與雙導覽列整合
  // ==========================================================================
  describe('6. 根元件日常／投資雙模式切換 (src/App.vue)', () => {
    it('預設應處於日常模式，頂部模式切換按鈕不得使用 role="tab"，且保留日常 4 個底部導覽分頁', async () => {
      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      // 既有日常導覽列測試依賴 button[role="tab"] 只包含日常 4 分頁
      const tabs = Array.from(container.querySelectorAll('button[role="tab"]')) as HTMLButtonElement[];
      const tabLabels = tabs.map((t) => (t.textContent || '').trim());
      expect(tabLabels.some((t) => t.includes('明細'))).toBe(true);
      expect(tabLabels.some((t) => t.includes('記帳'))).toBe(true);
      expect(tabLabels.some((t) => t.includes('報表'))).toBe(true);
      expect(tabLabels.some((t) => t.includes('設定'))).toBe(true);
      expect(tabLabels.some((t) => t.includes('持倉'))).toBe(false);

      // 頂部 header 中的投資切換按鈕不可帶有 role="tab"
      const header = container.querySelector('header');
      expect(header).not.toBeNull();
      const headerButtons = Array.from(header!.querySelectorAll('button')) as HTMLButtonElement[];
      const investSwitchBtn = headerButtons.find((b) => b.textContent?.includes('投資'));
      expect(investSwitchBtn).toBeDefined();
      expect(investSwitchBtn!.getAttribute('role')).not.toBe('tab');
    });

    it('點擊頂部「投資」切換鈕應切入投資模式並預設顯示「持倉」與 5 個投資分頁，點回「日常」可切回日常模式', async () => {
      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const header = container.querySelector('header')!;
      const investSwitchBtn = Array.from(header.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('投資'),
      ) as HTMLButtonElement;
      expect(investSwitchBtn).toBeDefined();

      investSwitchBtn.click();
      await flushAsync();

      // 投資模式底部導覽列應具備 5 個分頁：持倉、明細、紀錄、報表、管理，且預設選取持倉
      const invNav = container.querySelector('nav');
      expect(invNav).not.toBeNull();
      const invNavText = invNav!.textContent || '';
      expect(invNavText).toContain('持倉');
      expect(invNavText).toContain('明細');
      expect(invNavText).toContain('紀錄');
      expect(invNavText).toContain('報表');
      expect(invNavText).toContain('管理');

      const holdingsTab = Array.from(invNav!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('持倉'),
      );
      expect(holdingsTab?.getAttribute('aria-selected')).toBe('true');

      // 主畫面應呈現 InvestmentHoldingsView 內容（無帳戶時顯示引導文案）
      expect(getVisibleText(container)).toMatch(/建立.*帳戶|持倉/);

      // 點回頂部「日常」按鈕應切回日常記帳模式
      const dailySwitchBtn = Array.from(header.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('日常'),
      ) as HTMLButtonElement;
      expect(dailySwitchBtn).toBeDefined();
      dailySwitchBtn.click();
      await flushAsync();

      const dailyTabs = Array.from(container.querySelectorAll('button[role="tab"]')) as HTMLButtonElement[];
      expect(dailyTabs.some((t) => t.textContent?.includes('設定'))).toBe(true);
    });

    it('網址帶有 ?mode=investment 時，掛載 App.vue 應直接切入投資模式並預設顯示「持倉」分頁', async () => {
      window.history.replaceState(null, '', '/?mode=investment');

      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const invNav = container.querySelector('nav');
      expect(invNav).not.toBeNull();
      expect(invNav!.textContent).toContain('持倉');
      expect(invNav!.textContent).toContain('管理');

      const holdingsTab = Array.from(invNav!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('持倉'),
      );
      expect(holdingsTab?.getAttribute('aria-selected')).toBe('true');
    });
  });
});
