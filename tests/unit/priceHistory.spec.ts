/**
 * @file priceHistory.spec.ts
 * @description 同一商店同一產品價格變化運算模組與 PriceHistoryModal 行為測試套件
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createApp, nextTick } from 'vue';
import type { ExpenseRecord } from '@/types';
import {
  extractMerchantsWithProducts,
  extractProductsByMerchant,
  buildProductPriceHistory,
  isRegularProductItem,
} from '@/utils/priceHistory';
import PriceHistoryModal from '@/components/PriceHistoryModal.vue';

// Mock Chart.js 實例追蹤陣列，用於驗證實際傳入圖表的資料集與設定
const mockChartInstances: Array<{ config: any; destroy: ReturnType<typeof vi.fn> }> = [];

vi.mock('chart.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  class MockChart {
    static register = vi.fn();
    ctx: any;
    config: any;
    destroy = vi.fn();
    update = vi.fn();
    constructor(ctx: any, config: any) {
      this.ctx = ctx;
      this.config = config;
      mockChartInstances.push(this);
    }
  }
  return {
    ...actual,
    Chart: MockChart,
    default: MockChart,
  };
});

/** 建立測試用消費支出記錄工廠 */
function makeExpense(
  id: number,
  date: string,
  merchant: string,
  items: ExpenseRecord['items'],
  createdAt = id * 1000,
  note?: string
): ExpenseRecord {
  const totalAmount = items.reduce((sum, it) => sum + (it.subtotal ?? it.unitPrice * it.quantity), 0);
  return {
    id,
    date,
    merchant,
    paymentMethod: '現金',
    totalAmount,
    isForeign: false,
    items,
    note,
    createdAt,
    updatedAt: createdAt,
  };
}

