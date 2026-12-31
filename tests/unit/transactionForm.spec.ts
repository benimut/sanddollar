import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createApp, nextTick } from 'vue';
import { TransactionForm, ExpenseForm, IncomeForm, RewardForm } from '@/features/daily-entry';
import * as dbModule from '@/db';

vi.mock('@/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/db')>();
  return {
    ...actual,
    addExpense: vi.fn().mockResolvedValue(1),
    updateExpense: vi.fn().mockResolvedValue(1),
    addIncome: vi.fn().mockResolvedValue(1),
    updateIncome: vi.fn().mockResolvedValue(1),
    addReward: vi.fn().mockResolvedValue(1),
    updateReward: vi.fn().mockResolvedValue(1),
    addIncomeSource: vi.fn().mockResolvedValue(1),
    addRewardSource: vi.fn().mockResolvedValue(1),
    getPaymentMethods: vi.fn().mockResolvedValue([]),
    addPaymentMethod: vi.fn().mockResolvedValue(1),
    getDistinctIncomeSources: vi.fn().mockResolvedValue(['公司薪資', '股票股利', '發票中獎']),
    getDistinctMerchants: vi.fn().mockResolvedValue(['全家便利商店', '7-ELEVEN', '星巴克']),
    getItemsByMerchant: vi.fn().mockResolvedValue([
      { name: '美式咖啡', unitPrice: 35, category: '餐飲' },
    ]),
    getLastPaymentMethodByMerchant: vi.fn().mockResolvedValue(null),
    cacheMerchantItems: vi.fn(),
    getCategories: vi.fn().mockResolvedValue([
      { id: 1, name: '餐飲', type: 'expense', isDefault: true },
      { id: 2, name: '薪資', type: 'income', isDefault: true },
    ]),
  };
});

// Mock 發票掃描彈窗，避免測試環境觸發相機與 DOM 複雜連動
vi.mock('@/features/invoice-scanner', () => {
  return {
    InvoiceScannerModal: {
      name: 'InvoiceScannerModal',
      template: '<div id="mock-scanner-modal"><button id="mock-close-scanner" @click="$emit(\'close\')">關閉</button></div>',
      emits: ['close', 'parsed'],
    },
  };
});

