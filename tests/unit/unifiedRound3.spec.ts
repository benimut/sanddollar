import { createApp, nextTick } from 'vue';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  unifiedRepository,
  DEFAULT_DAILY_ACCOUNT_ID,
  UnifiedReportView,
} from '@/features/unified-shell';
import {
  createSettingsCategory,
  loadSettingsCategories,
  preferSettingsCategory,
  removeSettingsCategory,
} from '@/features/unified-shell/settingsOwner';

describe('統一介面第三輪人工審閱修正', () => {
  beforeEach(async () => {
    await unifiedRepository.clearAllData();
  });

  it('預設台幣日常帳戶可修改名稱與起始餘額且幣別維持台幣', async () => {
    await unifiedRepository.updateAccount({
      id: DEFAULT_DAILY_ACCOUNT_ID,
      name: '我的錢包',
      initialBalance: 1234,
      initialDate: '2026-02-01',
      note: '備註',
    });
    const accounts = await unifiedRepository.listAccounts();
    const daily = accounts.find((a) => a.id === DEFAULT_DAILY_ACCOUNT_ID)!;
    expect(daily.name).toBe('我的錢包');
    expect(daily.initialBalance).toBe(1234);
    expect(daily.currency).toBe('TWD');
    expect(daily.canDelete).toBe(false);
    expect(accounts.filter((a) => a.id === DEFAULT_DAILY_ACCOUNT_ID)).toHaveLength(1);
  });

  it('日常支出金額可為負、零與小數', async () => {
    const base = {
      accountId: DEFAULT_DAILY_ACCOUNT_ID,
      type: 'expense' as const,
      category: '餐',
      date: '2026-03-01',
      settlementStatus: 'settled' as const,
    };
    for (const amount of [-50, 0, 12.5]) {
      await unifiedRepository.saveTransaction({ ...base, amount, merchant: '店' });
    }
    const txs = await unifiedRepository.listTransactions();
    expect(txs.map((t) => t.amount).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([-50, 0, 12.5]);
  });

  it('分類管理的支出與收入完全隔離，同名、常用偏好與刪除互不影響', async () => {
    await createSettingsCategory('餐飲', 'expense');
    await createSettingsCategory('交通', 'expense');
    await createSettingsCategory('薪資', 'income');
    await createSettingsCategory('餐飲', 'income');

    const expCats = await loadSettingsCategories('expense');
    const incCats = await loadSettingsCategories('income');
    expect(expCats.map((c) => c.name).sort()).toEqual(['交通', '餐飲']);
    expect(incCats.map((c) => c.name).sort()).toEqual(['薪資', '餐飲']);

    const incSalary = incCats.find((c) => c.name === '薪資')!;
    const expTraffic = expCats.find((c) => c.name === '交通')!;
    await preferSettingsCategory(incSalary.id!);
    await preferSettingsCategory(expTraffic.id!);

    const expAfterPref = await loadSettingsCategories('expense');
    const incAfterPref = await loadSettingsCategories('income');
    expect(expAfterPref.find((c) => c.isPreferred)?.name).toBe('交通');
    expect(incAfterPref.find((c) => c.isPreferred)?.name).toBe('薪資');

    const expFood = expAfterPref.find((c) => c.name === '餐飲')!;
    await removeSettingsCategory(expFood.id!);
    expect((await loadSettingsCategories('expense')).map((c) => c.name)).toEqual(['交通']);
    expect((await loadSettingsCategories('income')).map((c) => c.name).sort()).toEqual(['薪資', '餐飲']);
  });

  it('買入 2330.TW 後賣出 2330 指定批次可正確對應並扣減批次餘額', async () => {
    const acc = await unifiedRepository.createAccount({
      name: '元大證券',
      kind: 'investment',
      currency: 'TWD',
      initialBalance: 100000,
    });
    const buyTx = await unifiedRepository.saveTransaction({
      accountId: acc.id,
      type: 'expense',
      category: '買入證券',
      date: '2026-03-01',
      amount: 50000,
      symbol: '2330.TW',
      assetName: '台積電',
      quantity: 50,
      unitPrice: 1000,
      fee: 0,
      settlementStatus: 'settled',
    });

    const holdingsBefore = await unifiedRepository.listHoldings();
    const hBefore = holdingsBefore.find((h) => h.accountId === acc.id)!;
    expect(hBefore.lots).toHaveLength(1);
    expect(hBefore.lots[0].id).toBe(buyTx.id);
    expect(hBefore.lots[0].remainingQuantity).toBe(50);

    await unifiedRepository.saveTransaction({
      accountId: acc.id,
      type: 'income',
      category: '賣出證券',
      date: '2026-03-10',
      amount: 22000,
      symbol: '2330',
      assetName: '台積電',
      quantity: 20,
      unitPrice: 1100,
      fee: 0,
      tax: 0,
      allocationMode: 'manual',
      lotAllocations: [{ lotId: buyTx.id, quantity: 20 }],
      settlementStatus: 'settled',
    });

    const holdingsAfter = await unifiedRepository.listHoldings();
    const hAfter = holdingsAfter.find((h) => h.accountId === acc.id)!;
    expect(hAfter.quantity).toBe(30);
    expect(hAfter.lots[0].remainingQuantity).toBe(30);
  });

  it('報表選單一無匯率外幣帳戶時以原幣顯示，選全部時因缺匯率提示無法計算', async () => {
    await unifiedRepository.saveCurrency({ code: 'JPY', label: '日圓', symbol: '¥' });
    const jpyAcc = await unifiedRepository.createAccount({
      name: '日幣現金',
      kind: 'daily',
      currency: 'JPY',
      initialBalance: 10000,
    });
    const today = new Date().toISOString().slice(0, 10);
    await unifiedRepository.saveTransaction({
      accountId: jpyAcc.id,
      type: 'expense',
      category: '餐飲',
      date: today,
      amount: 1500,
      merchant: '拉麵店',
      settlementStatus: 'settled',
    });

    const [accounts, currencies, transactions, holdings] = await Promise.all([
      unifiedRepository.listAccounts(),
      unifiedRepository.listCurrencies(),
      unifiedRepository.listTransactions(),
      unifiedRepository.listHoldings(),
    ]);

    const mountReport = (selectedAccountId: string) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const app = createApp(UnifiedReportView, {
        subTab: 'daily',
        selectedAccountId,
        accounts,
        currencies,
        transactions,
        holdings,
        repository: unifiedRepository,
      });
      app.mount(container);
      return {
        container,
        unmount: () => {
          app.unmount();
          container.remove();
        },
      };
    };

    const single = mountReport(jpyAcc.id);
    await nextTick();
    await new Promise((r) => setTimeout(r, 30));
    expect(single.container.querySelector('[data-testid="report-fx-error"]')).toBeNull();
    expect(single.container.querySelector('[data-testid="report-expense"]')?.textContent?.trim()).toBe('¥1,500');
    single.unmount();

    const all = mountReport('all');
    await nextTick();
    await new Promise((r) => setTimeout(r, 30));
    expect(all.container.querySelector('[data-testid="report-fx-error"]')).not.toBeNull();
    all.unmount();
  });

  it('問題回報與匯入交易明細彈窗已套用極簡留白與海砂深青樣式（無舊版 teal 標題列）', async () => {
    const [{ BugReportModal }, { InvestmentImportWizardModal }] = await Promise.all([
      import('@/features/daily-settings'),
      import('@/features/investment-import'),
    ]);

    const mountModal = (Comp: unknown, props: Record<string, unknown>) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const app = createApp(Comp as never, props);
      app.mount(container);
      return {
        container,
        unmount: () => {
          app.unmount();
          container.remove();
        },
      };
    };

    const bug = mountModal(BugReportModal, { isOpen: true });
    await nextTick();
    expect(bug.container.innerHTML).not.toContain('bg-teal-');
    expect(bug.container.innerHTML).toContain('border-sand-border');
    expect(bug.container.innerHTML).toContain('bg-primary-600');
    bug.unmount();

    const imp = mountModal(InvestmentImportWizardModal, { isOpen: true });
    await nextTick();
    expect(imp.container.innerHTML).not.toContain('bg-teal-');
    expect(imp.container.innerHTML).toContain('border-sand-border');
    expect(imp.container.innerHTML).toContain('bg-primary-600');
    imp.unmount();

    const [{ default: SelectModal }, { PriceHistoryModal }, { SymbolSearchInput, MarketPriceExplorer }] =
      await Promise.all([
        import('@/shared/ui/SelectModal.vue'),
        import('@/features/daily-ledger'),
        import('@/features/investment-market'),
      ]);

    const sel = mountModal(SelectModal, { isOpen: true, title: '選店家', items: [{ name: '咖啡店' }] });
    await nextTick();
    expect(sel.container.innerHTML).not.toContain('bg-teal-');
    expect(sel.container.innerHTML).toContain('border-sand-border');
    sel.unmount();

    const ph = mountModal(PriceHistoryModal, {
      isOpen: true,
      expenses: [],
      initialMerchant: '',
      initialProductName: '',
    });
    await nextTick();
    expect(ph.container.innerHTML).not.toContain('bg-teal-');
    expect(ph.container.innerHTML).toContain('border-sand-border');
    ph.unmount();

    const sym = mountModal(SymbolSearchInput, { modelValue: '' });
    await nextTick();
    expect(sym.container.innerHTML).not.toContain('ring-teal-');
    expect(sym.container.innerHTML).toContain('border-sand-border');
    sym.unmount();

    const mkt = mountModal(MarketPriceExplorer, {});
    await nextTick();
    expect(mkt.container.innerHTML).not.toContain('bg-cyan-');
    expect(mkt.container.innerHTML).not.toContain('bg-sky-');
    expect(mkt.container.innerHTML).toContain('border-sand-border');
    mkt.unmount();

    const [{ InvoiceScannerModal }, { default: ReceiptCropper }] = await Promise.all([
      import('@/features/invoice-scanner'),
      import('@/features/invoice-scanner/ReceiptCropper.vue'),
    ]);

    const invScan = mountModal(InvoiceScannerModal, {});
    await nextTick();
    expect(invScan.container.innerHTML).not.toContain('bg-teal-');
    expect(invScan.container.innerHTML).not.toContain('✨');
    expect(invScan.container.innerHTML).not.toContain('📷');
    expect(invScan.container.innerHTML).toContain('border-sand-border');
    invScan.unmount();

    const cropper = mountModal(ReceiptCropper, {
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      isSubmitting: false,
    });
    await nextTick();
    expect(cropper.container.innerHTML).not.toContain('bg-teal-');
    expect(cropper.container.innerHTML).not.toContain('border-teal-');
    expect(cropper.container.innerHTML).toContain('bg-primary-600');
    cropper.unmount();
  });
});