describe('商品價格變化資料運算模組 (priceHistory.ts)', () => {
  const sampleExpenses: ExpenseRecord[] = [
    makeExpense(
      1,
      '2026-09-10',
      '全家便利商店',
      [
        { id: 'a1', type: 'item', name: '拿鐵咖啡', quantity: 1, unitPrice: 55, subtotal: 55, category: '餐飲' },
        { id: 'a2', type: 'discount', name: '會員折扣', quantity: 1, unitPrice: -10, subtotal: -10, category: '餐飲' },
      ],
      1000,
      '早班買咖啡'
    ),
    makeExpense(
      2,
      '2026-10-05',
      '全家便利商店',
      [
        { id: 'b1', type: 'item', name: '拿鐵咖啡', quantity: 2, unitPrice: 60, subtotal: 120, category: '餐飲' },
        { id: 'b2', type: 'item', name: '茶葉蛋', quantity: 1, unitPrice: 13, subtotal: 13, category: '餐飲' },
      ],
      2000
    ),
    makeExpense(
      3,
      '2026-11-01',
      '全家便利商店',
      [
        { id: 'c1', type: 'item', name: '拿鐵咖啡', quantity: 1, unitPrice: 65, subtotal: 65, category: '餐飲' },
      ],
      3000
    ),
    // 不同商店的同名產品，不應混入全家便利商店的趨勢
    makeExpense(
      4,
      '2026-10-20',
      '星巴克',
      [
        { id: 'd1', type: 'item', name: '拿鐵咖啡', quantity: 1, unitPrice: 135, subtotal: 135, category: '餐飲' },
      ],
      4000
    ),
  ];

  it('應正確辨識一般商品並排除折扣項目，且相容省略 type 欄位的舊資料', () => {
    expect(
      isRegularProductItem({
        id: '1',
        type: 'item',
        name: '鮮奶',
        quantity: 1,
        unitPrice: 89,
        subtotal: 89,
        category: '餐飲',
      })
    ).toBe(true);

    expect(
      isRegularProductItem({
        id: '2',
        type: 'discount',
        name: '折價券',
        quantity: 1,
        unitPrice: -20,
        subtotal: -20,
        category: '餐飲',
      })
    ).toBe(false);

    // 舊資料省略 type 欄位時仍視為一般商品
    expect(
      isRegularProductItem({
        id: '3',
        name: '美式咖啡',
        quantity: 1,
        unitPrice: 45,
        subtotal: 45,
        category: '餐飲',
      } as any)
    ).toBe(true);
  });

  it('extractMerchantsWithProducts 應彙整各商店不重複商品數與總購買紀錄筆數（排除折扣）', () => {
    const merchants = extractMerchantsWithProducts(sampleExpenses);
    expect(merchants).toHaveLength(2);

    const familyMart = merchants.find((m) => m.merchant === '全家便利商店');
    expect(familyMart).toEqual({
      merchant: '全家便利商店',
      productCount: 2, // 拿鐵咖啡、茶葉蛋（排除會員折扣）
      recordCount: 4, // 拿鐵咖啡 3 次 + 茶葉蛋 1 次
    });

    const starbucks = merchants.find((m) => m.merchant === '星巴克');
    expect(starbucks).toEqual({
      merchant: '星巴克',
      productCount: 1,
      recordCount: 1,
    });
  });

  it('extractProductsByMerchant 應僅回傳指定商店的商品、購買次數與最新單價', () => {
    const products = extractProductsByMerchant(sampleExpenses, '全家便利商店');
    expect(products).toHaveLength(2);

    const latte = products.find((p) => p.name === '拿鐵咖啡');
    expect(latte).toEqual({
      name: '拿鐵咖啡',
      purchaseCount: 3,
      latestUnitPrice: 65,
      latestDate: '2026-11-01',
    });

    const egg = products.find((p) => p.name === '茶葉蛋');
    expect(egg).toEqual({
      name: '茶葉蛋',
      purchaseCount: 1,
      latestUnitPrice: 13,
      latestDate: '2026-10-05',
    });
  });

  it('buildProductPriceHistory 應嚴格隔離跨商店同名商品，並正確計算時間序、逐筆價差與摘要指標', () => {
    const result = buildProductPriceHistory(sampleExpenses, '全家便利商店', '拿鐵咖啡');

    expect(result.points).toHaveLength(3);
    expect(result.points.map((p) => p.date)).toEqual(['2026-09-10', '2026-10-05', '2026-11-01']);
    expect(result.points.map((p) => p.unitPrice)).toEqual([55, 60, 65]);
    expect(result.points.map((p) => p.diffFromPrevious)).toEqual([null, 5, 5]);
    expect(result.points[0].note).toBe('早班買咖啡');

    expect(result.summary).toEqual({
      purchaseCount: 3,
      latestPrice: 65,
      latestDate: '2026-11-01',
      minPrice: 55,
      minDate: '2026-09-10',
      maxPrice: 65,
      maxDate: '2026-11-01',
      firstPrice: 55,
      totalDiff: 10,
      changePercent: 18.2, // (65 - 55) / 55 * 100 = 18.1818... -> 18.2
    });
  });

  it('同日有多筆購買紀錄時應依 createdAt 升冪保留所有資料點，並正確處理降價與單筆邊界', () => {
    const sameDayExpenses: ExpenseRecord[] = [
      makeExpense(
        10,
        '2026-11-15',
        '全聯',
        [{ id: 'x2', type: 'item', name: '鮮奶', quantity: 1, unitPrice: 85, subtotal: 85, category: '餐飲' }],
        2000
      ),
      makeExpense(
        11,
        '2026-11-15',
        '全聯',
        [{ id: 'x1', type: 'item', name: '鮮奶', quantity: 1, unitPrice: 95, subtotal: 95, category: '餐飲' }],
        1000
      ),
    ];

    const result = buildProductPriceHistory(sameDayExpenses, '全聯', '鮮奶');
    expect(result.points.map((p) => p.unitPrice)).toEqual([95, 85]);
    expect(result.points.map((p) => p.diffFromPrevious)).toEqual([null, -10]);
    expect(result.summary.totalDiff).toBe(-10);
    expect(result.summary.changePercent).toBe(-10.5);

    // 單筆紀錄邊界
    const single = buildProductPriceHistory(sampleExpenses, '全家便利商店', '茶葉蛋');
    expect(single.summary.purchaseCount).toBe(1);
    expect(single.summary.latestPrice).toBe(13);
    expect(single.summary.totalDiff).toBeNull();
    expect(single.summary.changePercent).toBeNull();
  });
});