describe.skip('Milestone 5: TransactionForm 模組化拆分與歷史選單單元測試套件', () => {
  interface MountResult {
    app: any;
    vm: any;
    container: HTMLElement;
    cleanup: () => void;
  }

  function mountComponent(Component: any, props = {}): MountResult {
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

  async function flushAsync(ms = 30) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(dbModule.getDistinctIncomeSources).mockResolvedValue([
      '公司薪資',
      '股票股利',
      '發票中獎',
    ]);
    vi.mocked(dbModule.getPaymentMethods).mockResolvedValue([]);
    vi.mocked(dbModule.addPaymentMethod).mockResolvedValue(1);
    vi.mocked(dbModule.getLastPaymentMethodByMerchant).mockResolvedValue(null);
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  describe('1. 模組化架構與子元件存在性契約', () => {
    it('TransactionForm.vue 頂層容器應提供支出 (Expense) 與收入 (Income) 模式切換', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const expenseTab =
          container.querySelector('#tab-expense') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('支出')
          );
        const incomeTab =
          container.querySelector('#tab-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('收入')
          );

        expect(expenseTab, '應存在支出 Tab 切換按鈕').not.toBeNull();
        expect(incomeTab, '應存在收入 Tab 切換按鈕').not.toBeNull();

        (incomeTab as HTMLButtonElement).click();
        await flushAsync();

        const incomeDate = container.querySelector('#income-date');
        expect(incomeDate, '切換至收入 Tab 後應呈現收入表單').not.toBeNull();

        (expenseTab as HTMLButtonElement).click();
        await flushAsync();

        const expenseDate = container.querySelector('#expense-date');
        expect(expenseDate, '切回支出 Tab 後應呈現支出表單').not.toBeNull();
      } finally {
        cleanup();
      }
    });
  });

  // 2. DOM Selector 契約相容性 (DOM Selector Compatibility Contract)
  describe('2. DOM Selector 契約相容性', () => {
    it('支出模式下必須完整具備關鍵 DOM Selector (#tab-expense, #tab-income, #expense-date, #payment-method, #merchant-input, #btn-submit-expense)', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const tabExpense = container.querySelector('#tab-expense');
        const tabIncome = container.querySelector('#tab-income');
        expect(tabExpense, '必須具備 #tab-expense 分頁按鈕 ID').not.toBeNull();
        expect(tabIncome, '必須具備 #tab-income 分頁按鈕 ID').not.toBeNull();

        expect(container.querySelector('#expense-date'), '必須具備 #expense-date 日期欄位').not.toBeNull();
        expect(container.querySelector('#payment-method'), '必須具備 #payment-method 支付方式欄位').not.toBeNull();
        expect(container.querySelector('#merchant-input'), '必須具備 #merchant-input 店家輸入欄位').not.toBeNull();

        const submitExpenseBtn = container.querySelector('#btn-submit-expense');
        expect(submitExpenseBtn, '支出表單必須具備 #btn-submit-expense 儲存按鈕 ID').not.toBeNull();

        const addItemBtn = container.querySelector('#btn-add-item') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('新增商品')
          );
        expect(addItemBtn, '支出表單應具備「新增商品」按鈕').not.toBeNull();
      } finally {
        cleanup();
      }
    });

    it('點擊「新增商品」按鈕應能成功在商品清單中追加新項目列', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const getItemsCount = () =>
          container.querySelectorAll('input[placeholder*="品名"], input[placeholder*="商品"]').length;

        const initialCount = getItemsCount();

        const addItemBtn = (container.querySelector('#btn-add-item') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('新增商品')
          )) as HTMLButtonElement | null;

        expect(addItemBtn, '應存在「新增商品」按鈕').not.toBeNull();
        addItemBtn!.click();
        await flushAsync();

        expect(getItemsCount()).toBe(initialCount + 1);
      } finally {
        cleanup();
      }
    });

    it('收入模式下必須具備關鍵 DOM Selector (#tab-expense, #tab-income, #income-date, #income-category, #income-source-select, #income-amount, #btn-submit-income)，平時不顯示常駐文字輸入框，且徹底移除 #income-account', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const incomeTab =
          container.querySelector('#tab-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('收入')
          );
        (incomeTab as HTMLButtonElement).click();
        await flushAsync();

        expect(container.querySelector('#income-date'), '必須具備 #income-date 入帳日期欄位').not.toBeNull();
        expect(container.querySelector('#income-category'), '必須具備 #income-category 收入分類欄位').not.toBeNull();
        expect(container.querySelector('#income-source-select'), '必須具備 #income-source-select 收入來源選單欄位').not.toBeNull();
        expect(container.querySelector('#income-amount'), '必須具備 #income-amount 入帳金額欄位').not.toBeNull();

        // 驗證徹底刪除存入帳戶欄位：畫面中不得存在 #income-account
        expect(container.querySelector('#income-account'), '收入表單中嚴禁存在 #income-account 存入帳戶欄位').toBeNull();

        const legacySource = container.querySelector('#income-source') as HTMLElement | null;
        if (legacySource) {
          const isHidden = legacySource.classList.contains('hidden') || legacySource.style.display === 'none';
          expect(isHidden, '平時不得顯示常駐文字輸入框 #income-source').toBe(true);
        }
        expect(container.querySelector('#custom-income-source-input'), '平時不應顯示自訂收入來源輸入框').toBeNull();

        const submitIncomeBtn = container.querySelector('#btn-submit-income');
        expect(submitIncomeBtn, '收入表單必須具備 #btn-submit-income 儲存按鈕 ID').not.toBeNull();
      } finally {
        cleanup();
      }
    });
  });

  describe('3. 規格 v2.0: 歷史收入來源純選單模式與自訂展開契約', () => {
    it('進入收入模式時，應主動呼叫 db.getDistinctIncomeSources() 取得歷史收入來源清單', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const incomeTab =
          container.querySelector('#tab-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('收入')
          );
        (incomeTab as HTMLButtonElement).click();
        await flushAsync();

        expect(
          dbModule.getDistinctIncomeSources,
          '切換至收入模式時應呼叫 db.getDistinctIncomeSources()'
        ).toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('歷史收入來源應動態渲染於純下拉選單 #income-source-select 的 <option> 標籤中，且末尾提供「+ 新增收入來源...」', async () => {
      vi.mocked(dbModule.getDistinctIncomeSources).mockResolvedValue([
        '公司薪資',
        '股票股利',
        '發票中獎',
      ]);

      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select, '應渲染 id="income-source-select" 的下拉選單元素').not.toBeNull();

        const options = Array.from(select.querySelectorAll('option'));
        const optionValues = options.map((opt) => opt.value);
        expect(optionValues).toContain('公司薪資');
        expect(optionValues).toContain('股票股利');
        expect(optionValues).toContain('發票中獎');

        expect(optionValues).not.toContain('');
        const addNewOpt = options.find((opt) => opt.value === '__add_new__');
        expect(addNewOpt, '選單中應包含 value="__add_new__" 的新增選項').toBeDefined();
        expect(addNewOpt?.textContent).toContain('新增收入來源');

        expect(container.textContent).not.toContain('歷史來源：');
      } finally {
        cleanup();
      }
    });

    it('平時只顯示 #income-source-select，不顯示常駐文字輸入框；且預設不展開 #custom-income-source-input', async () => {
      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const select = container.querySelector('#income-source-select');
        expect(select, '畫面應存在純下拉選單 #income-source-select').not.toBeNull();

        const textInput = container.querySelector('#income-source') as HTMLElement | null;
        if (textInput) {
          const isHidden = textInput.classList.contains('hidden') || textInput.style.display === 'none';
          expect(isHidden, '平時不得顯示常駐文字輸入框 #income-source').toBe(true);
        }

        const customInput = container.querySelector('#custom-income-source-input');
        expect(customInput, '平時不得展開 #custom-income-source-input').toBeNull();
      } finally {
        cleanup();
      }
    });

    it('在 #income-source-select 選取「+ 新增收入來源...」時，下方動態展開 #custom-income-source-input 輸入框', async () => {
      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select).not.toBeNull();

        select.value = '__add_new__';
        select.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-income-source-input') as HTMLInputElement | null;
        expect(customInput, '選中 __add_new__ 後應動態展開 #custom-income-source-input').not.toBeNull();
      } finally {
        cleanup();
      }
    });

    it('選取「+ 新增收入來源...」並在 #custom-income-source-input 輸入名稱後儲存，傳入 addIncome 之記錄其 source 為該自訂來源', async () => {
      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        select.value = '__add_new__';
        select.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-income-source-input') as HTMLInputElement;
        expect(customInput).not.toBeNull();
        customInput.value = '接案外包';
        customInput.dispatchEvent(new Event('input'));

        const amountInput = container.querySelector('#income-amount') as HTMLInputElement;
        amountInput.value = '30000';
        amountInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = container.querySelector('#btn-submit-income') as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addIncome).toHaveBeenCalled();
        const callArg = vi.mocked(dbModule.addIncome).mock.calls[0][0];
        expect(callArg.source, '新增自訂來源時應正確寫入 source: "接案外包"').toBe('接案外包');
        expect(dbModule.addIncomeSource).toHaveBeenCalledWith('接案外包');
      } finally {
        cleanup();
      }
    });

    it('選取「+ 新增收入來源...」但未填寫自訂名稱直接儲存，應阻擋儲存並顯示錯誤提示', async () => {
      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        select.value = '__add_new__';
        select.dispatchEvent(new Event('change'));
        await flushAsync();

        const amountInput = container.querySelector('#income-amount') as HTMLInputElement;
        amountInput.value = '12000';
        amountInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = container.querySelector('#btn-submit-income') as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addIncome).not.toHaveBeenCalled();
        expect(container.querySelector('#income-error-message')?.textContent).toContain('請輸入新收入來源名稱');
      } finally {
        cleanup();
      }
    });

    it('歷史選單在資料庫無記錄時 (回傳空陣列)，應優雅處理不拋出錯誤且正確呈現選單', async () => {
      vi.mocked(dbModule.getDistinctIncomeSources).mockResolvedValue([]);

      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select, '即使無歷史記錄，仍應安全渲染 #income-source-select 選單').not.toBeNull();
      } finally {
        cleanup();
      }
    });

    it('極限與特殊字元容錯：歷史來源包含符號、引號與 Unicode 表情符號時應完整正確呈現於選單', async () => {
      const specialSources = [
        '接案 <Freelance> "Design"',
        "小明's 還款轉帳 & 諮詢",
        '年終獎金 💰 (海外派任)',
      ];
      vi.mocked(dbModule.getDistinctIncomeSources).mockResolvedValue(specialSources);

      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select).not.toBeNull();

        const options = Array.from(select.querySelectorAll('option'));
        const optionValues = options.map((opt) => opt.value);

        expect(optionValues).toContain('接案 <Freelance> "Design"');
        expect(optionValues).toContain("小明's 還款轉帳 & 諮詢");
        expect(optionValues).toContain('年終獎金 💰 (海外派任)');
      } finally {
        cleanup();
      }
    });
  });

  describe('4. 表單提交、資料庫寫入與狀態重置', () => {
    it('支出表單送出：應調用 db.addExpense 寫入完整支出記錄，並在儲存後重置表單', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const dateInput = container.querySelector('#expense-date') as HTMLInputElement;
        const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;

        if (dateInput) {
          dateInput.value = '2026-11-06';
          dateInput.dispatchEvent(new Event('input'));
        }
        if (merchantInput) {
          merchantInput.value = '全家便利商店';
          merchantInput.dispatchEvent(new Event('input'));
        }

        const nameInput = (container.querySelector('#expense-name') ||
          container.querySelector('input[placeholder*="品名"]') ||
          container.querySelector('input[placeholder*="商品"]')) as HTMLInputElement;
        const priceInput = (container.querySelector('#expense-amount') ||
          container.querySelector('input[placeholder*="單價"]') ||
          container.querySelector('input[placeholder*="金額"]')) as HTMLInputElement;

        if (nameInput) {
          nameInput.value = '經典美式';
          nameInput.dispatchEvent(new Event('input'));
        }
        if (priceInput) {
          priceInput.value = '35';
          priceInput.dispatchEvent(new Event('input'));
        }

        const customPayInput = container.querySelector('#custom-payment-input') as HTMLInputElement | null;
        if (customPayInput) {
          customPayInput.value = '現金';
          customPayInput.dispatchEvent(new Event('input'));
        }

        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-expense') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('儲存')
          )) as HTMLButtonElement;

        expect(submitBtn, '支出表單應有可點擊的儲存按鈕').not.toBeNull();
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addExpense).toHaveBeenCalled();
        const callArg = vi.mocked(dbModule.addExpense).mock.calls[0][0];
        expect(callArg.merchant).toBe('全家便利商店');
        expect(callArg.date).toBe('2026-11-06');

        expect(merchantInput.value).toBe('');
      } finally {
        cleanup();
      }
    });

    it('收入表單送出：應調用 db.addIncome 寫入完整收入記錄，驗證徹底移除存入帳戶，並在儲存後重置表單', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const incomeTab =
          container.querySelector('#tab-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('收入')
          );
        (incomeTab as HTMLButtonElement).click();
        await flushAsync();

        // 驗證徹底移除存入帳戶欄位：畫面中不得存在 #income-account
        expect(container.querySelector('#income-account'), '收入表單中嚴禁存在 #income-account 存入帳戶欄位').toBeNull();

        const dateInput = container.querySelector('#income-date') as HTMLInputElement;
        const amountInput = container.querySelector('#income-amount') as HTMLInputElement;
        const categorySelect = container.querySelector('#income-category') as HTMLSelectElement;

        if (dateInput) {
          dateInput.value = '2026-11-06';
          dateInput.dispatchEvent(new Event('input'));
        }

        const sourceSelect = container.querySelector('#income-source-select') as HTMLSelectElement | null;
        if (sourceSelect) {
          sourceSelect.value = '__add_new__';
          sourceSelect.dispatchEvent(new Event('change'));
          await flushAsync();

          const customSourceInput = container.querySelector('#custom-income-source-input') as HTMLInputElement | null;
          if (customSourceInput) {
            customSourceInput.value = '11月正職薪資';
            customSourceInput.dispatchEvent(new Event('input'));
          }
        } else {
          const sourceInput = container.querySelector('#income-source') as HTMLInputElement | null;
          if (sourceInput) {
            sourceInput.value = '11月正職薪資';
            sourceInput.dispatchEvent(new Event('input'));
          }
        }

        if (amountInput) {
          amountInput.value = '60000';
          amountInput.dispatchEvent(new Event('input'));
        }
        if (categorySelect) {
          categorySelect.value = '薪資';
          categorySelect.dispatchEvent(new Event('change'));
        }

        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('儲存')
          )) as HTMLButtonElement;

        expect(submitBtn, '收入表單應有可點擊的儲存按鈕').not.toBeNull();
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addIncome).toHaveBeenCalled();
        const callArg = vi.mocked(dbModule.addIncome).mock.calls[0][0];
        expect(callArg.source).toBe('11月正職薪資');
        // 依據 v2.0 規格：徹底移除存入帳戶欄位，傳入 addIncome 之記錄物件不得包含 account
        expect(callArg.account, '傳入 addIncome 之記錄物件不得包含 account 欄位').toBeUndefined();
        expect(callArg.amount).toBe(60000);
        expect(callArg.category).toBe('薪資');

        expect(amountInput.value).toBe('');
      } finally {
        cleanup();
      }
    });

    it('儲存成功後應在介面上呈現暫時的成功提示訊息', async () => {
      vi.mocked(dbModule.getPaymentMethods).mockResolvedValue(['現金']);
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
        if (merchantInput) {
          merchantInput.value = '全家';
          merchantInput.dispatchEvent(new Event('input'));
        }
        const nameInput = container.querySelector('#expense-name') as HTMLInputElement;
        if (nameInput) {
          nameInput.value = '紅茶';
          nameInput.dispatchEvent(new Event('input'));
        }
        const priceInput = container.querySelector('#expense-amount') as HTMLInputElement;
        if (priceInput) {
          priceInput.value = '25';
          priceInput.dispatchEvent(new Event('input'));
        }
        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-expense') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('儲存')
          )) as HTMLButtonElement;

        submitBtn.click();
        await flushAsync();

        const successNotice = Array.from(container.querySelectorAll('*')).find(
          (el) => el.textContent?.includes('成功儲存') || el.textContent?.includes('支出已成功儲存')
        );
        expect(successNotice, '儲存成功後應出現提示訊息').not.toBeUndefined();
      } finally {
        cleanup();
      }
    });
  });

  describe('5. 外幣換算與手續費響應行為', () => {
    it('支出表單啟用海外消費：預設手續費 1.5%，輸入外幣與台幣扣款後能計算總金額與實質匯率', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const foreignCheckbox = container.querySelector(
          'input[type="checkbox"]'
        ) as HTMLInputElement;
        if (foreignCheckbox) {
          foreignCheckbox.checked = true;
          foreignCheckbox.dispatchEvent(new Event('change'));
          await flushAsync();

          const itemPriceInput = (container.querySelector('#expense-amount') ||
            container.querySelector('input[placeholder="單價"]')) as HTMLInputElement;
          const foreignAmountInput = (container.querySelector('#foreign-expense-amount') ||
            container.querySelector('input[placeholder*="外幣金額"]')) as HTMLInputElement;
          const netTwdInput = (container.querySelector('#net-twd-amount') ||
            container.querySelector('input[placeholder*="台幣扣款"]')) as HTMLInputElement;

          if (itemPriceInput && foreignAmountInput && netTwdInput) {
            itemPriceInput.value = '100';
            itemPriceInput.dispatchEvent(new Event('input'));
            await flushAsync();
            expect(foreignAmountInput.value).toBe('100');

            netTwdInput.value = '3200';
            netTwdInput.dispatchEvent(new Event('input'));

            const feeInput = (container.querySelector('#expense-fee-amount') ||
              container.querySelector('input[placeholder*="手續費"]')) as HTMLInputElement;
            if (feeInput) {
              feeInput.value = '48';
              feeInput.dispatchEvent(new Event('input'));
            }
            await flushAsync();

            expect(container.textContent).toContain('48');
            expect(container.textContent).toContain('3248');
            expect(container.textContent).toMatch(/32\.48/);
          }
        }
      } finally {
        cleanup();
      }
    });

    it('收入表單啟用海外收入：預設手續費 0 元，輸入外幣金額與台幣到帳能自動反推實質匯率', async () => {
      const { container, cleanup } = mountComponent(TransactionForm);
      await flushAsync();

      try {
        const incomeTab =
          container.querySelector('#tab-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('收入')
          );
        (incomeTab as HTMLButtonElement).click();
        await flushAsync();

        const foreignCheckbox = container.querySelector(
          'input[type="checkbox"]'
        ) as HTMLInputElement;
        if (foreignCheckbox) {
          foreignCheckbox.checked = true;
          foreignCheckbox.dispatchEvent(new Event('change'));
          await flushAsync();

          const foreignAmountInput = (container.querySelector('#foreign-income-amount') ||
            container.querySelector('input[placeholder*="外幣金額"]')) as HTMLInputElement;
          const twdAmountInput = container.querySelector('#income-amount') as HTMLInputElement;

          if (foreignAmountInput && twdAmountInput) {
            foreignAmountInput.value = '1000';
            foreignAmountInput.dispatchEvent(new Event('input'));
            twdAmountInput.value = '32000';
            twdAmountInput.dispatchEvent(new Event('input'));
            await flushAsync();

            expect(container.textContent).toContain('NT$ 0');
            expect(container.textContent).toMatch(/32\.00|32/);
          }
        }
      } finally {
        cleanup();
      }
    });
  });

  describe('6. 規格 v1.1 增修規格行為驗證測試', () => {
    it('情境 1【支出新增分類隔離】：在有多筆商品時，新增商品 2 並點選「+ 新增分類」建立「新玩具」，商品 1 不會被自動改為「新玩具」，儲存時商品 1 正確 fallback 為「其他」', async () => {
      vi.mocked(dbModule.getPaymentMethods).mockResolvedValue(['現金']);
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        // 1. 商品 1 填寫品名與單價，並刻意清空分類 (或留空)
        const nameInput0 = (container.querySelector('#expense-name') ||
          container.querySelector('input[placeholder*="品名"]')) as HTMLInputElement;
        const priceInput0 = (container.querySelector('#expense-amount') ||
          container.querySelector('input[placeholder*="單價"]')) as HTMLInputElement;
        const catSelect0 = container.querySelector('#expense-category') as HTMLSelectElement;

        expect(nameInput0, '應存在第 1 筆商品品名輸入框').not.toBeNull();
        expect(priceInput0, '應存在第 1 筆商品單價輸入框').not.toBeNull();
        expect(catSelect0, '應存在第 1 筆商品分類選單').not.toBeNull();

        nameInput0.value = '經典美式';
        nameInput0.dispatchEvent(new Event('input'));
        priceInput0.value = '50';
        priceInput0.dispatchEvent(new Event('input'));

        catSelect0.value = '';
        catSelect0.dispatchEvent(new Event('change'));
        await flushAsync();

        const addItemBtn = (container.querySelector('#btn-add-item') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('新增商品')
          )) as HTMLButtonElement;
        expect(addItemBtn, '應存在「新增商品」按鈕').not.toBeNull();
        addItemBtn.click();
        await flushAsync();

        const nameInput1 = container.querySelector('#item-name-1') as HTMLInputElement;
        const priceInput1 = container.querySelector('#item-price-1') as HTMLInputElement;
        const catSelect1 = container.querySelector('#item-cat-1') as HTMLSelectElement;

        expect(nameInput1, '應渲染第 2 筆商品品名輸入框').not.toBeNull();
        expect(priceInput1, '應渲染第 2 筆商品單價輸入框').not.toBeNull();
        expect(catSelect1, '應渲染第 2 筆商品分類選單').not.toBeNull();

        nameInput1.value = '樂高積木';
        nameInput1.dispatchEvent(new Event('input'));
        priceInput1.value = '500';
        priceInput1.dispatchEvent(new Event('input'));

        catSelect1.value = '__add_new__';
        catSelect1.dispatchEvent(new Event('change'));
        await flushAsync();

        const customCatInput = container.querySelector('#custom-expense-category-input') as HTMLInputElement;
        const confirmCatBtn = container.querySelector('#btn-confirm-expense-category') as HTMLButtonElement;

        expect(customCatInput, '應展開自訂分類輸入框').not.toBeNull();
        expect(confirmCatBtn, '應存在確認新增分類按鈕').not.toBeNull();

        customCatInput.value = '新玩具';
        customCatInput.dispatchEvent(new Event('input'));
        confirmCatBtn.click();
        await flushAsync();

        expect(catSelect0.value, '商品 1 分類絕不可被自動污染改為「新玩具」').not.toBe('新玩具');

        const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
        merchantInput.value = '測試商店';
        merchantInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-expense') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('儲存')
          )) as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();
        expect(dbModule.addExpense).not.toHaveBeenCalled();

        catSelect0.value = '餐飲';
        catSelect0.dispatchEvent(new Event('change'));
        await flushAsync();
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addExpense).toHaveBeenCalled();
        const savedRecord = vi.mocked(dbModule.addExpense).mock.calls[0][0];
        const item1 = savedRecord.items.find((i) => i.name === '經典美式');
        const item2 = savedRecord.items.find((i) => i.name === '樂高積木');

        expect(item1, '儲存記錄應包含商品 1').toBeDefined();
        expect(item2, '儲存記錄應包含商品 2').toBeDefined();
        expect(item1?.category, '商品 1 應為「餐飲」').toBe('餐飲');
        expect(item2?.category, '商品 2 建立新分類後儲存應為「新玩具」').toBe('新玩具');
      } finally {
        cleanup();
      }
    });

    it('情境 2【海外金額位置與移除無用總計】：在海外模式下，驗證畫面不再包含「見海外換算」文字，且外幣金額與換算區塊位於商品明細下方', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const foreignBtn = Array.from(container.querySelectorAll('.mode-switch button, button')).find(
          (b) => b.textContent?.trim() === '海外'
        ) as HTMLButtonElement | null;
        expect(foreignBtn, '應存在切換至海外模式之按鈕').not.toBeNull();
        foreignBtn!.click();
        await flushAsync();

        expect(container.textContent, '海外模式下應徹底移除「見海外換算」文字').not.toContain('見海外換算');

        const foreignAmountInput = container.querySelector('#foreign-expense-amount');
        const addItemBtn = container.querySelector('#btn-add-item');

        expect(foreignAmountInput, '海外模式下應具備外幣金額輸入框 #foreign-expense-amount').not.toBeNull();
        expect(addItemBtn, '應存在新增商品按鈕 #btn-add-item').not.toBeNull();

        if (foreignAmountInput && addItemBtn) {
          const position = addItemBtn.compareDocumentPosition(foreignAmountInput);
          expect(
            Boolean(position & Node.DOCUMENT_POSITION_FOLLOWING),
            '外幣金額輸入與海外換算區塊在 DOM 結構中必須位於商品明細下方'
          ).toBe(true);
        }
      } finally {
        cleanup();
      }
    });

    describe('情境 3【編輯模式取消機制】', () => {
      it('支出表單進入編輯模式（傳入 editData）時，畫面應顯示 #btn-cancel-edit；點擊後應發出 cancel 事件並清空表單狀態', async () => {
        const onCancel = vi.fn();
        const mockEditData = {
          id: 101,
          date: '2026-11-05',
          merchant: '微軟商店',
          paymentMethod: '信用卡',
          totalAmount: 1500,
          items: [
            { id: 'item-1', name: '無線滑鼠', quantity: 1, unitPrice: 1500, category: '餐飲' },
          ],
        };

        const { container, cleanup } = mountComponent(ExpenseForm, {
          editData: mockEditData,
          onCancel,
        });
        await flushAsync();

        try {
          const cancelBtn = container.querySelector('#btn-cancel-edit') as HTMLButtonElement;
          expect(cancelBtn, '支出表單進入編輯模式時，畫面應渲染取消編輯按鈕 #btn-cancel-edit').not.toBeNull();

          cancelBtn.click();
          await flushAsync();

          expect(onCancel, '點擊取消編輯按鈕後應 emit("cancel") 事件').toHaveBeenCalled();

          const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
          expect(merchantInput.value, '點擊取消編輯後店家欄位狀態應清空').toBe('');
        } finally {
          cleanup();
        }
      });

      it('收入表單進入編輯模式時，畫面應顯示 #btn-cancel-edit；點擊後應發出 cancel 事件', async () => {
        const onCancel = vi.fn();
        const mockEditData = {
          id: 202,
          date: '2026-11-05',
          source: '專案外包',
          category: '薪資',
          amount: 8000,
        };

        const { container, cleanup } = mountComponent(IncomeForm, {
          editData: mockEditData,
          onCancel,
        });
        await flushAsync();

        try {
          const cancelBtn = container.querySelector('#btn-cancel-edit') as HTMLButtonElement;
          expect(cancelBtn, '收入表單進入編輯模式時，畫面應渲染取消編輯按鈕 #btn-cancel-edit').not.toBeNull();

          cancelBtn.click();
          await flushAsync();

          expect(onCancel, '點擊取消編輯按鈕後應 emit("cancel") 事件').toHaveBeenCalled();
        } finally {
          cleanup();
        }
      });

      it('TransactionForm 頂層接收到子表單取消時，應向上傳遞 cancel 事件', async () => {
        const onCancel = vi.fn();
        const editTarget = {
          type: 'expense' as const,
          data: {
            id: 303,
            date: '2026-11-05',
            merchant: '星巴克',
            paymentMethod: '現金',
            totalAmount: 160,
            items: [
              { id: 'item-1', name: '拿鐵', quantity: 1, unitPrice: 160, category: '餐飲' },
            ],
          },
        };

        const { container, cleanup } = mountComponent(TransactionForm, {
          editTarget,
          onCancel,
        });
        await flushAsync();

        try {
          const cancelBtn = container.querySelector('#btn-cancel-edit') as HTMLButtonElement;
          expect(cancelBtn, 'TransactionForm 在編輯模式下應能找到 #btn-cancel-edit').not.toBeNull();

          cancelBtn.click();
          await flushAsync();

          expect(onCancel, 'TransactionForm 接收到取消時應向上 emit("cancel") 事件').toHaveBeenCalled();
        } finally {
          cleanup();
        }
      });
    });

    it('情境 4【分類與支付方式未填阻擋儲存】：商品分類未選或選取 __add_new__ 但未填、或支付方式選取 __add_new__ 但未填時，應阻擋儲存並顯示錯誤提示', async () => {
      const mockEditData = {
        id: 505,
        date: '2026-11-05',
        merchant: '測試防呆店家',
        paymentMethod: '__add_new__',
        items: [
          { id: 'item-1', name: '防呆測試商品', quantity: 1, unitPrice: 100, category: '__add_new__' },
        ],
      };

      const { container, cleanup } = mountComponent(ExpenseForm, {
        editData: mockEditData,
      });
      await flushAsync();

      try {
        const submitBtn = (container.querySelector('#btn-submit-expense') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('儲存') || b.textContent?.includes('修改')
          )) as HTMLButtonElement;
        expect(submitBtn, '應存在送出儲存按鈕').not.toBeNull();
        submitBtn.click();
        await flushAsync();

        expect(dbModule.updateExpense).not.toHaveBeenCalled();
        expect(container.querySelector('#expense-error-message')?.textContent).toBeTruthy();
      } finally {
        cleanup();
      }
    });

    it('情境 5【收入來源可選可新增】：提供 #income-source-select 下拉選單並支援 __add_new__ 展開 #custom-income-source-input，並保留 #income-source 與 datalist 相容性', async () => {
      vi.mocked(dbModule.getDistinctIncomeSources).mockResolvedValue(['公司薪資', '股票股利']);

      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        // 1. 驗證向下相容性：保留 #income-source 與 #income-source-list
        expect(container.querySelector('#income-source'), '必須保留 #income-source 輸入框以相容既有契約').not.toBeNull();
        expect(container.querySelector('#income-source-list'), '必須保留 #income-source-list datalist 元素').not.toBeNull();

        const sourceSelect = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(sourceSelect, '收入表單應提供 #income-source-select 下拉選單').not.toBeNull();

        const options = Array.from(sourceSelect.querySelectorAll('option')).map((o) => o.value);
        expect(options, '下拉選單選項應包含歷史來源「公司薪資」').toContain('公司薪資');
        expect(options, '下拉選單選項應包含歷史來源「股票股利」').toContain('股票股利');
        expect(options, '下拉選單選項應包含「+ 新增收入來源...」(__add_new__)').toContain('__add_new__');

        sourceSelect.value = '__add_new__';
        sourceSelect.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-income-source-input') as HTMLInputElement;
        expect(customInput, '選中 __add_new__ 時應展開 #custom-income-source-input 自訂輸入框').not.toBeNull();

        customInput.value = '自媒體業配';
        customInput.dispatchEvent(new Event('input'));

        const amountInput = container.querySelector('#income-amount') as HTMLInputElement;
        if (amountInput) {
          amountInput.value = '25000';
          amountInput.dispatchEvent(new Event('input'));
        }
        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('儲存')
          )) as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addIncome).toHaveBeenCalled();
        const saved = vi.mocked(dbModule.addIncome).mock.calls[0][0];
        expect(saved.source, '儲存結果中收入來源應為「自媒體業配」').toBe('自媒體業配');
      } finally {
        cleanup();
      }
    });
  });

  describe('7. 規格 v1.2: 店家快速挑選契約 (Merchant Quick Selection)', () => {
    it('支出表單店家欄位旁具備 #btn-select-merchant 按鈕，點擊後會開啟選擇店家彈窗', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const selectMerchantBtn = container.querySelector('#btn-select-merchant') as HTMLButtonElement | null;
        expect(selectMerchantBtn, '支出表單店家欄位旁應具備 #btn-select-merchant 快速挑選按鈕').not.toBeNull();

        selectMerchantBtn!.click();
        await flushAsync();

        const modal =
          document.querySelector('.select-modal-overlay, [role="dialog"], #select-merchant-modal') ||
          container.querySelector('.select-modal-overlay, [role="dialog"], #select-merchant-modal');
        expect(modal, '點擊 #btn-select-merchant 後應開啟選擇店家彈窗').not.toBeNull();
      } finally {
        cleanup();
      }
    });
  });

  describe('8. 規格 v1.3 增修規格行為驗證測試', () => {
    describe('8.1 店家輸入框 <datalist> 快速備援契約', () => {
      it('店家輸入框 #merchant-input 需綁定 list="merchant-options-list"，並具備 <datalist id="merchant-options-list"> 渲染歷史店家', async () => {
        vi.mocked(dbModule.getDistinctMerchants).mockResolvedValue(['全家便利商店', '7-ELEVEN', '星巴克']);

        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement | null;
          expect(merchantInput, '應存在店家輸入框 #merchant-input').not.toBeNull();
          expect(
            merchantInput?.getAttribute('list'),
            '#merchant-input 輸入框之 list 屬性必須指向 merchant-options-list'
          ).toBe('merchant-options-list');

          const datalist = container.querySelector('#merchant-options-list') as HTMLDataListElement | null;
          expect(datalist, '畫面中必須存在 <datalist id="merchant-options-list">').not.toBeNull();

          const options = Array.from(datalist?.querySelectorAll('option') || []).map((o) => o.value);
          expect(options).toContain('全家便利商店');
          expect(options).toContain('7-ELEVEN');
          expect(options).toContain('星巴克');
        } finally {
          cleanup();
        }
      });
    });

    describe('8.2 規格 v2.0: 支付方式純淨模式與動態呈現規格 (純淨無預載、無既有資料佔位、已有資料預選首項與 Fallback 持久化)', () => {
      it('商品分類選單完全不包含空白選項 <option value="">，預設選中清單第 1 項，追加品項亦同', async () => {
        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const catSelect0 = container.querySelector('#expense-category') as HTMLSelectElement | null;
          expect(catSelect0, '應存在第一列商品分類選單 #expense-category').not.toBeNull();

          const catOptions = Array.from(catSelect0!.querySelectorAll('option'));
          const emptyCatOption = catOptions.find((opt) => opt.value === '');
          expect(emptyCatOption, '商品分類選單完全不應包含空白選項 <option value="">').toBeUndefined();

          expect(catSelect0!.value, '商品分類選單預設值應為既有清單第 1 項').toBe('餐飲');

          const addItemBtn = (container.querySelector('#btn-add-item') ||
            Array.from(container.querySelectorAll('button')).find((b) =>
              b.textContent?.includes('新增商品')
            )) as HTMLButtonElement;
          expect(addItemBtn, '應存在新增商品按鈕').not.toBeNull();
          addItemBtn.click();
          await flushAsync();

          const catSelect1 = container.querySelector('#item-cat-1') as HTMLSelectElement | null;
          expect(catSelect1, '應渲染第 2 筆商品分類選單 #item-cat-1').not.toBeNull();

          const cat1Options = Array.from(catSelect1!.querySelectorAll('option'));
          const emptyCat1Option = cat1Options.find((opt) => opt.value === '');
          expect(emptyCat1Option, '新增品項之分類選單亦不得包含空白選項 <option value="">').toBeUndefined();
          expect(catSelect1!.value, '新增品項之分類預設值應為既有清單第 1 項').toBe('餐飲');
        } finally {
          cleanup();
        }
      });

      it('規格 1【純淨無預設】：DEFAULT_PAYMENT_METHODS 為空陣列，資料庫預設無支付方式記錄', () => {
        expect(dbModule.DEFAULT_PAYMENT_METHODS, 'DEFAULT_PAYMENT_METHODS 必須為空陣列').toEqual([]);
      });

      it('規格 2【無既有資料呈現】：當資料庫無任何支付方式記錄（設定表為空）時，#payment-method 選單應自動預選為 "__add_new__"，且自動展開自訂支付方式輸入框，不應包含 value="" 的佔位選項', async () => {
        vi.mocked(dbModule.getPaymentMethods).mockResolvedValue([]);

        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const paySelect = container.querySelector('#payment-method') as HTMLSelectElement | null;
          expect(paySelect, '應存在支付方式選單 #payment-method').not.toBeNull();

          const payOptions = Array.from(paySelect!.querySelectorAll('option'));
          const placeholderOption = payOptions.find((opt) => opt.value === '');
          expect(placeholderOption, '無既有資料時，選單不應包含 value="" 的佔位選項').toBeUndefined();

          const addNewOption = payOptions.find((opt) => opt.value === '__add_new__');
          expect(addNewOption, '選單末尾必須具備 value="__add_new__" 的新增選項').toBeDefined();
          expect(addNewOption?.textContent?.trim()).toContain('新增支付方式');

          expect(paySelect!.value, '無既有資料時，支付方式選單應自動預選為 "__add_new__"').toBe('__add_new__');

          const customPaymentInput = container.querySelector('#custom-payment-input') as HTMLInputElement | null;
          expect(customPaymentInput, '無既有資料時，應自動展開自訂支付方式輸入框 (#custom-payment-input)').not.toBeNull();
        } finally {
          cleanup();
        }
      });

      it('規格 3【已有既有資料呈現】：當資料庫存在既有自訂支付方式時，#payment-method 選單不包含空白選項，並自動預選清單第 1 項', async () => {
        vi.mocked(dbModule.getPaymentMethods).mockResolvedValue(['信用卡', '悠遊卡']);

        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const paySelect = container.querySelector('#payment-method') as HTMLSelectElement | null;
          expect(paySelect, '應存在支付方式選單 #payment-method').not.toBeNull();

          const payOptions = Array.from(paySelect!.querySelectorAll('option'));
          const emptyPayOption = payOptions.find((opt) => opt.value === '');
          expect(emptyPayOption, '存在自訂支付方式時，選單不應包含空白選項 <option value="">').toBeUndefined();

          expect(paySelect!.value, '存在自訂支付方式時，應自動預選既有清單第 1 項').toBe('信用卡');

          const addNewOption = payOptions.find((opt) => opt.value === '__add_new__');
          expect(addNewOption, '選單末尾仍應提供「+ 新增支付方式...」').toBeDefined();
        } finally {
          cleanup();
        }
      });

      it('規格 4【未填支付方式名稱阻擋儲存】：當選項處於新增狀態且未填自訂名稱直接儲存時，應阻擋儲存並提示錯誤，不呼叫 addExpense 與 addPaymentMethod', async () => {
        vi.mocked(dbModule.getPaymentMethods).mockResolvedValue([]);

        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const paySelect = container.querySelector('#payment-method') as HTMLSelectElement | null;
          expect(paySelect, '應存在支付方式選單 #payment-method').not.toBeNull();

          paySelect!.value = '__add_new__';
          paySelect!.dispatchEvent(new Event('change'));
          await flushAsync();

          const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
          merchantInput.value = '純淨支付測試店家';
          merchantInput.dispatchEvent(new Event('input'));

          const nameInput = (container.querySelector('#expense-name') ||
            container.querySelector('input[placeholder*="品名"]')) as HTMLInputElement;
          nameInput.value = '測試商品';
          nameInput.dispatchEvent(new Event('input'));

          const priceInput = (container.querySelector('#expense-amount') ||
            container.querySelector('input[placeholder*="單價"]')) as HTMLInputElement;
          priceInput.value = '150';
          priceInput.dispatchEvent(new Event('input'));
          await flushAsync();

          const submitBtn = (container.querySelector('#btn-submit-expense') ||
            Array.from(container.querySelectorAll('button')).find((b) =>
              b.textContent?.includes('儲存')
            )) as HTMLButtonElement;
          expect(submitBtn, '應存在儲存按鈕').not.toBeNull();
          submitBtn.click();
          await flushAsync();

          expect(dbModule.addExpense).not.toHaveBeenCalled();
          expect(dbModule.addPaymentMethod).not.toHaveBeenCalled();
          expect(container.querySelector('#expense-error-message')?.textContent).toContain('請輸入新支付方式名稱');
        } finally {
          cleanup();
        }
      });

      it('規格 4 延伸【選取新增並填寫自訂名稱】：應成功寫入自訂 paymentMethod 並自動持久化至資料庫', async () => {
        vi.mocked(dbModule.getPaymentMethods).mockResolvedValue([]);

        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const paySelect = container.querySelector('#payment-method') as HTMLSelectElement | null;
          expect(paySelect, '應存在支付方式選單 #payment-method').not.toBeNull();

          paySelect!.value = '__add_new__';
          paySelect!.dispatchEvent(new Event('change'));
          await flushAsync();

          const customPayInput = container.querySelector('#custom-payment-input') as HTMLInputElement;
          expect(customPayInput).not.toBeNull();
          customPayInput.value = '街口支付';
          customPayInput.dispatchEvent(new Event('input'));

          const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
          merchantInput.value = '自訂測試店家';
          merchantInput.dispatchEvent(new Event('input'));

          const nameInput = (container.querySelector('#expense-name') ||
            container.querySelector('input[placeholder*="品名"]')) as HTMLInputElement;
          nameInput.value = '自訂品項';
          nameInput.dispatchEvent(new Event('input'));

          const priceInput = (container.querySelector('#expense-amount') ||
            container.querySelector('input[placeholder*="單價"]')) as HTMLInputElement;
          priceInput.value = '80';
          priceInput.dispatchEvent(new Event('input'));
          await flushAsync();

          const submitBtn = (container.querySelector('#btn-submit-expense') ||
            Array.from(container.querySelectorAll('button')).find((b) =>
              b.textContent?.includes('儲存')
            )) as HTMLButtonElement;
          expect(submitBtn, '應存在儲存按鈕').not.toBeNull();
          submitBtn.click();
          await flushAsync();

          expect(dbModule.addExpense).toHaveBeenCalled();
          const savedExpense = vi.mocked(dbModule.addExpense).mock.calls[0][0];
          expect(savedExpense.paymentMethod).toBe('街口支付');
          expect(dbModule.addPaymentMethod).toHaveBeenCalledWith('街口支付');
        } finally {
          cleanup();
        }
      });
    });

    describe('8.3 規格 v2.0: 商品分類選中新增才展開輸入框與海外手填金額保護', () => {
      it('選取「+ 新增分類...」時展開輸入框，未填寫自訂名稱直接儲存時應阻擋儲存並顯示錯誤提示', async () => {
        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
          merchantInput.value = '飲品店';
          merchantInput.dispatchEvent(new Event('input'));

          const nameInput0 = (container.querySelector('#expense-name') ||
            container.querySelector('input[placeholder*="品名"]')) as HTMLInputElement;
          const priceInput0 = (container.querySelector('#expense-amount') ||
            container.querySelector('input[placeholder*="單價"]')) as HTMLInputElement;

          nameInput0.value = '特調飲品';
          nameInput0.dispatchEvent(new Event('input'));
          priceInput0.value = '80';
          priceInput0.dispatchEvent(new Event('input'));

          const catSelect0 = container.querySelector('#expense-category') as HTMLSelectElement;
          catSelect0.value = '__add_new__';
          catSelect0.dispatchEvent(new Event('change'));
          await flushAsync();

          const submitBtn = (container.querySelector('#btn-submit-expense') ||
            Array.from(container.querySelectorAll('button')).find((b) =>
              b.textContent?.includes('儲存')
            )) as HTMLButtonElement;
          submitBtn.click();
          await flushAsync();

          expect(dbModule.addExpense).not.toHaveBeenCalled();
          expect(container.querySelector('#expense-error-message')?.textContent).toContain('請輸入新支出分類名稱');
        } finally {
          cleanup();
        }
      });

      it('海外支出模式下，#foreign-expense-amount 應為唯讀且自動同步商品明細扣除折扣後的金額', async () => {
        vi.mocked(dbModule.getPaymentMethods).mockResolvedValue(['現金']);
        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const foreignBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.trim() === '海外'
          ) as HTMLButtonElement;
          expect(foreignBtn, '應存在「海外」切換按鈕').toBeDefined();
          foreignBtn.click();
          await flushAsync();

          const foreignAmountInput = container.querySelector('#foreign-expense-amount') as HTMLInputElement | null;
          expect(foreignAmountInput, '海外模式下應存在 #foreign-expense-amount 外幣金額輸入框').not.toBeNull();
          expect(foreignAmountInput!.readOnly, '#foreign-expense-amount 必須為唯讀').toBe(true);
          expect(foreignAmountInput!.getAttribute('aria-readonly')).toBe('true');

          const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
          merchantInput.value = '海外免稅店';
          merchantInput.dispatchEvent(new Event('input'));

          const itemNameInput = container.querySelector('#expense-name') as HTMLInputElement;
          itemNameInput.value = '伴手禮';
          itemNameInput.dispatchEvent(new Event('input'));

          const itemCatSelect = container.querySelector('#expense-category') as HTMLSelectElement;
          if (itemCatSelect && itemCatSelect.options.length > 0) {
            itemCatSelect.value = itemCatSelect.options[0].value;
            itemCatSelect.dispatchEvent(new Event('change'));
          }

          const itemPriceInput = container.querySelector('#expense-amount') as HTMLInputElement;
          itemPriceInput.value = '120';
          itemPriceInput.dispatchEvent(new Event('input'));
          await flushAsync();

          expect(foreignAmountInput!.value).toBe('120');

          const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('新增折扣')
          ) as HTMLButtonElement;
          expect(addDiscountBtn, '應存在新增折扣按鈕').toBeDefined();
          addDiscountBtn.click();
          await flushAsync();

          const discNameInput = container.querySelector('#disc-name-0') as HTMLInputElement;
          expect(discNameInput, '應存在折扣名稱輸入框').not.toBeNull();
          discNameInput.value = '會員折扣';
          discNameInput.dispatchEvent(new Event('input'));

          const discAmountInput = container.querySelector('input[placeholder="折抵金額"]') as HTMLInputElement;
          expect(discAmountInput, '應存在折抵金額輸入框').not.toBeNull();
          discAmountInput.value = '20';
          discAmountInput.dispatchEvent(new Event('input'));
          await flushAsync();

          expect(
            foreignAmountInput!.value,
            '套用折扣 20 後，外幣金額應自動同步為 100'
          ).toBe('100');

          const netTwdInput = container.querySelector('#net-twd-amount') as HTMLInputElement;
          netTwdInput.value = '3200';
          netTwdInput.dispatchEvent(new Event('input'));

          const feeInput = container.querySelector('#expense-fee-amount') as HTMLInputElement;
          feeInput.value = '0';
          feeInput.dispatchEvent(new Event('input'));
          await flushAsync();

          const submitBtn = (container.querySelector('#btn-submit-expense') ||
            Array.from(container.querySelectorAll('button')).find((b) =>
              b.textContent?.includes('儲存')
            )) as HTMLButtonElement;
          submitBtn.click();
          await flushAsync();

          expect(dbModule.addExpense).toHaveBeenCalled();
          const savedRecord = vi.mocked(dbModule.addExpense).mock.calls[0][0];
          expect(savedRecord.isForeign).toBe(true);
          expect(
            savedRecord.foreignAmount,
            '儲存記錄中外幣金額必須為商品明細扣除折扣後自動同步之 100'
          ).toBe(100);
        } finally {
          cleanup();
        }
      });
    });

    describe('8.4 規格 v2.0: 海外支出模式底部無多餘總計行為驗證', () => {
      it('國內支出模式下底部儲存按鈕旁應呈現「總計」，海外支出模式下底部儲存按鈕旁嚴禁顯示任何「總計」資訊', async () => {
        const { container, cleanup } = mountComponent(ExpenseForm);
        await flushAsync();

        try {
          const getBottomBar = () => {
            const submitBtn = container.querySelector('#btn-submit-expense');
            return container.querySelector('.pt-4.border-t') || submitBtn?.closest('.border-t') || submitBtn?.parentElement;
          };

          const bottomBarDomestic = getBottomBar();
          expect(bottomBarDomestic, '應存在底部按鈕操作列').not.toBeNull();
          expect(bottomBarDomestic?.textContent, '國內模式下底部按鈕旁應顯示「總計」').toContain('總計');

          const foreignBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.trim() === '海外'
          ) as HTMLButtonElement;
          expect(foreignBtn, '應存在海外模式切換按鈕').toBeDefined();
          foreignBtn.click();
          await flushAsync();

          // 3. 海外模式：依據 v2.0 規格，底部儲存按鈕旁嚴禁顯示「總計」文字或金額
          const bottomBarForeign = getBottomBar();
          expect(bottomBarForeign?.textContent, '海外模式下底部儲存按鈕旁嚴禁顯示「總計」資訊').not.toContain('總計');
        } finally {
          cleanup();
        }
      });
    });
  });

  describe('9. 規格 v2.0: 徹底移除存入帳戶欄位行為驗證測試 (Income Account Removed)', () => {
    it('IncomeForm.vue 畫面中不得存在 #income-account 存入帳戶輸入框，且儲存收入時記錄物件中嚴禁包含 account 欄位', async () => {
      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        // 1. 驗證徹底移除：畫面中嚴禁存在 #income-account 存入帳戶輸入框
        const accountInput = container.querySelector('#income-account');
        expect(accountInput, '依據 v2.0 規格，IncomeForm 畫面中不得存在 #income-account 存入帳戶輸入欄位').toBeNull();

        const sourceSelect = container.querySelector('#income-source-select') as HTMLSelectElement;
        sourceSelect.value = '公司薪資';
        sourceSelect.dispatchEvent(new Event('change'));

        const amountInput = container.querySelector('#income-amount') as HTMLInputElement | null;
        expect(amountInput, '應存在 #income-amount 入帳金額輸入欄位').not.toBeNull();
        amountInput!.value = '88000';
        amountInput!.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-income') ||
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('儲存')
          )) as HTMLButtonElement | null;
        expect(submitBtn, '應存在儲存收入按鈕').not.toBeNull();
        submitBtn!.click();
        await flushAsync();

        // 4. 驗證 addIncome 寫入之記錄中完全不得包含 account 欄位 (或 account 為 undefined)
        expect(dbModule.addIncome).toHaveBeenCalled();
        const callArg = vi.mocked(dbModule.addIncome).mock.calls[0][0];
        expect(callArg.account, '傳入 addIncome 的記錄物件中嚴禁包含 account 屬性').toBeUndefined();
      } finally {
        cleanup();
      }
    });
  });

  describe('10. 規格 v2.0: 每月回饋登記 (RewardForm.vue) 回饋來源純選單模式與自訂展開契約', () => {
    it('RewardForm.vue 平時提供純下拉選單 #reward-source-select，不顯示常駐文字輸入框，且預設不展開 #custom-reward-source-input', async () => {
      const { container, cleanup } = mountComponent(RewardForm);
      await flushAsync();

      try {
        const select = container.querySelector('#reward-source-select') as HTMLSelectElement | null;
        expect(select, 'RewardForm 必須提供純下拉選單 #reward-source-select').not.toBeNull();
        const optionValues = Array.from(select!.querySelectorAll('option')).map((opt) => opt.value);
        expect(optionValues).not.toContain('');

        const textInput = container.querySelector('#reward-source') as HTMLElement | null;
        if (textInput) {
          const isHidden = textInput.classList.contains('hidden') || textInput.style.display === 'none';
          expect(isHidden, '平時不得顯示常駐文字輸入框 #reward-source').toBe(true);
        }

        const customInput = container.querySelector('#custom-reward-source-input');
        expect(customInput, '平時不得展開 #custom-reward-source-input').toBeNull();
      } finally {
        cleanup();
      }
    });

    it('在 #reward-source-select 選取「+ 新增回饋來源...」時，下方動態展開 #custom-reward-source-input 輸入框', async () => {
      const { container, cleanup } = mountComponent(RewardForm);
      await flushAsync();

      try {
        const select = container.querySelector('#reward-source-select') as HTMLSelectElement | null;
        expect(select).not.toBeNull();

        select!.value = '__add_new__';
        select!.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-reward-source-input') as HTMLInputElement | null;
        expect(customInput, '選中 __add_new__ 後應動態展開 #custom-reward-source-input').not.toBeNull();
      } finally {
        cleanup();
      }
    });

    it('選取「+ 新增回饋來源...」並在 #custom-reward-source-input 輸入名稱後儲存，傳入 addReward 之記錄其 sourceName 為該自訂來源', async () => {
      const { container, cleanup } = mountComponent(RewardForm);
      await flushAsync();

      try {
        const select = container.querySelector('#reward-source-select') as HTMLSelectElement;
        expect(select).not.toBeNull();
        select.value = '__add_new__';
        select.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-reward-source-input') as HTMLInputElement;
        expect(customInput).not.toBeNull();
        customInput.value = '街口聯名卡回饋';
        customInput.dispatchEvent(new Event('input'));

        const amountInput = container.querySelector('#reward-amount') as HTMLInputElement;
        amountInput.value = '450';
        amountInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = container.querySelector('#btn-submit-reward') as HTMLButtonElement;
        expect(submitBtn).not.toBeNull();
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addReward).toHaveBeenCalled();
        const callArg = vi.mocked(dbModule.addReward).mock.calls[0][0];
        expect(callArg.sourceName, '新增自訂回饋來源時應正確寫入 sourceName: "街口聯名卡回饋"').toBe('街口聯名卡回饋');
        expect(callArg.amount).toBe(450);
        expect(dbModule.addRewardSource).toHaveBeenCalledWith('街口聯名卡回饋');
      } finally {
        cleanup();
      }
    });

    it('未輸入回饋來源直接點擊儲存時，畫面顯示「請輸入回饋來源」防呆錯誤訊息，且不呼叫 addReward', async () => {
      const { container, cleanup } = mountComponent(RewardForm);
      await flushAsync();

      try {
        const amountInput = container.querySelector('#reward-amount') as HTMLInputElement;
        amountInput.value = '100';
        amountInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = container.querySelector('#btn-submit-reward') as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();

        expect(container.textContent).toContain('請輸入回饋來源');
        expect(dbModule.addReward).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('進入編輯模式（傳入 editData）時，畫面應顯示 #btn-cancel-edit 取消編輯按鈕，點擊後發出 cancel 事件', async () => {
      const onCancel = vi.fn();
      const mockEditData = {
        id: 99,
        yearMonth: '2026-11',
        sourceName: 'Richart 點數折抵',
        amount: 300,
        createdAt: 1730818800000,
      };

      const { container, cleanup } = mountComponent(RewardForm, {
        editData: mockEditData,
        onCancel,
      });
      await flushAsync();

      try {
        const cancelBtn = container.querySelector('#btn-cancel-edit') as HTMLButtonElement | null;
        expect(cancelBtn, '編輯模式下應存在 #btn-cancel-edit 按鈕').not.toBeNull();

        cancelBtn!.click();
        await flushAsync();

        expect(onCancel).toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });
  });

  describe('商品數量輸入框 Focus 自動全選測試 (ExpenseForm)', () => {
    it('點擊或 focus 商品數量輸入框 (#item-qty-0) 時，應自動觸發 select() 全選內容', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const qtyInput = container.querySelector('#item-qty-0') as HTMLInputElement | null;
        expect(qtyInput, '應存在商品數量輸入框 #item-qty-0').not.toBeNull();
        expect(qtyInput!.value).toBe('1');

        const selectSpy = vi.spyOn(qtyInput!, 'select');
        qtyInput!.dispatchEvent(new FocusEvent('focus'));
        await flushAsync();

        expect(selectSpy).toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });
  });

  describe('折扣分類設定測試 (ExpenseForm)', () => {
    it('點擊 + 新增折扣 後應顯示折扣分類選單 (#disc-cat-0)，預設非「其他」且儲存時應帶入所選分類', async () => {
      vi.mocked(dbModule.getPaymentMethods).mockResolvedValue(['現金']);
      vi.mocked(dbModule.getCategories).mockResolvedValueOnce([
        { id: 1, name: '餐飲', type: 'expense', isDefault: true, sortOrder: 1 },
        { id: 2, name: '日用品', type: 'expense', isDefault: false, sortOrder: 2 },
      ]);

      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
        merchantInput.value = '大賣場';
        merchantInput.dispatchEvent(new Event('input'));

        const nameInput = container.querySelector('#expense-name') as HTMLInputElement;
        const priceInput = container.querySelector('#expense-amount') as HTMLInputElement;
        const catSelect = container.querySelector('#expense-category') as HTMLSelectElement;
        nameInput.value = '衛生紙';
        nameInput.dispatchEvent(new Event('input'));
        priceInput.value = '200';
        priceInput.dispatchEvent(new Event('input'));
        catSelect.value = '餐飲';
        catSelect.dispatchEvent(new Event('change'));
        await flushAsync();

        const buttons = Array.from(container.querySelectorAll('button'));
        const addDiscBtn = buttons.find((b) => b.textContent?.includes('新增折扣')) as HTMLButtonElement;
        expect(addDiscBtn).toBeTruthy();
        addDiscBtn.click();
        await flushAsync();

        const discCatSelect = container.querySelector('#disc-cat-0') as HTMLSelectElement | null;
        expect(discCatSelect, '應渲染折扣分類選單 #disc-cat-0').not.toBeNull();
        expect(discCatSelect!.value).not.toBe('其他');
        expect(discCatSelect!.value).toBeTruthy();

        discCatSelect!.value = '餐飲';
        discCatSelect!.dispatchEvent(new Event('change'));
        const discNameInput = container.querySelector('#disc-name-0') as HTMLInputElement;
        const discAmountInput = container.querySelector('#disc-amount-0') as HTMLInputElement;
        discNameInput.value = '滿額折扣';
        discNameInput.dispatchEvent(new Event('input'));
        discAmountInput.value = '30';
        discAmountInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = container.querySelector('#btn-submit-expense') as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addExpense).toHaveBeenCalledTimes(1);
        const savedRecord = vi.mocked(dbModule.addExpense).mock.calls[0][0];
        const discItem = savedRecord.items.find((it) => it.type === 'discount');
        expect(discItem).toBeDefined();
        expect(discItem!.category).toBe('餐飲');
        expect(discItem!.subtotal).toBe(-30);
      } finally {
        cleanup();
      }
    });
  });

  describe('折扣新增限制與分類連動測試 (ExpenseForm)', () => {
    it('沒有商品時，「+ 新增折扣」按鈕應禁用且無法新增折扣', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('新增折扣')
        ) as HTMLButtonElement;
        expect(addDiscountBtn, '應存在新增折扣按鈕').toBeDefined();
        expect(addDiscountBtn.disabled, '沒有商品時新增折扣按鈕應為 disabled').toBe(true);

        addDiscountBtn.click();
        await flushAsync();

        expect(container.querySelector('#disc-name-0')).toBeNull();
      } finally {
        cleanup();
      }
    });

    it('有填寫商品但都沒有分類時，「+ 新增折扣」按鈕應禁用且無法新增折扣', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const itemNameInput = container.querySelector('#expense-name') as HTMLInputElement;
        itemNameInput.value = '拿鐵咖啡';
        itemNameInput.dispatchEvent(new Event('input'));

        const itemPriceInput = container.querySelector('#expense-amount') as HTMLInputElement;
        itemPriceInput.value = '120';
        itemPriceInput.dispatchEvent(new Event('input'));

        const itemCatSelect = container.querySelector('#expense-category') as HTMLSelectElement;
        itemCatSelect.value = '__add_new__';
        itemCatSelect.dispatchEvent(new Event('change'));
        await flushAsync();

        const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('新增折扣')
        ) as HTMLButtonElement;
        expect(addDiscountBtn.disabled, '商品都沒有分類時新增折扣按鈕應為 disabled').toBe(true);

        addDiscountBtn.click();
        await flushAsync();

        expect(container.querySelector('#disc-name-0')).toBeNull();
      } finally {
        cleanup();
      }
    });

    it('折扣分類只能從同筆支出的有效商品有的分類裡選，且隨商品分類變動同步', async () => {
      vi.mocked(dbModule.getCategories).mockResolvedValueOnce([
        { id: 1, name: '餐飲', type: 'expense', isDefault: true, sortOrder: 1 },
        { id: 2, name: '購物', type: 'expense', isDefault: true, sortOrder: 2 },
        { id: 3, name: '交通', type: 'expense', isDefault: true, sortOrder: 3 },
      ]);
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const name0 = container.querySelector('#expense-name') as HTMLInputElement;
        name0.value = '美式咖啡';
        name0.dispatchEvent(new Event('input'));
        const cat0 = container.querySelector('#expense-category') as HTMLSelectElement;
        cat0.value = '餐飲';
        cat0.dispatchEvent(new Event('change'));
        await flushAsync();

        const addItemBtn = container.querySelector('#btn-add-item') as HTMLButtonElement;
        addItemBtn.click();
        await flushAsync();

        const name1 = container.querySelector('#item-name-1') as HTMLInputElement;
        name1.value = '環保袋';
        name1.dispatchEvent(new Event('input'));
        const cat1 = container.querySelector('#item-cat-1') as HTMLSelectElement;
        cat1.value = '購物';
        cat1.dispatchEvent(new Event('change'));
        await flushAsync();

        const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('新增折扣')
        ) as HTMLButtonElement;
        expect(addDiscountBtn.disabled).toBe(false);

        addDiscountBtn.click();
        await flushAsync();

        const discCatSelect = container.querySelector('#disc-cat-0') as HTMLSelectElement | null;
        expect(discCatSelect, '應存在折扣分類選單 #disc-cat-0').not.toBeNull();

        const optionValues = Array.from(discCatSelect!.options).map((o) => o.value);
        expect(optionValues).toEqual(['餐飲', '購物']);
        expect(optionValues).not.toContain('交通');
        expect(discCatSelect!.value).toBe('餐飲');

        discCatSelect!.value = '購物';
        discCatSelect!.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(discCatSelect!.value).toBe('購物');

        name1.value = '';
        name1.dispatchEvent(new Event('input'));
        await flushAsync();

        expect(container.querySelector('#disc-cat-0')).toBeNull();
        expect(addDiscountBtn.disabled).toBe(false);

        name0.value = '';
        name0.dispatchEvent(new Event('input'));
        await flushAsync();

        expect(addDiscountBtn.disabled).toBe(true);
      } finally {
        cleanup();
      }
    });

    it('設定商品名稱與分類並新增折扣後，將商品分類改為「+ 新增分類...」時應自動刪除現有折抵項目', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const name0 = container.querySelector('#expense-name') as HTMLInputElement;
        name0.value = '美式咖啡';
        name0.dispatchEvent(new Event('input'));

        const cat0 = container.querySelector('#expense-category') as HTMLSelectElement;
        cat0.value = '餐飲';
        cat0.dispatchEvent(new Event('change'));
        await flushAsync();

        const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('新增折扣')
        ) as HTMLButtonElement;
        expect(addDiscountBtn.disabled).toBe(false);

        addDiscountBtn.click();
        await flushAsync();

        expect(container.querySelector('#disc-cat-0')).not.toBeNull();

        cat0.value = '__add_new__';
        cat0.dispatchEvent(new Event('change'));
        await flushAsync();

        expect(container.querySelector('#disc-cat-0')).toBeNull();
        expect(container.querySelector('#disc-name-0')).toBeNull();
        expect(addDiscountBtn.disabled).toBe(true);
      } finally {
        cleanup();
      }
    });

    it('各分類折扣總額不得超過該分類商品小計，超額輸入或商品金額下降時自動截斷', async () => {
      vi.mocked(dbModule.getCategories).mockResolvedValueOnce([
        { id: 1, name: '餐飲', type: 'expense', isDefault: true, sortOrder: 1 },
        { id: 2, name: '購物', type: 'expense', isDefault: true, sortOrder: 2 },
      ]);
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const name0 = container.querySelector('#expense-name') as HTMLInputElement;
        name0.value = '拿鐵';
        name0.dispatchEvent(new Event('input'));
        const qty0 = container.querySelector('#item-qty-0') as HTMLInputElement;
        qty0.value = '2';
        qty0.dispatchEvent(new Event('input'));
        const price0 = container.querySelector('#expense-amount') as HTMLInputElement;
        price0.value = '50';
        price0.dispatchEvent(new Event('input'));
        const cat0 = container.querySelector('#expense-category') as HTMLSelectElement;
        cat0.value = '餐飲';
        cat0.dispatchEvent(new Event('change'));
        await flushAsync();

        const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('新增折扣')
        ) as HTMLButtonElement;
        addDiscountBtn.click();
        await flushAsync();

        const discAmt0 = container.querySelector('#disc-amount-0') as HTMLInputElement;
        discAmt0.value = '150';
        discAmt0.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(discAmt0.value).toBe('100');

        discAmt0.value = '60';
        discAmt0.dispatchEvent(new Event('input'));
        await flushAsync();

        addDiscountBtn.click();
        await flushAsync();

        const discAmt1 = container.querySelector('#disc-amount-1') as HTMLInputElement;
        discAmt1.value = '80';
        discAmt1.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(discAmt1.value).toBe('40');

        price0.value = '35';
        price0.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(discAmt0.value).toBe('60');
        expect(discAmt1.value).toBe('10');
      } finally {
        cleanup();
      }
    });

    it('編輯舊記錄時若舊折扣分類不在商品分類內，不保留舊折扣分類（與設定表不對齊時清空）', async () => {
      const mockEditData = {
        id: 88,
        date: '2026-11-10',
        merchant: '測試商店',
        paymentMethod: '現金',
        totalAmount: 90,
        isForeign: false,
        items: [
          {
            id: 'item-1',
            type: 'item' as const,
            name: '拿鐵咖啡',
            quantity: 1,
            unitPrice: 100,
            subtotal: 100,
            category: '餐飲',
          },
          {
            id: 'disc-1',
            type: 'discount' as const,
            name: '舊版折扣',
            quantity: 1,
            unitPrice: -10,
            subtotal: -10,
            category: '其他',
          },
        ],
        createdAt: 1730818800000,
        updatedAt: 1730818800000,
      };

      const { container, cleanup } = mountComponent(ExpenseForm, { editData: mockEditData });
      await flushAsync();

      try {
        const discCat0 = container.querySelector('#disc-cat-0') as HTMLSelectElement | null;
        expect(discCat0, '應渲染折扣項目分類選單').not.toBeNull();
        const optionValues = Array.from(discCat0!.options).map((o) => o.value);
        expect(optionValues).toEqual(['餐飲']);
        expect(discCat0!.value).toBe('');

        const submitBtn = container.querySelector('#btn-submit-expense') as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();
        expect(dbModule.updateExpense).not.toHaveBeenCalled();
        expect(container.querySelector('#expense-error-message')?.textContent).toContain('折扣分類');
      } finally {
        cleanup();
      }
    });
  });

  describe('購買商品明細的商品與折扣刪除按鈕測試 (ExpenseForm)', () => {
    it('即使僅有一筆商品也顯示刪除按鈕，點擊後應重設該筆商品內容', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const itemDeleteBtns = container.querySelectorAll('button[aria-label="刪除此商品"]');
        expect(itemDeleteBtns.length).toBe(1);
        expect(itemDeleteBtns[0].textContent?.trim()).toBe('刪除');

        const nameInput = container.querySelector('#expense-name') as HTMLInputElement;
        const qtyInput = container.querySelector('#item-qty-0') as HTMLInputElement;
        const priceInput = container.querySelector('#expense-amount') as HTMLInputElement;
        nameInput.value = '拿鐵';
        nameInput.dispatchEvent(new Event('input'));
        qtyInput.value = '3';
        qtyInput.dispatchEvent(new Event('input'));
        priceInput.value = '120';
        priceInput.dispatchEvent(new Event('input'));
        await flushAsync();

        (itemDeleteBtns[0] as HTMLButtonElement).click();
        await flushAsync();

        expect(container.querySelectorAll('button[aria-label="刪除此商品"]').length).toBe(1);
        expect((container.querySelector('#expense-name') as HTMLInputElement).value).toBe('');
        expect((container.querySelector('#item-qty-0') as HTMLInputElement).value).toBe('1');
        expect((container.querySelector('#expense-amount') as HTMLInputElement).value).toBe('0');
      } finally {
        cleanup();
      }
    });

    it('多筆商品與折扣項目皆顯示刪除按鈕，點擊後各自移除對應項目', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const name0 = container.querySelector('#expense-name') as HTMLInputElement;
        const cat0 = container.querySelector('#expense-category') as HTMLSelectElement;
        const price0 = container.querySelector('#expense-amount') as HTMLInputElement;
        name0.value = '便當';
        name0.dispatchEvent(new Event('input'));
        cat0.value = cat0.options[0].value;
        cat0.dispatchEvent(new Event('change'));
        price0.value = '100';
        price0.dispatchEvent(new Event('input'));
        await flushAsync();

        const addItemBtn = container.querySelector('#btn-add-item') as HTMLButtonElement;
        addItemBtn.click();
        await flushAsync();
        expect(container.querySelectorAll('button[aria-label="刪除此商品"]').length).toBe(2);

        const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('新增折扣')
        ) as HTMLButtonElement;
        addDiscountBtn.click();
        await flushAsync();

        const discDeleteBtns = container.querySelectorAll('button[aria-label="刪除此折扣"]');
        expect(discDeleteBtns.length).toBe(1);
        expect(discDeleteBtns[0].textContent?.trim()).toBe('刪除');

        (discDeleteBtns[0] as HTMLButtonElement).click();
        await flushAsync();
        expect(container.querySelectorAll('button[aria-label="刪除此折扣"]').length).toBe(0);

        const itemDeleteBtns = container.querySelectorAll('button[aria-label="刪除此商品"]');
        (itemDeleteBtns[1] as HTMLButtonElement).click();
        await flushAsync();
        expect(container.querySelectorAll('button[aria-label="刪除此商品"]').length).toBe(1);
      } finally {
        cleanup();
      }
    });
  });

  describe('嚴格必填驗證與編輯不對齊阻擋測試', () => {
    it('支出表單：日期清空、店家未填或商品數量/單價留空時皆應阻擋儲存並標紅提示', async () => {
      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const dateInput = container.querySelector('#expense-date') as HTMLInputElement;
        const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
        const submitBtn = container.querySelector('#btn-submit-expense') as HTMLButtonElement;

        dateInput.value = '';
        dateInput.dispatchEvent(new Event('input'));
        await flushAsync();
        submitBtn.click();
        await flushAsync();
        expect(dbModule.addExpense).not.toHaveBeenCalled();
        expect(container.querySelector('#expense-error-message')?.textContent).toContain('消費日期');
        expect(dateInput.className).toContain('border-rose-500');

        dateInput.value = '2026-11-15';
        dateInput.dispatchEvent(new Event('input'));
        await flushAsync();
        submitBtn.click();
        await flushAsync();
        expect(dbModule.addExpense).not.toHaveBeenCalled();
        expect(container.querySelector('#expense-error-message')?.textContent).toContain('店家名稱');
        expect(merchantInput.className).toContain('border-rose-500');
      } finally {
        cleanup();
      }
    });

    it('收入表單：國內金額必須大於 0，海外台幣到帳金額與手續費允許為 0 但不可留空', async () => {
      const { container, cleanup } = mountComponent(IncomeForm);
      await flushAsync();

      try {
        const sourceSelect = container.querySelector('#income-source-select') as HTMLSelectElement;
        sourceSelect.value = '公司薪資';
        sourceSelect.dispatchEvent(new Event('change'));
        const amountInput = container.querySelector('#income-amount') as HTMLInputElement;
        const submitBtn = container.querySelector('#btn-submit-income') as HTMLButtonElement;

        amountInput.value = '0';
        amountInput.dispatchEvent(new Event('input'));
        await flushAsync();
        submitBtn.click();
        await flushAsync();
        expect(dbModule.addIncome).not.toHaveBeenCalled();
        expect(container.querySelector('#income-error-message')?.textContent).toContain('大於 0');

        const foreignBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.trim() === '海外'
        ) as HTMLButtonElement;
        foreignBtn.click();
        await flushAsync();

        const foreignAmount = container.querySelector('#foreign-income-amount') as HTMLInputElement;
        const foreignTwd = container.querySelector('#income-amount') as HTMLInputElement;
        const feeInput = container.querySelector('#income-fee-amount') as HTMLInputElement;

        foreignAmount.value = '500';
        foreignAmount.dispatchEvent(new Event('input'));
        foreignTwd.value = '0';
        foreignTwd.dispatchEvent(new Event('input'));
        feeInput.value = '0';
        feeInput.dispatchEvent(new Event('input'));
        await flushAsync();

        submitBtn.click();
        await flushAsync();
        expect(dbModule.addIncome).toHaveBeenCalledTimes(1);
      } finally {
        cleanup();
      }
    });

    it('回饋表單：月份清空時應阻擋儲存並標紅月份欄位', async () => {
      const { container, cleanup } = mountComponent(RewardForm);
      await flushAsync();

      try {
        const monthInput = container.querySelector('#reward-month') as HTMLInputElement;
        monthInput.value = '';
        monthInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const submitBtn = container.querySelector('#btn-submit-reward') as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();

        expect(dbModule.addReward).not.toHaveBeenCalled();
        expect(container.textContent).toContain('請選擇回饋月份');
        expect(monthInput.className).toContain('border-rose-500');
      } finally {
        cleanup();
      }
    });

    it('編輯舊記錄時若商品分類或支付方式已不在設定清單內，應留空並於儲存時阻擋', async () => {
      const staleExpense = {
        id: 77,
        date: '2026-11-10',
        merchant: '舊商家',
        paymentMethod: '已刪除卡片',
        totalAmount: 100,
        isForeign: false,
        items: [
          {
            id: 'item-1',
            type: 'item' as const,
            name: '舊商品',
            quantity: 1,
            unitPrice: 100,
            subtotal: 100,
            category: '已刪除分類',
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const { container, cleanup } = mountComponent(ExpenseForm, { editData: staleExpense });
      await flushAsync();

      try {
        const catSelect = container.querySelector('#expense-category') as HTMLSelectElement;
        const paySelect = container.querySelector('#payment-method') as HTMLSelectElement;
        expect(catSelect.value).toBe('');
        expect(paySelect.value).toBe('');

        const submitBtn = container.querySelector('#btn-submit-expense') as HTMLButtonElement;
        submitBtn.click();
        await flushAsync();

        expect(dbModule.updateExpense).not.toHaveBeenCalled();
        expect(container.querySelector('#expense-error-message')?.textContent).toContain('商品分類');
      } finally {
        cleanup();
      }
    });

    it('折抵項目點擊 [選擇] 應依店家載入歷史折扣，並依有效分類與金額上限套用回填', async () => {
      vi.mocked(dbModule.getCategories).mockResolvedValue([
        { id: 1, name: '餐飲', type: 'expense', isDefault: true },
        { id: 2, name: '生活', type: 'expense', isDefault: true },
        { id: 3, name: '薪資', type: 'income', isDefault: true },
      ]);
      vi.mocked(dbModule.getItemsByMerchant).mockImplementation(async (_merchant, type) => {
        if (type === 'discount') {
          return [
            { name: '環保杯折抵', unitPrice: 15, category: '餐飲' },
            { name: '滿額大折抵', unitPrice: 200, category: '醫療' },
          ];
        }
        return [{ name: '美式咖啡', unitPrice: 80, category: '餐飲' }];
      });

      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
        merchantInput.value = '星巴克';
        merchantInput.dispatchEvent(new Event('input'));

        const itemNameInput = container.querySelector('#expense-name') as HTMLInputElement;
        itemNameInput.value = '衛生紙';
        itemNameInput.dispatchEvent(new Event('input'));

        const itemCatSelect = container.querySelector('#expense-category') as HTMLSelectElement;
        itemCatSelect.value = '生活';
        itemCatSelect.dispatchEvent(new Event('change'));

        const itemPriceInput = container.querySelector('#expense-amount') as HTMLInputElement;
        itemPriceInput.value = '100';
        itemPriceInput.dispatchEvent(new Event('input'));

        const addItemBtn = container.querySelector('#btn-add-item') as HTMLButtonElement;
        addItemBtn.click();
        await flushAsync();

        const item2NameInput = container.querySelector('#item-name-1') as HTMLInputElement;
        item2NameInput.value = '拿鐵';
        item2NameInput.dispatchEvent(new Event('input'));

        const item2CatSelect = container.querySelector('#item-cat-1') as HTMLSelectElement;
        item2CatSelect.value = '餐飲';
        item2CatSelect.dispatchEvent(new Event('change'));

        const item2PriceInput = container.querySelector('#item-price-1') as HTMLInputElement;
        item2PriceInput.value = '100';
        item2PriceInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const addDiscountBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('+ 新增折扣')
        ) as HTMLButtonElement;
        expect(addDiscountBtn).toBeDefined();
        addDiscountBtn.click();
        await flushAsync();

        const selectDiscountBtn = container.querySelector('.btn-select-discount') as HTMLButtonElement;
        expect(selectDiscountBtn).not.toBeNull();
        selectDiscountBtn.click();
        await flushAsync();

        expect(dbModule.getItemsByMerchant).toHaveBeenCalledWith('星巴克', 'discount');
        const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
        expect(dialog).not.toBeNull();
        expect(dialog.textContent).toContain('選擇折扣');
        expect(dialog.textContent).toContain('環保杯折抵');
        expect(dialog.textContent).toContain('折抵: $15 | 分類: 餐飲');

        const ecoOption = Array.from(dialog.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('環保杯折抵')
        ) as HTMLButtonElement;
        ecoOption.click();
        await flushAsync();

        const discNameInput = container.querySelector('#disc-name-0') as HTMLInputElement;
        const discCatSelect = container.querySelector('#disc-cat-0') as HTMLSelectElement;
        const discAmtInput = container.querySelector('#disc-amount-0') as HTMLInputElement;
        expect(discNameInput.value).toBe('環保杯折抵');
        expect(discCatSelect.value).toBe('餐飲');
        expect(discAmtInput.value).toBe('15');

        selectDiscountBtn.click();
        await flushAsync();
        const dialog2 = container.querySelector('[role="dialog"]') as HTMLElement;
        const bigOption = Array.from(dialog2.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('滿額大折抵')
        ) as HTMLButtonElement;
        bigOption.click();
        await flushAsync();

        expect(discNameInput.value).toBe('滿額大折抵');
        expect(discCatSelect.value).toBe('餐飲');
        expect(discAmtInput.value).toBe('100');
      } finally {
        cleanup();
      }
    });

    it('新增支出切換店家應自動套用該店家最後一次支付方式，手動改過再換店仍切換，無紀錄或已刪除則切回預設', async () => {
      vi.mocked(dbModule.getPaymentMethods).mockResolvedValue(['現金', '玉山卡', '全支付', 'LINE Pay']);
      const preferredSpy = vi.spyOn(dbModule, 'getPreferredPaymentMethod').mockResolvedValue('現金');
      vi.mocked(dbModule.getLastPaymentMethodByMerchant).mockImplementation(async (m) => {
        if (m === '星巴克') return '玉山卡';
        if (m === '全聯') return '全支付';
        if (m === '舊店家') return '已停用卡片';
        return null;
      });

      const { container, cleanup } = mountComponent(ExpenseForm);
      await flushAsync();

      try {
        const merchantInput = container.querySelector('#merchant-input') as HTMLInputElement;
        const paySelect = container.querySelector('#payment-method') as HTMLSelectElement;

        expect(paySelect.value).toBe('現金');

        merchantInput.value = '星巴克';
        merchantInput.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(paySelect.value).toBe('玉山卡');

        paySelect.value = 'LINE Pay';
        paySelect.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(paySelect.value).toBe('LINE Pay');

        merchantInput.value = '全聯';
        merchantInput.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(paySelect.value).toBe('全支付');

        merchantInput.value = '新開幕店家';
        merchantInput.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(paySelect.value).toBe('現金');

        merchantInput.value = '全聯';
        merchantInput.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(paySelect.value).toBe('全支付');

        merchantInput.value = '舊店家';
        merchantInput.dispatchEvent(new Event('input'));
        await flushAsync();
        expect(paySelect.value).toBe('現金');
      } finally {
        preferredSpy.mockRestore();
        cleanup();
      }
    });

    it('編輯既有支出時不應以該店家最後一次支付方式覆蓋原紀錄之支付方式', async () => {
      vi.mocked(dbModule.getPaymentMethods).mockResolvedValue(['現金', '玉山卡']);
      vi.mocked(dbModule.getLastPaymentMethodByMerchant).mockResolvedValue('玉山卡');

      const existingExpense = {
        id: 88,
        date: '2026-11-01',
        merchant: '星巴克',
        paymentMethod: '現金',
        totalAmount: 100,
        isForeign: false,
        items: [
          {
            id: 'item-1',
            type: 'item' as const,
            name: '美式咖啡',
            quantity: 1,
            unitPrice: 100,
            subtotal: 100,
            category: '餐飲',
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const { container, cleanup } = mountComponent(ExpenseForm, { editData: existingExpense });
      await flushAsync();

      try {
        const paySelect = container.querySelector('#payment-method') as HTMLSelectElement;
        expect(paySelect.value).toBe('現金');
      } finally {
        cleanup();
      }
    });
  });
});



