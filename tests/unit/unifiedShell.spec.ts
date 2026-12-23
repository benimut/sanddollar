import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createApp, nextTick } from 'vue';
import App from '@/App.vue';
import { addInvestmentAccount, clearAllInvestmentData } from '@/db/investmentDb';
import { clearAllDatabaseData } from '@/db';

async function flushAsync(ms = 40): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await nextTick();
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await nextTick();
}

describe('統一單一介面與帳戶切換驗證 (unifiedShell.spec.ts)', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    window.history.replaceState({}, '', '/');
    await clearAllDatabaseData();
    await clearAllInvestmentData();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    window.history.replaceState({}, '', '/');
  });

  function mountApp() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const app = createApp(App);
    app.mount(container);
    const cleanup = () => {
      app.unmount();
      container.remove();
    };
    cleanups.push(cleanup);
    return { container, cleanup };
  }

  it('在記帳頁切換帳戶列可在「台幣日常」與投資帳戶之間直接切換表單', async () => {
    const now = Date.now();
    await addInvestmentAccount({
      name: '元大證券',
      initialCapitalTwd: 100000,
      initialCapitalDate: '2026-01-01',
      createdAt: now,
      updatedAt: now,
    });

    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('[aria-label="帳戶切換"]')?.textContent?.includes('元大證券')));

    const accountBar = container.querySelector('[aria-label="帳戶切換"]');
    expect(accountBar).not.toBeNull();
    expect(accountBar!.textContent).toContain('台幣日常');
    expect(accountBar!.textContent).toContain('元大證券');

    expect(container.querySelector('#tab-expense')).not.toBeNull();

    const invAccBtn = Array.from(accountBar!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('元大證券')
    );
    expect(invAccBtn).toBeDefined();
    invAccBtn!.click();
    await waitFor(() => Boolean(container.querySelector('[aria-label="投資記帳類型"]')));

    expect(container.querySelector('[aria-label="投資記帳類型"]')).not.toBeNull();
    expect(container.querySelector('#tab-expense')).toBeNull();
  });

  it('在明細頁切換帳戶列可在日常明細與投資明細間切換並保留所選帳戶', async () => {
    const now = Date.now();
    await addInvestmentAccount({
      name: '富邦證券',
      initialCapitalTwd: 50000,
      initialCapitalDate: '2026-01-01',
      createdAt: now,
      updatedAt: now,
    });

    const { container } = mountApp();
    await flushAsync(40);

    const nav = container.querySelector('nav')!;
    const listTab = Array.from(nav.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('明細')
    ) as HTMLButtonElement;
    listTab.click();
    await waitFor(() => Boolean(container.querySelector('[aria-label="帳戶切換"]')?.textContent?.includes('富邦證券')));

    const accountBar = container.querySelector('[aria-label="帳戶切換"]')!;
    expect(accountBar.textContent).toContain('台幣日常');
    expect(accountBar.textContent).toContain('全部投資');
    expect(accountBar.textContent).toContain('富邦證券');

    const invBtn = Array.from(accountBar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('富邦證券')
    ) as HTMLButtonElement;
    invBtn.click();
    await waitFor(() => Boolean(container.textContent?.includes('近 1 月')));

    expect(invBtn.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('近 1 月');
  });

  it('報表與設定頁可在同一頁籤內切換日常與投資分頁', async () => {
    const { container } = mountApp();
    await flushAsync(60);

    const nav = container.querySelector('nav')!;
    const reportTab = Array.from(nav.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('報表')
    ) as HTMLButtonElement;
    reportTab.click();
    await flushAsync(80);

    const reportSwitcher = container.querySelector('[aria-label="報表切換"]');
    expect(reportSwitcher).not.toBeNull();
    expect(reportSwitcher!.textContent).toContain('收支報表');
    expect(reportSwitcher!.textContent).toContain('投資報表');

    const settingsTab = Array.from(nav.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('設定')
    ) as HTMLButtonElement;
    settingsTab.click();
    await flushAsync(80);

    const settingsSwitcher = container.querySelector('[aria-label="設定切換"]');
    expect(settingsSwitcher).not.toBeNull();
    expect(settingsSwitcher!.textContent).toContain('日常設定');
    expect(settingsSwitcher!.textContent).toContain('投資設定');
  });
});