describe('PriceHistoryModal.vue 互動與圖表渲染測試', () => {
  beforeEach(() => {
    mockChartInstances.length = 0;
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
    }) as any;
  });

  const modalExpenses: ExpenseRecord[] = [
    makeExpense(1, '2026-09-01', '全家便利商店', [
      { id: '1', type: 'item', name: '拿鐵咖啡', quantity: 1, unitPrice: 55, subtotal: 55, category: '餐飲' },
    ]),
    makeExpense(2, '2026-11-01', '全家便利商店', [
      { id: '2', type: 'item', name: '拿鐵咖啡', quantity: 1, unitPrice: 65, subtotal: 65, category: '餐飲' },
    ]),
    makeExpense(3, '2026-10-15', '星巴克', [
      { id: '3', type: 'item', name: '美式咖啡', quantity: 1, unitPrice: 115, subtotal: 115, category: '餐飲' },
    ]),
  ];

  it('開啟時應繪製指定商店與產品的折線圖、顯示 2x2 摘要與降冪歷史清單，並支援透過 SelectModal 切換商店', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const app = createApp(PriceHistoryModal, {
      isOpen: true,
      expenses: modalExpenses,
      initialMerchant: '全家便利商店',
      initialProductName: '拿鐵咖啡',
    });

    try {
      app.mount(container);
      await nextTick();
      await nextTick();

      // 驗證初始商店與產品標籤
      expect(container.querySelector('[data-testid="selected-merchant-label"]')?.textContent?.trim()).toBe('全家便利商店');
      expect(container.querySelector('[data-testid="selected-product-label"]')?.textContent?.trim()).toBe('拿鐵咖啡');

      // 驗證摘要指標
      expect(container.querySelector('[data-testid="summary-latest-price"]')?.textContent).toContain('NT$ 65');
      expect(container.querySelector('[data-testid="summary-min-price"]')?.textContent).toContain('NT$ 55');
      expect(container.querySelector('[data-testid="summary-max-price"]')?.textContent).toContain('NT$ 65');
      expect(container.querySelector('[data-testid="summary-price-change"]')?.textContent?.trim()).toBe('+$10');

      // 驗證歷史購買紀錄依日期降冪呈現（最新 2026-11-01 在最上方）
      const rows = container.querySelectorAll('[data-testid="price-history-row"]');
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('2026-11-01');
      expect(rows[0].textContent).toContain('+$10');
      expect(rows[1].textContent).toContain('2026-09-01');
      expect(rows[1].textContent).toContain('首次');

      // 驗證 Chart.js 收到正確的折線圖設定
      expect(mockChartInstances.length).toBeGreaterThanOrEqual(1);
      const lastChart = mockChartInstances[mockChartInstances.length - 1];
      expect(lastChart.config.type).toBe('line');
      expect(lastChart.config.data.labels).toEqual(['2026-09-01', '2026-11-01']);
      expect(lastChart.config.data.datasets[0].data).toEqual([55, 65]);

      // 點擊「商店」按鈕切換至星巴克
      const pickMerchantBtn = container.querySelector('[data-testid="btn-pick-merchant"]') as HTMLButtonElement;
      pickMerchantBtn.click();
      await nextTick();

      const merchantOption = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('星巴克')
      );
      expect(merchantOption).toBeTruthy();
      merchantOption!.click();
      await nextTick();
      await nextTick();

      // 切換至星巴克後，應自動選取「美式咖啡」並顯示單筆提示
      expect(container.querySelector('[data-testid="selected-merchant-label"]')?.textContent?.trim()).toBe('星巴克');
      expect(container.querySelector('[data-testid="selected-product-label"]')?.textContent?.trim()).toBe('美式咖啡');
      expect(container.querySelector('[data-testid="single-point-notice"]')).toBeTruthy();
    } finally {
      app.unmount();
      container.remove();
    }
  });
});
