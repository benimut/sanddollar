
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import App from '@/App.vue';
import { db } from '@/db';
import { investmentDb, clearAllInvestmentData } from '@/db/investmentDb';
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

interface MountResult {
  app: any;
  vm: any;
  container: HTMLElement;
  cleanup: () => void;
}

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

async function flushAsync(ms = 60): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

function getVisibleText(container: HTMLElement): string {
  return container.textContent || document.body.textContent || '';
}

describe('Sand Dollar 投資模組 PR 2 行為驗證測試 (holdingsView.spec.ts)', () => {
  let activeCleanups: Array<() => void> = [];

  beforeEach(async () => {
    localStorage.clear();

    if (db) {
      if (db.expenses) await db.expenses.clear();
      if (db.incomes) await db.incomes.clear();
      if (db.rewards) await db.rewards.clear();
      if (db.categories) await db.categories.clear();
      if (db.paymentMethods) await db.paymentMethods.clear();
      if (db.incomeSources) await db.incomeSources.clear();
      if (db.rewardSources) await db.rewardSources.clear();
    }

    await clearAllInvestmentData(investmentDb);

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

  describe('1. 損益樣式與格式化工具 (src/investment/utils/pnlStyle.ts)', () => {
    it('getPnlTextClass 應依 green_up（預設）與 red_up 配色正確回傳正、負與零損益文字樣式', () => {
      const greenUp: PnlColorScheme = 'green_up';
      const redUp: PnlColorScheme = 'red_up';

      expect(getPnlTextClass(1500)).toBe('text-emerald-600');
      expect(getPnlTextClass(1500, greenUp)).toBe('text-emerald-600');
      expect(getPnlTextClass(-320, greenUp)).toBe('text-rose-600');
      expect(getPnlTextClass(0, greenUp)).toBe('text-sand-muted');
      expect(getPnlTextClass(-0, greenUp)).toBe('text-sand-muted');

      expect(getPnlTextClass(1500, redUp)).toBe('text-rose-600');
      expect(getPnlTextClass(-320, redUp)).toBe('text-emerald-600');
      expect(getPnlTextClass(0, redUp)).toBe('text-sand-muted');

      expect(getPnlTextClass(Number.NaN, greenUp)).toBe('text-sand-muted');
      expect(getPnlTextClass(Number.POSITIVE_INFINITY, redUp)).toBe('text-sand-muted');
    });

    it('getPnlBadgeClass 應依配色方案回傳對應正、負、零徽章樣式且區分漲跌方向', () => {
      const posGreen = getPnlBadgeClass(500, 'green_up');
      const negGreen = getPnlBadgeClass(-500, 'green_up');
      const zeroGreen = getPnlBadgeClass(0, 'green_up');

      expect(posGreen).toContain('emerald');
      expect(negGreen).toContain('rose');
      expect(zeroGreen).toContain('sand');
      expect(posGreen).not.toBe(negGreen);

      const posRed = getPnlBadgeClass(500, 'red_up');
      const negRed = getPnlBadgeClass(-500, 'red_up');
      const zeroRed = getPnlBadgeClass(0, 'red_up');

      expect(posRed).toContain('rose');
      expect(negRed).toContain('emerald');
      expect(zeroRed).toContain('sand');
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

  describe('6. 根元件統一導覽與帳戶切換 (src/App.vue)', () => {
    it('預設應渲染統一 5 個底部導覽分頁，且頂部不再出現日常／投資雙模式切換按鈕', async () => {
      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const nav = container.querySelector('nav');
      expect(nav).not.toBeNull();
      const tabs = Array.from(nav!.querySelectorAll('button[role="tab"]')) as HTMLButtonElement[];
      const tabLabels = tabs.map((t) => (t.textContent || '').trim());
      expect(tabLabels).toEqual(['明細', '記帳', '資產', '報表', '設定']);

      const header = container.querySelector('header');
      expect(header).not.toBeNull();
      expect(header!.textContent).toContain('Sand Dollar');
      expect(header!.querySelectorAll('button').length).toBe(0);
    });

    it('點擊底部「資產」分頁應直接顯示投資持倉視圖，點擊「設定」可切換至設定頁', async () => {
      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const nav = container.querySelector('nav')!;
      const assetsTab = Array.from(nav.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('資產'),
      ) as HTMLButtonElement;
      expect(assetsTab).toBeDefined();

      assetsTab.click();
      await flushAsync();

      expect(assetsTab.getAttribute('aria-selected')).toBe('true');
      expect(getVisibleText(container)).toMatch(/建立.*帳戶|持倉/);

      const settingsTab = Array.from(nav.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('設定'),
      ) as HTMLButtonElement;
      settingsTab.click();
      await flushAsync();

      expect(settingsTab.getAttribute('aria-selected')).toBe('true');
    });

    it('網址帶有 ?mode=investment 時，掛載 App.vue 應直接切至「資產」分頁', async () => {
      window.history.replaceState(null, '', '/?mode=investment');

      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const nav = container.querySelector('nav');
      expect(nav).not.toBeNull();
      const assetsTab = Array.from(nav!.querySelectorAll('button[role="tab"]')).find((b) =>
        b.textContent?.includes('資產'),
      );
      expect(assetsTab?.getAttribute('aria-selected')).toBe('true');
    });
  });
});
