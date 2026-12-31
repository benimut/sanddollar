import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createApp, nextTick } from 'vue';
import App from '@/App.vue';
import { clearAllInvestmentData } from '@/db/investmentDb';
import { clearAllDatabaseData } from '@/db';
import { removeLocalStorage, writeLocalStorage } from '@/storage/browserStorage';

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await nextTick();
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await nextTick();
}

describe('統一精簡前端介面與規劃合規驗證 (unifiedShell.spec.ts)', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    window.history.replaceState({}, '', '/');
    removeLocalStorage('sanddollar_v2_accounts');
    removeLocalStorage('sanddollar_v2_transactions');
    removeLocalStorage('sanddollar_v2_splits');
    removeLocalStorage('sanddollar_v2_manual_prices');
    removeLocalStorage('sanddollar_v2_currencies');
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

  function clickNavTab(container: HTMLElement, label: string): void {
    const nav = container.querySelector('nav')!;
    const tab = Array.from(nav.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes(label),
    ) as HTMLButtonElement;
    expect(tab, `找不到底部頁籤「${label}」`).toBeDefined();
    tab.click();
  }

  async function ensureInlinePaymentAndCategory(
    container: HTMLElement,
    paymentName = '現金',
    categoryName = '日常',
  ): Promise<void> {
    const pmBtn = container.querySelector('[data-testid="btn-confirm-inline-payment"]') as HTMLButtonElement | null;
    if (pmBtn) {
      const pmInput = container.querySelector('input[placeholder="新增支付方式"]') as HTMLInputElement;
      pmInput.value = paymentName;
      pmInput.dispatchEvent(new Event('input'));
      pmBtn.click();
      await waitFor(() => Boolean(container.querySelector('#entry-payment')));
    }

    const catBtn = container.querySelector('[data-testid="btn-confirm-inline-category"]') as HTMLButtonElement | null;
    if (catBtn) {
      const catInput = container.querySelector('input[placeholder="新增支出分類"]') as HTMLInputElement;
      catInput.value = categoryName;
      catInput.dispatchEvent(new Event('input'));
      catBtn.click();
      await waitFor(() => Boolean(container.querySelector('select[aria-label="品項分類"]')));
    }
  }

  async function addCurrencyViaSettings(
    container: HTMLElement,
    code: string,
    label: string,
    symbol: string,
  ): Promise<void> {
    if (!container.querySelector('input[aria-label="幣別代號"]')) {
      clickNavTab(container, '設定');
      await waitFor(() => Boolean(container.querySelector('[aria-label="設定選單"]')));
      const curBtn = Array.from(container.querySelectorAll('[aria-label="設定選單"] button')).find(
        (b) => b.textContent?.includes('幣別管理'),
      ) as HTMLButtonElement;
      curBtn.click();
      await waitFor(() => Boolean(container.querySelector('input[aria-label="幣別代號"]')));
    }

    const codeInput = container.querySelector('input[aria-label="幣別代號"]') as HTMLInputElement;
    codeInput.value = code;
    codeInput.dispatchEvent(new Event('input'));

    const labelInput = container.querySelector('input[aria-label="幣別名稱"]') as HTMLInputElement;
    labelInput.value = label;
    labelInput.dispatchEvent(new Event('input'));

    const symInput = container.querySelector('input[aria-label="幣別符號"]') as HTMLInputElement;
    symInput.value = symbol;
    symInput.dispatchEvent(new Event('input'));

    (container.querySelector('button[aria-label="儲存幣別"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes(label)));
  }

  it('記帳頁固定 3 分頁、標題無多餘頁籤字樣、行內新增可取消反悔且無空假選項', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('#tab-expense')));

    const header = container.querySelector('header')!;
    expect(header.textContent?.trim()).toBe('Sand Dollar');
    expect(header.querySelectorAll('button').length).toBe(0);

    const entryTabs = Array.from(
      container.querySelectorAll('[aria-label="記帳類型"] button[role="tab"]'),
    ).map((b) => (b.textContent || '').trim());
    expect(entryTabs).toEqual(['支出', '收入', '轉帳']);
    expect(container.querySelector('#tab-reward')).toBeNull();
    expect(container.querySelector('[data-testid="btn-add-discount-line"]')).toBeNull();

    // 初始無寫死支付方式與支出分類，直接呈現行內新增，無空假選項
    expect(container.querySelector('[data-testid="btn-confirm-inline-payment"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="btn-confirm-inline-category"]')).not.toBeNull();

    // 新增支付方式與分類後，下拉選單不含空值，點新增後可點取消反悔切回選單
    await ensureInlinePaymentAndCategory(container, '刷卡', '雜支');
    const pmSelect = container.querySelector('#entry-payment') as HTMLSelectElement;
    expect(Array.from(pmSelect.options).map((o) => o.value)).toEqual(['刷卡']);

    (container.querySelector('[data-testid="btn-inline-add-payment"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-cancel-inline-payment"]')));
    (container.querySelector('[data-testid="btn-cancel-inline-payment"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#entry-payment')));

    // 驗證幣別預設僅有台幣
    clickNavTab(container, '設定');
    await waitFor(() => Boolean(container.querySelector('[aria-label="設定選單"]')));
    const curBtn = Array.from(container.querySelectorAll('[aria-label="設定選單"] button')).find(
      (b) => b.textContent?.includes('幣別管理'),
    ) as HTMLButtonElement;
    curBtn.click();
    await waitFor(() => Boolean(container.querySelector('input[aria-label="幣別代號"]')));
    expect(container.textContent).toContain('台幣');
    expect(container.textContent).not.toContain('日圓');
    expect(container.textContent).not.toContain('美金');
  });

  it('海外刷卡二階段：設定新增日圓後，留空台幣請款存為待補且暫不計入流出，補填台幣後立即計入', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('nav')));

    await addCurrencyViaSettings(container, 'JPY', '日圓', '¥');

    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#toggle-foreign-card')));
    await ensureInlinePaymentAndCategory(container);

    const merchantInput = container.querySelector('#entry-merchant') as HTMLInputElement;
    merchantInput.value = '東京藥妝';
    merchantInput.dispatchEvent(new Event('input'));

    const priceInput = container.querySelector('input[placeholder="單價"]') as HTMLInputElement;
    priceInput.value = '6800';
    priceInput.dispatchEvent(new Event('input'));

    const toggle = container.querySelector('#toggle-foreign-card') as HTMLInputElement;
    toggle.click();
    await nextTick();

    const saveBtn = container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement;
    saveBtn.click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="badge-pending-count"]')));

    expect(container.querySelector('[data-testid="badge-pending-count"]')?.textContent).toContain(
      '1 筆待補',
    );
    expect(container.querySelector('[data-testid="summary-expense"]')?.textContent?.trim()).toBe(
      '$0',
    );

    const openSettleBtn = container.querySelector(
      '[data-testid="btn-open-settle"]',
    ) as HTMLButtonElement;
    openSettleBtn.click();
    await waitFor(() => Boolean(container.querySelector('#settle-twd')));

    const twdInput = container.querySelector('#settle-twd') as HTMLInputElement;
    twdInput.value = '1420';
    twdInput.dispatchEvent(new Event('input'));

    const feeInput = container.querySelector('#settle-fee') as HTMLInputElement;
    feeInput.value = '20';
    feeInput.dispatchEvent(new Event('input'));

    const confirmBtn = container.querySelector(
      '[data-testid="btn-confirm-settle"]',
    ) as HTMLButtonElement;
    confirmBtn.click();
    await waitFor(() => container.querySelector('[data-testid="badge-pending-count"]') === null);

    expect(container.querySelector('[data-testid="summary-expense"]')?.textContent?.trim()).toBe(
      '$1,440',
    );
  });

  it('資產頁可建立與編輯多幣別日常帳戶（無轉帳按鈕），缺乏外幣匯率時總資產顯示無法計算，手動輸入匯率後立即算出', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('nav')));

    await addCurrencyViaSettings(container, 'JPY', '日圓', '¥');

    clickNavTab(container, '資產');
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-add-account"]')));

    expect(container.querySelector('[aria-label="轉帳"]')).toBeNull();

    (container.querySelector('[data-testid="btn-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#new-acc-name')));

    const curSel = container.querySelector('#new-acc-currency') as HTMLSelectElement;
    curSel.value = 'JPY';
    curSel.dispatchEvent(new Event('change'));

    const nameInput = container.querySelector('#new-acc-name') as HTMLInputElement;
    nameInput.value = '日幣日常';
    nameInput.dispatchEvent(new Event('input'));

    const balanceInput = container.querySelector('#new-acc-balance') as HTMLInputElement;
    balanceInput.value = '50000';
    balanceInput.dispatchEvent(new Event('input'));

    (container.querySelector('[data-testid="btn-confirm-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('日幣日常')));

    expect(container.querySelector('[data-testid="total-assets-error"]')?.textContent).toContain(
      '無法計算',
    );

    // 測試手動輸入匯率
    (container.querySelector('[data-testid="btn-open-manual-fx"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#fx-rate')));
    const fxRateInput = container.querySelector('#fx-rate') as HTMLInputElement;
    fxRateInput.value = '0.21';
    fxRateInput.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-confirm-manual-fx"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="total-assets-twd"]')));
    expect(container.querySelector('[data-testid="total-assets-twd"]')?.textContent).toContain(
      '10,500',
    );

    // 測試記帳轉帳支援跨幣別換匯與雙向外部資金
    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#tab-transfer')));
    (container.querySelector('#tab-transfer') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#transfer-from')));

    const fromSelect = container.querySelector('#transfer-from') as HTMLSelectElement;
    const toSelect = container.querySelector('#transfer-to') as HTMLSelectElement;
    expect(Array.from(fromSelect.options).some((o) => o.textContent?.includes('外部資金'))).toBe(
      true,
    );
    expect(Array.from(toSelect.options).some((o) => o.textContent?.includes('外部資金'))).toBe(true);

    const jpyOption = Array.from(toSelect.options).find((o) => o.textContent?.includes('日幣日常'))!;
    toSelect.value = jpyOption.value;
    toSelect.dispatchEvent(new Event('change'));
    await waitFor(() => Boolean(container.querySelector('#transfer-to-amount')));

    expect(container.querySelector('[data-testid="transfer-fx-rate"]')).not.toBeNull();
  });

  it('投資買入產生持倉後，可於資產頁標的動作選單手動改價與執行股票分割', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('nav')));

    clickNavTab(container, '資產');
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-add-account"]')));
    (container.querySelector('[data-testid="btn-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#new-acc-kind')));

    const kindSel = container.querySelector('#new-acc-kind') as HTMLSelectElement;
    kindSel.value = 'investment';
    kindSel.dispatchEvent(new Event('change'));
    const curSel = container.querySelector('#new-acc-currency') as HTMLSelectElement;
    curSel.value = 'TWD';
    curSel.dispatchEvent(new Event('change'));
    const nameInput = container.querySelector('#new-acc-name') as HTMLInputElement;
    nameInput.value = '元大證券';
    nameInput.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-confirm-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('元大證券')));

    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#entry-account')));
    const accSel = container.querySelector('#entry-account') as HTMLSelectElement;
    const yuantaOpt = Array.from(accSel.options).find((o) => o.textContent?.includes('元大證券'))!;
    accSel.value = yuantaOpt.value;
    accSel.dispatchEvent(new Event('change'));
    await waitFor(() => Boolean(container.querySelector('#inv-symbol')));

    const symInput = container.querySelector('#inv-symbol') as HTMLInputElement;
    symInput.value = '0050';
    symInput.dispatchEvent(new Event('input'));
    const qtyInput = container.querySelector('#inv-qty') as HTMLInputElement;
    qtyInput.value = '100';
    qtyInput.dispatchEvent(new Event('input'));
    const priceInput = container.querySelector('#inv-price') as HTMLInputElement;
    priceInput.value = '200';
    priceInput.dispatchEvent(new Event('input'));

    (container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('0050')));

    clickNavTab(container, '資產');
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-holding-menu"]')));
    expect(container.textContent).toContain('100股');
    expect(container.textContent).toContain('現金');
    expect(container.textContent).toContain('市值');

    (container.querySelector('[data-testid="btn-toggle-lots"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="holding-lots-list"]')));
    expect(container.querySelector('[data-testid="holding-lots-list"]')?.textContent).toContain(
      '100股',
    );

    (container.querySelector('[data-testid="btn-holding-menu"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-open-manual-price"]')));
    (container.querySelector('[data-testid="btn-open-manual-price"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#manual-price-val')));
    const priceValInput = container.querySelector('#manual-price-val') as HTMLInputElement;
    priceValInput.value = '250';
    priceValInput.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-confirm-manual-price"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('25,000')));

    (container.querySelector('[data-testid="btn-holding-menu"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-open-split"]')));
    (container.querySelector('[data-testid="btn-open-split"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-confirm-split"]')));
    (container.querySelector('[data-testid="btn-confirm-split"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('元大證券・200股')));

    expect(container.textContent).toContain('元大證券・200股');
  });

  it('支援負金額商品自然表達折扣，報表行情頁空快取仍顯示搜尋框，且設定頁為獨立分組選單', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('#entry-merchant')));
    await ensureInlinePaymentAndCategory(container);

    const merchantInput = container.querySelector('#entry-merchant') as HTMLInputElement;
    merchantInput.value = '咖啡店';
    merchantInput.dispatchEvent(new Event('input'));
    const priceInput = container.querySelector('input[placeholder="單價"]') as HTMLInputElement;
    priceInput.value = '180';
    priceInput.dispatchEvent(new Event('input'));

    // 新增第二個品項並直接填負單價 -30，淨額應為 $150
    (container.querySelector('[data-testid="btn-add-expense-line"]') as HTMLButtonElement).click();
    await nextTick();
    const priceInputs = container.querySelectorAll('input[placeholder="單價"]');
    const negPriceInput = priceInputs[1] as HTMLInputElement;
    negPriceInput.value = '-30';
    negPriceInput.dispatchEvent(new Event('input'));

    (container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="summary-expense"]')));
    expect(container.querySelector('[data-testid="summary-expense"]')?.textContent?.trim()).toBe(
      '$150',
    );

    // 點擊明細列開啟詳情抽屜
    (container.querySelector('[data-testid="btn-open-detail"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[aria-label="明細詳情"]')));
    expect(container.querySelector('[aria-label="明細詳情"]')?.textContent).toContain('咖啡店');

    clickNavTab(container, '報表');
    await waitFor(() => Boolean(container.querySelector('[aria-label="報表切換"]')));
    const reportBtns = Array.from(
      container.querySelectorAll('[aria-label="報表切換"] button'),
    ).map((b) => (b.textContent || '').trim());
    expect(reportBtns).toEqual(['收支', '投資', '行情']);
    expect(container.querySelector('[aria-label="文件檢視"]')).not.toBeNull();
    await waitFor(
      () =>
        container.querySelector('[data-testid="report-expense"]')?.textContent?.trim() === '$150',
    );
    expect(container.querySelector('[data-testid="report-expense"]')?.textContent?.trim()).toBe(
      '$150',
    );

    // 切換至行情分頁，即使快取為空仍須顯示搜尋輸入框與同步按鈕
    const marketBtn = Array.from(
      container.querySelectorAll('[aria-label="報表切換"] button'),
    ).find((b) => b.textContent?.trim() === '行情') as HTMLButtonElement;
    marketBtn.click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="input-single-market-search"]')));
    expect(container.querySelector('[data-testid="btn-sync-market-backup"]')).not.toBeNull();

    clickNavTab(container, '設定');
    await waitFor(() => Boolean(container.querySelector('[aria-label="設定選單"]')));
    const menuText = container.querySelector('[aria-label="設定選單"]')?.textContent ?? '';
    expect(menuText).toContain('帳戶管理');
    expect(menuText).toContain('幣別管理');
    expect(menuText).toContain('分類與項目');
    expect(menuText).toContain('標的管理');
    expect(menuText).toContain('備份與匯入');
    expect(menuText).toContain('發票模型');
    expect(menuText).toContain('問題回報');
    expect(menuText).toContain('Cloudflare 授權');
    expect(menuText).toContain('清除資料');
  });

  it('消費紀錄出現資料庫不存在的分類時，明細頁應明確報錯而非靜默加入篩選選單', async () => {
    writeLocalStorage(
      'sanddollar_v2_transactions',
      JSON.stringify([
        {
          id: 'u:orphan-1',
          accountId: 'daily:twd',
          type: 'expense',
          category: '幽靈分類',
          date: new Date().toISOString().slice(0, 10),
          amount: 100,
          items: [
            {
              id: 'i1',
              type: 'item',
              name: '測試商品',
              category: '幽靈分類',
              quantity: 1,
              unitPrice: 100,
              amount: 100,
            },
          ],
          settlementStatus: 'settled',
          createdAt: Date.now(),
          legacySource: 'unified',
        },
      ]),
    );

    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('nav')));
    clickNavTab(container, '明細');
    await waitFor(() => Boolean(container.querySelector('[data-testid="ledger-invalid-category-error"]')));

    expect(
      container.querySelector('[data-testid="ledger-invalid-category-error"]')?.textContent,
    ).toContain('幽靈分類');
    expect(container.querySelector('select[aria-label="分類篩選"]')).toBeNull();
  });

  it('外部資金選外幣轉帳時明細正確顯示外幣符號，且外部轉入僅計入流入、內部互轉才雙邊計入', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('nav')));

    await addCurrencyViaSettings(container, 'USD', '美金', 'US$');

    // 新增一個台幣投資帳戶以便測試內部轉帳
    clickNavTab(container, '資產');
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-add-account"]')));
    (container.querySelector('[data-testid="btn-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#new-acc-kind')));
    const kindSel = container.querySelector('#new-acc-kind') as HTMLSelectElement;
    kindSel.value = 'investment';
    kindSel.dispatchEvent(new Event('change'));
    const curSel = container.querySelector('#new-acc-currency') as HTMLSelectElement;
    curSel.value = 'TWD';
    curSel.dispatchEvent(new Event('change'));
    const nameInput = container.querySelector('#new-acc-name') as HTMLInputElement;
    nameInput.value = '元大證券';
    nameInput.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-confirm-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('元大證券')));

    // 1) 外部資金 (USD) → 台幣日常 (TWD)
    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#tab-transfer')));
    (container.querySelector('#tab-transfer') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#transfer-from')));

    const fromSel = container.querySelector('#transfer-from') as HTMLSelectElement;
    const toSel = container.querySelector('#transfer-to') as HTMLSelectElement;
    fromSel.value = 'external';
    fromSel.dispatchEvent(new Event('change'));
    toSel.value = 'daily:twd';
    toSel.dispatchEvent(new Event('change'));
    await waitFor(() => Boolean(container.querySelector('#ext-from-cur')));

    const extFromCur = container.querySelector('#ext-from-cur') as HTMLSelectElement;
    extFromCur.value = 'USD';
    extFromCur.dispatchEvent(new Event('change'));
    await waitFor(() => Boolean(container.querySelector('#transfer-to-amount')));

    const fromAmt = container.querySelector('#transfer-from-amount') as HTMLInputElement;
    fromAmt.value = '100';
    fromAmt.dispatchEvent(new Event('input'));
    const toAmt = container.querySelector('#transfer-to-amount') as HTMLInputElement;
    toAmt.value = '3200';
    toAmt.dispatchEvent(new Event('input'));

    (container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('US$100')));

    expect(container.textContent).toContain('US$100');
    expect(container.querySelector('[data-testid="summary-expense"]')?.textContent?.trim()).toBe(
      '$0',
    );
    expect(container.querySelector('[data-testid="summary-income"]')?.textContent?.trim()).toBe(
      '$3,200',
    );

    // 2) 內部轉帳：台幣日常 → 元大證券 ($1,000)，全部帳戶應雙邊計入
    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#tab-transfer')));
    (container.querySelector('#tab-transfer') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#transfer-from')));

    const fromSel2 = container.querySelector('#transfer-from') as HTMLSelectElement;
    const toSel2 = container.querySelector('#transfer-to') as HTMLSelectElement;
    fromSel2.value = 'daily:twd';
    fromSel2.dispatchEvent(new Event('change'));
    const yuantaOpt = Array.from(toSel2.options).find((o) => o.textContent?.includes('元大證券'))!;
    toSel2.value = yuantaOpt.value;
    toSel2.dispatchEvent(new Event('change'));
    await nextTick();

    const fromAmt2 = container.querySelector('#transfer-from-amount') as HTMLInputElement;
    fromAmt2.value = '1000';
    fromAmt2.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement).click();
    await waitFor(
      () =>
        container.querySelector('[data-testid="summary-expense"]')?.textContent?.trim() ===
        '$1,000',
    );

    expect(container.querySelector('[data-testid="summary-expense"]')?.textContent?.trim()).toBe(
      '$1,000',
    );
    expect(container.querySelector('[data-testid="summary-income"]')?.textContent?.trim()).toBe(
      '$4,200',
    );
  });

  it('存在無匯率外幣支出與外幣持倉時，報表分類佔比與標的佔比不混加原幣並顯示無法計算', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('nav')));

    await addCurrencyViaSettings(container, 'JPY', '日圓', '¥');
    await addCurrencyViaSettings(container, 'USD', '美金', 'US$');

    // 新增日幣日常帳戶 + 美金投資帳戶
    clickNavTab(container, '資產');
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-add-account"]')));
    (container.querySelector('[data-testid="btn-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#new-acc-name')));
    const curSelJpy = container.querySelector('#new-acc-currency') as HTMLSelectElement;
    curSelJpy.value = 'JPY';
    curSelJpy.dispatchEvent(new Event('change'));
    (container.querySelector('#new-acc-name') as HTMLInputElement).value = '日幣日常';
    container.querySelector('#new-acc-name')!.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-confirm-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('日幣日常')));

    (container.querySelector('[data-testid="btn-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#new-acc-kind')));
    const kindSel = container.querySelector('#new-acc-kind') as HTMLSelectElement;
    kindSel.value = 'investment';
    kindSel.dispatchEvent(new Event('change'));
    const curSel = container.querySelector('#new-acc-currency') as HTMLSelectElement;
    curSel.value = 'USD';
    curSel.dispatchEvent(new Event('change'));
    const nameInput = container.querySelector('#new-acc-name') as HTMLInputElement;
    nameInput.value = '美股券商';
    nameInput.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-confirm-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('美股券商')));

    // 記一筆日幣支出
    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#entry-account')));
    await ensureInlinePaymentAndCategory(container);
    const accSel = container.querySelector('#entry-account') as HTMLSelectElement;
    const jpyOpt = Array.from(accSel.options).find((o) => o.textContent?.includes('日幣日常'))!;
    accSel.value = jpyOpt.value;
    accSel.dispatchEvent(new Event('change'));
    await nextTick();
    const merchantInput = container.querySelector('#entry-merchant') as HTMLInputElement;
    merchantInput.value = '東京拉麵';
    merchantInput.dispatchEvent(new Event('input'));
    const priceInput = container.querySelector('input[placeholder="單價"]') as HTMLInputElement;
    priceInput.value = '5000';
    priceInput.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="summary-fx-error"]')));

    // 記一筆美股買入
    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#entry-account')));
    const accSel2 = container.querySelector('#entry-account') as HTMLSelectElement;
    const usOpt = Array.from(accSel2.options).find((o) => o.textContent?.includes('美股券商'))!;
    accSel2.value = usOpt.value;
    accSel2.dispatchEvent(new Event('change'));
    await waitFor(() => Boolean(container.querySelector('#inv-symbol')));
    (container.querySelector('#inv-symbol') as HTMLInputElement).value = 'VOO';
    container.querySelector('#inv-symbol')!.dispatchEvent(new Event('input'));
    (container.querySelector('#inv-qty') as HTMLInputElement).value = '10';
    container.querySelector('#inv-qty')!.dispatchEvent(new Event('input'));
    (container.querySelector('#inv-price') as HTMLInputElement).value = '500';
    container.querySelector('#inv-price')!.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('VOO')));

    // 驗證報表：切回全部帳戶後，收支分類佔比顯示無法計算，投資標的佔比顯示無法計算
    clickNavTab(container, '報表');
    await waitFor(() => Boolean(container.querySelector('[data-testid="report-account-all"]')));
    (container.querySelector('[data-testid="report-account-all"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="report-category-fx-error"]')));
    expect(
      container.querySelector('[data-testid="report-category-fx-error"]')?.textContent,
    ).toContain('無法計算');

    const invReportBtn = Array.from(
      container.querySelectorAll('[aria-label="報表切換"] button'),
    ).find((b) => b.textContent?.trim() === '投資') as HTMLButtonElement;
    invReportBtn.click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="report-holdings-fx-error"]')));
    expect(
      container.querySelector('[data-testid="report-holdings-fx-error"]')?.textContent,
    ).toContain('無法計算');
    expect(container.textContent).toContain('VOO');
  });
  it('賣出證券選指定批次可列出買入批次，新股申購不預填手續費，切換收入分類不為空', async () => {
    const { container } = mountApp();
    await waitFor(() => Boolean(container.querySelector('nav')));

    clickNavTab(container, '資產');
    await waitFor(() => Boolean(container.querySelector('[data-testid="btn-add-account"]')));
    (container.querySelector('[data-testid="btn-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.querySelector('#new-acc-kind')));
    const kindSel = container.querySelector('#new-acc-kind') as HTMLSelectElement;
    kindSel.value = 'investment';
    kindSel.dispatchEvent(new Event('change'));
    const nameInput = container.querySelector('#new-acc-name') as HTMLInputElement;
    nameInput.value = '富邦證券';
    nameInput.dispatchEvent(new Event('input'));
    (container.querySelector('[data-testid="btn-confirm-add-account"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('富邦證券')));

    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#entry-account')));
    const accSel = container.querySelector('#entry-account') as HTMLSelectElement;
    const opt = Array.from(accSel.options).find((o) => o.textContent?.includes('富邦證券'))!;
    accSel.value = opt.value;
    accSel.dispatchEvent(new Event('change'));
    await waitFor(() => Boolean(container.querySelector('#inv-symbol')));

    const clickCat = async (name: string) => {
      const btn = Array.from(container.querySelectorAll('[aria-label="分類選擇"] button')).find(
        (b) => b.textContent?.trim() === name,
      ) as HTMLButtonElement;
      btn.click();
      await nextTick();
    };

    await clickCat('新股申購');
    expect((container.querySelector('#inv-fee') as HTMLInputElement).value).not.toBe('70');
    await clickCat('買入證券');

    const setVal = (sel: string, v: string) => {
      const el = container.querySelector(sel) as HTMLInputElement;
      el.value = v;
      el.dispatchEvent(new Event('input'));
    };
    setVal('#inv-symbol', '2330');
    setVal('#inv-qty', '50');
    setVal('#inv-price', '100');
    (container.querySelector('[data-testid="btn-save-entry"]') as HTMLButtonElement).click();
    await waitFor(() => Boolean(container.textContent?.includes('2330')));

    clickNavTab(container, '記帳');
    await waitFor(() => Boolean(container.querySelector('#tab-income')));
    (container.querySelector('#tab-income') as HTMLButtonElement).click();
    await nextTick();
    const accSel2 = container.querySelector('#entry-account') as HTMLSelectElement;
    accSel2.value = opt.value;
    accSel2.dispatchEvent(new Event('change'));
    await nextTick();
    const activeCat = container.querySelector('[aria-label="分類選擇"] button.bg-primary-600');
    expect(activeCat?.textContent?.trim()).toBeTruthy();

    await clickCat('賣出證券');
    await waitFor(() => Boolean(container.querySelector('#inv-symbol')));
    setVal('#inv-symbol', '2330');
    await nextTick();
    const modeSel = container.querySelector('select[aria-label="沖銷方式"]') as HTMLSelectElement;
    modeSel.value = 'manual';
    modeSel.dispatchEvent(new Event('change'));
    await waitFor(() => Boolean(container.querySelector('[data-testid="manual-lot-panel"]')));
    expect(container.querySelector('[data-testid="manual-lot-panel"]')?.textContent).toContain('剩 50股');
  });
});
