import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createApp } from 'vue';
import { ReportView } from '@/features/daily-report';
import {
  calculateFinancialSummary,
  calculateSummaryPercentages,
  formatSummaryPercentage,
  generateCategoryPieData,
  generateDetailPieData,
  generateStackedBarData,
  extractAvailableMonths,
} from '@/utils/report';
import * as db from '@/db';
import type { ExpenseRecord, IncomeRecord, MonthlyReward } from '@/types';
import * as dateUtils from '@/utils/date';

const mockChartInstances: any[] = [];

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

const mockExpensesData: ExpenseRecord[] = [
  {
    id: 1,
    date: '2024-11-02',
    merchant: '全聯福利中心',
    paymentMethod: '現金',
    totalAmount: 1200,
    isForeign: false,
    items: [
      {
        id: '1',
        type: 'item',
        name: '生活用品',
        quantity: 1,
        unitPrice: 1200,
        subtotal: 1200,
        category: '日常用品',
      },
    ],
    createdAt: 1,
    updatedAt: 1,
  },
];

const mockIncomesData: IncomeRecord[] = [
  {
    id: 1,
    date: '2024-11-05',
    source: '11月薪水',
    account: '玉山銀行',
    category: '薪資',
    amount: 50000,
    isForeign: false,
    createdAt: 2,
    updatedAt: 2,
  },
];

const mockRewardsData: MonthlyReward[] = [
  {
    id: 1,
    yearMonth: '2024-11',
    sourceName: '信用卡回饋',
    amount: 500,
    createdAt: 3,
  },
];

vi.mock('@/db', () => ({
  getExpenses: vi.fn().mockImplementation(() => Promise.resolve(mockExpensesData)),
  getIncomes: vi.fn().mockImplementation(() => Promise.resolve(mockIncomesData)),
  getRewards: vi.fn().mockImplementation(() => Promise.resolve(mockRewardsData)),
  addReward: vi.fn().mockImplementation(() => Promise.resolve(1)),
}));

describe('統計報表數據轉換核心模組 (report utility)', () => {
  describe('calculateFinancialSummary - 財務核心摘要計算', () => {
    it('當無任何收支與回饋記錄時，應安全回傳各項總和為 0 的財務摘要', () => {
      const summary = calculateFinancialSummary([], [], []);

      expect(summary).toEqual({
        totalIncome: 0,
        totalExpense: 0,
        balance: 0,
      });
    });

    it('僅有收入與回饋時，總進帳應包含收入金額與回饋金額，且結餘等於總進帳', () => {
      const mockIncomes: IncomeRecord[] = [
        {
          date: '2024-11-05',
          source: '11月正職薪資',
          account: '玉山銀行',
          category: '薪資',
          amount: 52000,
          isForeign: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          date: '2024-11-15',
          source: '技術顧問兼職',
          account: 'LINE Bank',
          category: '兼職',
          amount: 15000,
          isForeign: false,
          createdAt: 2,
          updatedAt: 2,
        },
      ];

      const mockRewards: MonthlyReward[] = [
        {
          yearMonth: '2024-11',
          sourceName: '玉山 Pi 點數',
          amount: 650,
          createdAt: 3,
        },
        {
          yearMonth: '2024-11',
          sourceName: 'LINE POINTS',
          amount: 320,
          createdAt: 4,
        },
      ];

      const summary = calculateFinancialSummary([], mockIncomes, mockRewards);

      expect(summary.totalIncome).toBe(67970);
      expect(summary.totalExpense).toBe(0);
      expect(summary.balance).toBe(67970);
    });

    it('僅有支出記錄時，總進帳為 0，結餘應為負數赤字', () => {
      const mockExpenses: ExpenseRecord[] = [
        {
          date: '2024-11-02',
          merchant: '全聯福利中心',
          paymentMethod: '現金',
          totalAmount: 1250,
          isForeign: false,
          items: [
            {
              id: 'item-1',
              type: 'item',
              name: '鮮奶',
              quantity: 2,
              unitPrice: 90,
              subtotal: 180,
              category: '飲食',
            },
            {
              id: 'item-2',
              type: 'item',
              name: '其他日用品',
              quantity: 1,
              unitPrice: 1070,
              subtotal: 1070,
              category: '日用品',
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
        {
          date: '2024-11-10',
          merchant: '台灣高鐵',
          paymentMethod: '信用卡',
          totalAmount: 2980,
          isForeign: false,
          items: [
            {
              id: 'item-3',
              type: 'item',
              name: '高鐵來回票',
              quantity: 2,
              unitPrice: 1490,
              subtotal: 2980,
              category: '交通',
            },
          ],
          createdAt: 2,
          updatedAt: 2,
        },
      ];

      const summary = calculateFinancialSummary(mockExpenses, [], []);

      expect(summary.totalIncome).toBe(0);
      expect(summary.totalExpense).toBe(4230);
      expect(summary.balance).toBe(-4230);
    });

    it('綜合收支與回饋計算，應正確計算盈餘 (正數結餘) 與赤字 (負數結餘)', () => {
      const mockIncomes: IncomeRecord[] = [
        {
          date: '2024-11-05',
          source: '薪資',
          account: '玉山銀行',
          category: '薪資',
          amount: 50000,
          isForeign: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      const mockRewards: MonthlyReward[] = [
        {
          yearMonth: '2024-11',
          sourceName: '信用卡回饋',
          amount: 500,
          createdAt: 2,
        },
      ];

      const mockExpensesA: ExpenseRecord[] = [
        {
          date: '2024-11-06',
          merchant: '商場',
          paymentMethod: '信用卡',
          totalAmount: 30000,
          isForeign: false,
          items: [],
          createdAt: 3,
          updatedAt: 3,
        },
      ];
      const summaryA = calculateFinancialSummary(mockExpensesA, mockIncomes, mockRewards);
      expect(summaryA.totalIncome).toBe(50500);
      expect(summaryA.totalExpense).toBe(30000);
      expect(summaryA.balance).toBe(20500);

      const mockExpensesB: ExpenseRecord[] = [
        {
          date: '2024-11-06',
          merchant: '電器行',
          paymentMethod: '信用卡',
          totalAmount: 65000,
          isForeign: false,
          items: [],
          createdAt: 4,
          updatedAt: 4,
        },
      ];
      const summaryB = calculateFinancialSummary(mockExpensesB, mockIncomes, mockRewards);
      expect(summaryB.totalIncome).toBe(50500);
      expect(summaryB.totalExpense).toBe(65000);
      expect(summaryB.balance).toBe(-14500);
    });
  });

  describe('generateCategoryPieData - 收支分類圓餅圖資料轉換', () => {
    it('當無資料時，應回傳安全空資料結構，不應拋出錯誤', () => {
      const expensePie = generateCategoryPieData([], [], 'expense');
      expect(expensePie.labels).toEqual([]);
      expect(expensePie.datasets).toHaveLength(1);
      expect(expensePie.datasets[0].data).toEqual([]);
      expect(expensePie.datasets[0].backgroundColor).toEqual([]);

      const incomePie = generateCategoryPieData([], [], 'income');
      expect(incomePie.labels).toEqual([]);
      expect(incomePie.datasets).toHaveLength(1);
      expect(incomePie.datasets[0].data).toEqual([]);
      expect(incomePie.datasets[0].backgroundColor).toEqual([]);
    });

    it('支出模式 (mode === "expense")：應依品項 (items) 的分類加總金額，並能正確處理折扣項', () => {
      const mockExpenses: ExpenseRecord[] = [
        {
          date: '2024-11-01',
          merchant: '餐廳與咖啡廳',
          paymentMethod: '現金',
          totalAmount: 550,
          isForeign: false,
          items: [
            {
              id: '1',
              type: 'item',
              name: '午餐定食',
              quantity: 1,
              unitPrice: 350,
              subtotal: 350,
              category: '餐飲',
            },
            {
              id: '2',
              type: 'item',
              name: '美式咖啡',
              quantity: 1,
              unitPrice: 200,
              subtotal: 200,
              category: '餐飲',
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
        {
          date: '2024-11-02',
          merchant: '日系服飾店',
          paymentMethod: '信用卡',
          totalAmount: 1800,
          isForeign: false,
          items: [
            {
              id: '3',
              type: 'item',
              name: '羽絨外套',
              quantity: 1,
              unitPrice: 2000,
              subtotal: 2000,
              category: '服飾',
            },
            {
              id: '4',
              type: 'discount',
              name: '週年慶現折',
              quantity: 1,
              unitPrice: -200,
              subtotal: -200,
              category: '服飾',
            },
          ],
          createdAt: 2,
          updatedAt: 2,
        },
        {
          date: '2024-11-03',
          merchant: '捷運站',
          paymentMethod: '悠遊卡',
          totalAmount: 150,
          isForeign: false,
          items: [
            {
              id: '5',
              type: 'item',
              name: '悠遊卡加值',
              quantity: 1,
              unitPrice: 150,
              subtotal: 150,
              category: '交通',
            },
          ],
          createdAt: 3,
          updatedAt: 3,
        },
      ];

      const pieData = generateCategoryPieData(mockExpenses, [], 'expense');

      expect(pieData.labels).toContain('餐飲');
      expect(pieData.labels).toContain('服飾');
      expect(pieData.labels).toContain('交通');

      const foodIndex = pieData.labels.indexOf('餐飲');
      const clothingIndex = pieData.labels.indexOf('服飾');
      const trafficIndex = pieData.labels.indexOf('交通');

      expect(pieData.datasets[0].data[foodIndex]).toBe(550);
      expect(pieData.datasets[0].data[clothingIndex]).toBe(1800);
      expect(pieData.datasets[0].data[trafficIndex]).toBe(150);

      expect(pieData.datasets[0].backgroundColor).toHaveLength(pieData.labels.length);
      pieData.datasets[0].backgroundColor.forEach((color) => {
        expect(typeof color).toBe('string');
        expect(color.length).toBeGreaterThan(0);
      });
    });

    it('支出模式 (mode === "expense")：當某分類經折扣扣減後淨額小於或等於 0 時，不應出現負值或 0 切片', () => {
      const mockExpenses: ExpenseRecord[] = [
        {
          id: 1,
          date: '2024-11-12',
          merchant: '咖啡廳',
          paymentMethod: '現金',
          totalAmount: 100,
          isForeign: false,
          items: [
            {
              id: 'i1',
              type: 'item',
              name: '拿鐵',
              quantity: 1,
              unitPrice: 150,
              subtotal: 150,
              category: '餐飲',
            },
            {
              id: 'd1',
              type: 'discount',
              name: '折價券',
              quantity: 1,
              unitPrice: -50,
              subtotal: -50,
              category: '其他',
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
      ];

      const pieData = generateCategoryPieData(mockExpenses, [], 'expense');

      expect(pieData.labels).toEqual(['餐飲']);
      expect(pieData.datasets[0].data).toEqual([150]);
      expect(pieData.labels).not.toContain('其他');
    });

    it('收入模式 (mode === "income")：應依收入記錄的 category 加總金額', () => {
      const mockIncomes: IncomeRecord[] = [
        {
          date: '2024-11-05',
          source: '11月薪水',
          account: '玉山銀行',
          category: '薪資',
          amount: 50000,
          isForeign: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          date: '2024-11-10',
          source: '股票股利',
          account: '國泰世華',
          category: '投資',
          amount: 8000,
          isForeign: false,
          createdAt: 2,
          updatedAt: 2,
        },
        {
          date: '2024-11-20',
          source: '季獎金',
          account: '玉山銀行',
          category: '獎金',
          amount: 20000,
          isForeign: false,
          createdAt: 3,
          updatedAt: 3,
        },
        {
          date: '2024-11-25',
          source: '兼職講師費',
          account: '玉山銀行',
          category: '兼職',
          amount: 6000,
          isForeign: false,
          createdAt: 4,
          updatedAt: 4,
        },
        {
          date: '2024-11-28',
          source: '朋友還款',
          account: 'LINE Bank',
          category: '轉帳',
          amount: 3500,
          isForeign: false,
          createdAt: 5,
          updatedAt: 5,
        },
        {
          date: '2024-11-30',
          source: '全勤獎金',
          account: '玉山銀行',
          category: '獎金',
          amount: 3000,
          isForeign: false,
          createdAt: 6,
          updatedAt: 6,
        },
      ];

      const pieData = generateCategoryPieData([], mockIncomes, 'income');

      expect(pieData.labels).toContain('薪資');
      expect(pieData.labels).toContain('投資');
      expect(pieData.labels).toContain('獎金');
      expect(pieData.labels).toContain('兼職');
      expect(pieData.labels).toContain('轉帳');

      const salaryIdx = pieData.labels.indexOf('薪資');
      const investIdx = pieData.labels.indexOf('投資');
      const bonusIdx = pieData.labels.indexOf('獎金');
      const partTimeIdx = pieData.labels.indexOf('兼職');
      const transferIdx = pieData.labels.indexOf('轉帳');

      expect(pieData.datasets[0].data[salaryIdx]).toBe(50000);
      expect(pieData.datasets[0].data[investIdx]).toBe(8000);
      expect(pieData.datasets[0].data[bonusIdx]).toBe(23000);
      expect(pieData.datasets[0].data[partTimeIdx]).toBe(6000);
      expect(pieData.datasets[0].data[transferIdx]).toBe(3500);

      expect(pieData.datasets[0].backgroundColor).toHaveLength(5);
    });
  });

  describe('generateStackedBarData - 0 軸正負堆疊長條圖資料轉換', () => {
    it('當無任何資料且未指定月份時，應回傳空 labels 與空 datasets', () => {
      const result = generateStackedBarData([], [], []);
      expect(result.labels).toEqual([]);
      expect(result.datasets).toEqual([]);
    });

    it('未指定 months 參數時，應自動從消費、收入與回饋中提取所有月份並依時間升冪排序', () => {
      const mockExpenses: ExpenseRecord[] = [
        {
          date: '2024-11-15',
          merchant: '超市',
          paymentMethod: '現金',
          totalAmount: 500,
          isForeign: false,
          items: [
            {
              id: '1',
              type: 'item',
              name: '用品',
              quantity: 1,
              unitPrice: 500,
              subtotal: 500,
              category: '日用品',
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
      ];

      const mockIncomes: IncomeRecord[] = [
        {
          date: '2024-09-10',
          source: '薪資',
          account: '銀行',
          category: '薪資',
          amount: 40000,
          isForeign: false,
          createdAt: 2,
          updatedAt: 2,
        },
      ];

      const mockRewards: MonthlyReward[] = [
        {
          yearMonth: '2024-10',
          sourceName: '回饋點數',
          amount: 300,
          createdAt: 3,
        },
      ];

      const result = generateStackedBarData(mockExpenses, mockIncomes, mockRewards);

      expect(result.labels).toEqual(['2024-09', '2024-10', '2024-11']);
    });

    it('若有指定 months 參數，應嚴格依照指定月份清單生成 labels，無資料月份數值填 0', () => {
      const mockIncomes: IncomeRecord[] = [
        {
          date: '2024-08-01', // 不在指定月份範圍
          source: '8月獎金',
          account: '銀行',
          category: '獎金',
          amount: 5000,
          isForeign: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          date: '2024-10-05',
          source: '10月薪水',
          account: '銀行',
          category: '薪資',
          amount: 50000,
          isForeign: false,
          createdAt: 2,
          updatedAt: 2,
        },
      ];

      const specifiedMonths = ['2024-10', '2024-11', '2024-12'];
      const result = generateStackedBarData([], mockIncomes, [], specifiedMonths);

      expect(result.labels).toEqual(['2024-10', '2024-11', '2024-12']);

      const salaryDataset = result.datasets.find((d) => d.label === '收入 - 薪資');
      expect(salaryDataset).toBeDefined();
      expect(salaryDataset?.data).toEqual([50000, 0, 0]);
    });

    it('並排雙柱堆疊驗證：收入分類與回饋位於左柱 (stack: income) 且為正數，支出分類位於右柱 (stack: expense) 且為正數', () => {
      const mockExpenses: ExpenseRecord[] = [
        {
          date: '2024-10-02',
          merchant: '餐廳',
          paymentMethod: '現金',
          totalAmount: 1200,
          isForeign: false,
          items: [
            {
              id: '1',
              type: 'item',
              name: '餐點',
              quantity: 1,
              unitPrice: 1200,
              subtotal: 1200,
              category: '餐飲',
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
        {
          date: '2024-10-15',
          merchant: '捷運',
          paymentMethod: '信用卡',
          totalAmount: 800,
          isForeign: false,
          items: [
            {
              id: '2',
              type: 'item',
              name: '定期票',
              quantity: 1,
              unitPrice: 800,
              subtotal: 800,
              category: '交通',
            },
          ],
          createdAt: 2,
          updatedAt: 2,
        },
        {
          date: '2024-11-05',
          merchant: '早午餐',
          paymentMethod: '現金',
          totalAmount: 600,
          isForeign: false,
          items: [
            {
              id: '3',
              type: 'item',
              name: '早餐',
              quantity: 1,
              unitPrice: 600,
              subtotal: 600,
              category: '餐飲',
            },
          ],
          createdAt: 3,
          updatedAt: 3,
        },
      ];

      const mockIncomes: IncomeRecord[] = [
        {
          date: '2024-10-05',
          source: '10月薪資',
          account: '玉山銀行',
          category: '薪資',
          amount: 50000,
          isForeign: false,
          createdAt: 4,
          updatedAt: 4,
        },
        {
          date: '2024-11-05',
          source: '11月薪資',
          account: '玉山銀行',
          category: '薪資',
          amount: 52000,
          isForeign: false,
          createdAt: 5,
          updatedAt: 5,
        },
        {
          date: '2024-11-20',
          source: '業外兼職',
          account: 'LINE Bank',
          category: '兼職',
          amount: 8000,
          isForeign: false,
          createdAt: 6,
          updatedAt: 6,
        },
      ];

      const mockRewards: MonthlyReward[] = [
        {
          yearMonth: '2024-10',
          sourceName: '信用卡回饋',
          amount: 500,
          createdAt: 7,
        },
        {
          yearMonth: '2024-11',
          sourceName: '點數回饋',
          amount: 750,
          createdAt: 8,
        },
      ];

      const months = ['2024-10', '2024-11'];
      const result = generateStackedBarData(mockExpenses, mockIncomes, mockRewards, months);

      expect(result.labels).toEqual(['2024-10', '2024-11']);

      const foodDs = result.datasets.find((ds) => ds.label === '支出 - 餐飲');
      expect(foodDs).toBeDefined();
      expect(foodDs?.stack).toBe('expense');
      expect(foodDs?.data).toEqual([1200, 600]);
      foodDs?.data.forEach((val) => {
        expect(val).toBeGreaterThanOrEqual(0);
      });

      const trafficDs = result.datasets.find((ds) => ds.label === '支出 - 交通');
      expect(trafficDs).toBeDefined();
      expect(trafficDs?.stack).toBe('expense');
      expect(trafficDs?.data).toEqual([800, 0]);

      const salaryDs = result.datasets.find((ds) => ds.label === '收入 - 薪資');
      expect(salaryDs).toBeDefined();
      expect(salaryDs?.stack).toBe('income');
      expect(salaryDs?.data).toEqual([50000, 52000]);
      salaryDs?.data.forEach((val) => {
        expect(val).toBeGreaterThanOrEqual(0);
      });

      const partTimeDs = result.datasets.find((ds) => ds.label === '收入 - 兼職');
      expect(partTimeDs).toBeDefined();
      expect(partTimeDs?.stack).toBe('income');
      expect(partTimeDs?.data).toEqual([0, 8000]);

      const rewardDs = result.datasets.find((ds) => ds.label === '每月回饋');
      expect(rewardDs).toBeDefined();
      expect(rewardDs?.stack).toBe('income');
      expect(rewardDs?.data).toEqual([500, 750]);
      rewardDs?.data.forEach((val) => {
        expect(val).toBeGreaterThanOrEqual(0);
      });
    });
  });

  describe('extractAvailableMonths (月份擷取排序輔助函式)', () => {
    it('案例 1：基本去重與來源整合 - 能從支出、收入與回饋多來源中正確擷取 YYYY-MM 並去重，且預設依月份降冪排序 (desc)', () => {
      const expenses = [
        { date: '2025-10-15' },
        { date: '2025-10-28' }, // 重複月份 2025-10
        { date: '2025-11-02' },
      ] as ExpenseRecord[];
      const incomes = [
        { date: '2025-09-05' },
        { date: '2025-10-10' }, // 與支出重複月份 2025-10
      ] as IncomeRecord[];
      const rewards = [
        { yearMonth: '2025-11' }, // 與支出重複月份 2025-11
        { yearMonth: '2025-12' },
      ] as MonthlyReward[];

      const result = extractAvailableMonths(expenses, incomes, rewards);

      expect(result).toEqual(['2025-12', '2025-11', '2025-10', '2025-09']);
    });

    it('案例 2：排序方向支援 - 支援 order="asc" (升冪) 與 order="desc" (降冪)，跨年度時能正確維持時間軸時序', () => {
      const expenses = [
        { date: '2026-02-15' },
        { date: '2025-11-20' },
      ] as ExpenseRecord[];
      const incomes = [
        { date: '2025-12-05' },
        { date: '2026-01-10' },
      ] as IncomeRecord[];

      const ascResult = extractAvailableMonths(expenses, incomes, [], { order: 'asc' });
      expect(ascResult).toEqual(['2025-11', '2025-12', '2026-01', '2026-02']);

      const descResult = extractAvailableMonths(expenses, incomes, [], { order: 'desc' });
      expect(descResult).toEqual(['2026-02', '2026-01', '2025-12', '2025-11']);
    });

    it('案例 3：額外月份納入支援 - 傳入 extraMonths 時能強制納入指定月份，並與既有記錄自動去重與排序', () => {
      const expenses = [
        { date: '2025-08-15' },
        { date: '2025-09-10' },
      ] as ExpenseRecord[];
      const currentMonth = '2025-10';
      const selectedMonth = '2025-09';
      const customMonth = '2025-11';

      const result = extractAvailableMonths(expenses, [], [], {
        order: 'desc',
        extraMonths: [currentMonth, selectedMonth, customMonth, '2025-08'], // 包含重複項
      });

      expect(result).toEqual(['2025-11', '2025-10', '2025-09', '2025-08']);
    });

    it('案例 4：邊界空值安全處理 - 面對無參數、空陣列、null、undefined 或陣列內含空物件時安全回傳不拋錯', () => {
      expect(extractAvailableMonths()).toEqual([]);

      expect(extractAvailableMonths([], [], [])).toEqual([]);

      expect(extractAvailableMonths(null, undefined, null)).toEqual([]);

      const dirtyExpenses = [null, undefined, {}, { date: undefined }, { date: '' }] as any;
      const dirtyIncomes = [undefined, { date: null }] as any;
      const dirtyRewards = [{}, { yearMonth: undefined }] as any;
      expect(extractAvailableMonths(dirtyExpenses, dirtyIncomes, dirtyRewards)).toEqual([]);

      const withExtraOnly = extractAvailableMonths(null, null, null, {
        extraMonths: ['2025-06', null, undefined, ''],
      });
      expect(withExtraOnly).toEqual(['2025-06']);
    });

    it('案例 5：異常與髒資料格式防禦 - 能嚴格過濾非 YYYY-MM 格式、畸形月份 (如 2025-13) 與非法字串，保留有效月份', () => {
      const malformedExpenses = [
        { date: 'not-a-date' },
        { date: '2025' },
        { date: '2025/11/01' }, // 非標準連字號格式
        { date: '2025-00-10' }, // 非法月份 00
        { date: '2025-13-10' }, // 非法月份 13
        { date: '2025-14-99' }, // 非法月份 14
        { date: '2025-05-20' }, // 合法有效
        { date: '2025-05-25' }, // 合法有效（同月份重複）
      ] as any;

      const malformedRewards = [
        { yearMonth: 'abc-xyz' },
        { yearMonth: '2025-99' },
        { yearMonth: '2025-06' }, // 合法有效
      ] as any;

      const dirtyExtraMonths = [
        'invalid-month',
        '2025-999',
        null,
        undefined,
        '',
        '   ',
        '2025-07', // 合法有效
      ];

      const result = extractAvailableMonths(malformedExpenses, [], malformedRewards, {
        extraMonths: dirtyExtraMonths,
        order: 'asc',
      });

      expect(result).toEqual(['2025-05', '2025-06', '2025-07']);
    });
  });

  describe('calculateSummaryPercentages & formatSummaryPercentage - 摘要百分比計算', () => {
    it('有總進帳且盈餘時，應以總進帳為 100% 基準計算各項百分比並格式化至小數點後 1 位', () => {
      const rates = calculateSummaryPercentages({
        totalIncome: 50000,
        totalExpense: 12500,
        balance: 37500,
      });

      expect(rates.expenseRate).toBeCloseTo(25, 5);
      expect(rates.incomeRate).toBe(100);
      expect(rates.balanceRate).toBeCloseTo(75, 5);

      expect(formatSummaryPercentage(rates.expenseRate)).toBe('25.0%');
      expect(formatSummaryPercentage(rates.incomeRate)).toBe('100.0%');
      expect(formatSummaryPercentage(rates.balanceRate)).toBe('75.0%');
    });

    it('超支（赤字）時，支出百分比應超過 100%，當期結餘百分比應為負值', () => {
      const rates = calculateSummaryPercentages({
        totalIncome: 40000,
        totalExpense: 50000,
        balance: -10000,
      });

      expect(formatSummaryPercentage(rates.expenseRate)).toBe('125.0%');
      expect(formatSummaryPercentage(rates.incomeRate)).toBe('100.0%');
      expect(formatSummaryPercentage(rates.balanceRate)).toBe('-25.0%');
    });

    it('無進帳（totalIncome <= 0）時，各項比率應回傳 null 並格式化為「—」', () => {
      const rates = calculateSummaryPercentages({
        totalIncome: 0,
        totalExpense: 3200,
        balance: -3200,
      });

      expect(rates).toEqual({
        expenseRate: null,
        incomeRate: null,
        balanceRate: null,
      });
      expect(formatSummaryPercentage(rates.expenseRate)).toBe('—');
      expect(formatSummaryPercentage(rates.incomeRate)).toBe('—');
      expect(formatSummaryPercentage(rates.balanceRate)).toBe('—');
    });

    it('極小負數四捨五入至小數點後 1 位時，應正規化為 0.0% 而非 -0.0%', () => {
      expect(formatSummaryPercentage(-0.01)).toBe('0.0%');
    });
  });

  describe('generateCategoryPieData (targetMonth) & generateDetailPieData', () => {
    const sampleExpenses: ExpenseRecord[] = [
      {
        id: 1,
        date: '2026-11-02',
        merchant: '全家便利商店',
        paymentMethod: '現金',
        totalAmount: 195,
        isForeign: false,
        items: [
          {
            id: 'i1',
            type: 'item',
            name: '美式咖啡',
            quantity: 1,
            unitPrice: 120,
            subtotal: 120,
            category: '餐飲',
          },
          {
            id: 'i2',
            type: 'item',
            name: '飯糰',
            quantity: 1,
            unitPrice: 80,
            subtotal: 80,
            category: '餐飲',
          },
          {
            id: 'd1',
            type: 'discount',
            name: '自備杯折抵',
            quantity: 1,
            unitPrice: -5,
            subtotal: -5,
            category: '餐飲',
          },
        ],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 2,
        date: '2026-11-05',
        merchant: '全聯',
        paymentMethod: '信用卡',
        totalAmount: 2700,
        isForeign: false,
        items: [
          {
            id: 'i3',
            type: 'item',
            name: '鮮奶',
            quantity: 1,
            unitPrice: 200,
            subtotal: 200,
            category: '日用品',
          },
          {
            id: 'i4',
            type: 'item',
            name: '洗衣精',
            quantity: 1,
            unitPrice: 350,
            subtotal: 350,
            category: '日用品',
          },
          {
            id: 'i5',
            type: 'item',
            name: '牛排',
            quantity: 1,
            unitPrice: 900,
            subtotal: 900,
            category: '餐飲',
          },
          {
            id: 'i6',
            type: 'item',
            name: '水果禮盒',
            quantity: 1,
            unitPrice: 1250,
            subtotal: 1250,
            category: '送禮',
          },
        ],
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 3,
        date: '2026-11-10',
        merchant: '高鐵',
        paymentMethod: '信用卡',
        totalAmount: 1490,
        isForeign: false,
        items: [
          {
            id: 'i7',
            type: 'item',
            name: '高鐵車票',
            quantity: 1,
            unitPrice: 1490,
            subtotal: 1490,
            category: '交通',
          },
        ],
        createdAt: 3,
        updatedAt: 3,
      },
      {
        id: 4,
        date: '2026-10-20',
        merchant: '十月商店',
        paymentMethod: '現金',
        totalAmount: 9999,
        isForeign: false,
        items: [
          {
            id: 'i8',
            type: 'item',
            name: '十月大筆消費',
            quantity: 1,
            unitPrice: 9999,
            subtotal: 9999,
            category: '其他',
          },
        ],
        createdAt: 4,
        updatedAt: 4,
      },
    ];

    it('generateCategoryPieData 傳入 targetMonth 時，應僅統計該月份分類', () => {
      const novPie = generateCategoryPieData(sampleExpenses, [], 'expense', '2026-11');
      expect(novPie.labels).toContain('餐飲');
      expect(novPie.labels).toContain('交通');
      expect(novPie.labels).not.toContain('其他');
    });

    it('generateDetailPieData 支出模式：依每筆正向商品明細作圖，標籤格式為「名稱 (商家 日期)」，超過 5 筆保留前 5 大其餘加總為「其他」', () => {
      const pie = generateDetailPieData(sampleExpenses, [], 'expense', {
        targetMonth: '2026-11',
        topN: 5,
      });

      expect(pie.labels).toEqual([
        '高鐵車票 (高鐵 11/10)',
        '水果禮盒 (全聯 11/05)',
        '牛排 (全聯 11/05)',
        '洗衣精 (全聯 11/05)',
        '鮮奶 (全聯 11/05)',
        '其他',
      ]);
      expect(pie.datasets[0].data).toEqual([1490, 1250, 900, 350, 200, 200]);
      expect(pie.datasets[0].backgroundColor).toHaveLength(6);
    });

    it('generateDetailPieData 項目數 <= 5 時應全部保留且不產生「其他」切片', () => {
      const onlyFirstExpense = [sampleExpenses[0]];
      const pie = generateDetailPieData(onlyFirstExpense, [], 'expense', {
        targetMonth: '2026-11',
        topN: 5,
      });

      expect(pie.labels).toEqual([
        '美式咖啡 (全家便利商店 11/02)',
        '飯糰 (全家便利商店 11/02)',
      ]);
      expect(pie.datasets[0].data).toEqual([120, 80]);
      expect(pie.labels).not.toContain('其他');
    });

    it('generateDetailPieData 收入模式：依每筆收入作圖，超過 5 筆保留前 5 大其餘加總為「其他」', () => {
      const sampleIncomes: IncomeRecord[] = [
        { date: '2026-11-05', source: '正職薪資', category: '薪資', amount: 50000, isForeign: false, createdAt: 1, updatedAt: 1 },
        { date: '2026-11-08', source: '接案 A', category: '兼職', amount: 12000, isForeign: false, createdAt: 2, updatedAt: 2 },
        { date: '2026-11-12', source: '股利發放', category: '投資', amount: 8000, isForeign: false, createdAt: 3, updatedAt: 3 },
        { date: '2026-11-15', source: '講師費', category: '兼職', amount: 6000, isForeign: false, createdAt: 4, updatedAt: 4 },
        { date: '2026-11-18', source: '二手拍賣', category: '其他', amount: 2500, isForeign: false, createdAt: 5, updatedAt: 5 },
        { date: '2026-11-20', source: '朋友分帳', category: '轉帳', amount: 900, isForeign: false, createdAt: 6, updatedAt: 6 },
        { date: '2026-11-22', source: '銀行利息', category: '投資', amount: 300, isForeign: false, createdAt: 7, updatedAt: 7 },
        { date: '2026-10-05', source: '十月薪資', category: '薪資', amount: 99000, isForeign: false, createdAt: 8, updatedAt: 8 },
      ];

      const pie = generateDetailPieData([], sampleIncomes, 'income', {
        targetMonth: '2026-11',
        topN: 5,
      });

      expect(pie.labels).toEqual([
        '正職薪資 (11/05)',
        '接案 A (11/08)',
        '股利發放 (11/12)',
        '講師費 (11/15)',
        '二手拍賣 (11/18)',
        '其他',
      ]);
      expect(pie.datasets[0].data).toEqual([50000, 12000, 8000, 6000, 2500, 1200]);
    });
  });
});

describe.skip('ReportView.vue - 報表元件圖表動態渲染與假 SVG 排除驗證', () => {
  beforeEach(() => {
    mockChartInstances.length = 0;
    if (typeof HTMLCanvasElement !== 'undefined') {
      HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
        fillRect: vi.fn(),
        clearRect: vi.fn(),
        getImageData: vi.fn(() => ({ data: new Array(4) })),
        putImageData: vi.fn(),
        createImageData: vi.fn(() => []),
        setTransform: vi.fn(),
        drawImage: vi.fn(),
        save: vi.fn(),
        fillText: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        closePath: vi.fn(),
        stroke: vi.fn(),
        translate: vi.fn(),
        scale: vi.fn(),
        rotate: vi.fn(),
        arc: vi.fn(),
        fill: vi.fn(),
        measureText: vi.fn(() => ({ width: 0 })),
        transform: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
      });
    }
  });

  function mountReportView() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const app = createApp(ReportView);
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

  async function flushAsyncWork() {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  it('長條圖區塊內應包含真實的 <canvas> 元素，且 DOM 中至少存在 2 個 canvas (圓餅圖與長條圖)', async () => {
    const { container, cleanup } = mountReportView();
    await flushAsyncWork();

    try {
      const allCards = Array.from(container.querySelectorAll('div'));
      const barCard = allCards.find((card) =>
        card.textContent?.includes('每月收支')
      );
      expect(barCard).toBeDefined();

      const barCanvas = barCard?.querySelector('canvas');
      expect(barCanvas).not.toBeNull();

      const canvases = container.querySelectorAll('canvas');
      expect(canvases.length).toBeGreaterThanOrEqual(2);
    } finally {
      cleanup();
    }
  });

  it('載入收支資料後，預設帶入今年區間且點擊「全部」後應正確顯示歷史月份 2024-11 並初始化 0 軸堆疊長條圖', async () => {
    const { container, cleanup } = mountReportView();
    await flushAsyncWork();

    try {
      const currentYear = new Date().getFullYear();
      const startInput = container.querySelector('#report-start-month') as HTMLInputElement;
      const endInput = container.querySelector('#report-end-month') as HTMLInputElement;
      expect(startInput?.value).toBe(`${currentYear}-01`);
      expect(endInput?.value).toBe(`${currentYear}-12`);

      let barChartInstance = mockChartInstances.find(
        (inst) => inst.config?.type === 'bar'
      );
      expect(barChartInstance).toBeDefined();
      expect(barChartInstance.config.data.labels).toHaveLength(12);
      expect(barChartInstance.config.data.labels).not.toContain('2024-11');

      const allBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === '全部'
      );
      expect(allBtn).toBeDefined();
      allBtn!.click();
      await flushAsyncWork();

      barChartInstance = mockChartInstances
        .filter((inst) => inst.config?.type === 'bar')
        .pop();
      expect(barChartInstance).toBeDefined();

      expect(barChartInstance.config.data).toBeDefined();
      expect(barChartInstance.config.data.labels).toContain('2024-11');

      const datasets = barChartInstance.config.data.datasets;
      expect(datasets.length).toBeGreaterThan(0);
      datasets.forEach((ds: any) => {
        expect(['income', 'expense']).toContain(ds.stack);
      });

      expect(barChartInstance.config.options?.scales?.x?.stacked).toBe(true);
      expect(barChartInstance.config.options?.scales?.y?.stacked).toBe(true);
      expect(barChartInstance.config.options?.scales?.y?.beginAtZero).toBe(true);

      const legendGroups = container.querySelector('[data-testid="bar-legend-groups"]');
      expect(legendGroups).not.toBeNull();
      expect(legendGroups?.textContent).toContain('收入：');
      expect(legendGroups?.textContent).toContain('支出：');
      expect(legendGroups?.textContent).toContain('回饋：');
      expect(legendGroups?.textContent).toContain('每月回饋');
    } finally {
      cleanup();
    }
  });

  it('當組件多次更新載入資料時，既有長條圖實例應被安全銷毀 (destroy) 以防止重複堆疊與記憶體洩漏', async () => {
    const { container, cleanup } = mountReportView();
    await flushAsyncWork();

    try {
      const initialBarChart = mockChartInstances.find(
        (inst) => inst.config?.type === 'bar'
      );
      expect(initialBarChart).toBeDefined();

      const rangeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('近3月')
      );
      if (rangeBtn) {
        rangeBtn.click();
        await flushAsyncWork();
        expect(initialBarChart.destroy).toHaveBeenCalled();
      }
    } finally {
      cleanup();
    }
  });

  describe('規格 v1.4: ReportView 本地時區防護 (Timezone Safeguard)', () => {
    it('在跨月邊界的清晨時區下，ReportView 財務摘要預設選中月份應為本地時區年月而非 UTC 年月', async () => {
      // 模擬跨月邊界：本地時間 (台灣 GMT+8) 為 2026-11-01 02:30:00，此時 UTC 為 2026-10-31 18:30:00 (10月份)
      // 規格要求必須依本地時區採用 2026-11 (getCurrentMonthString())
      const fakeDate = new Date('2026-11-01T02:30:00+08:00');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(fakeDate);

      const expectedLocalMonth = `${fakeDate.getFullYear()}-${String(fakeDate.getMonth() + 1).padStart(2, '0')}`;

      try {
        const { container, cleanup } = mountReportView();
        await flushAsyncWork();

        try {
          const monthSelect = container.querySelector<HTMLSelectElement>('#summary-month-select');
          expect(monthSelect, '應存在 #summary-month-select 財務摘要月份選單').not.toBeNull();
          expect(
            monthSelect?.value,
            'ReportView 財務摘要月份選單預設值應為本地時區年月 (2026-11)，不得因 UTC 跨月偏差誤為 2026-10'
          ).toBe(expectedLocalMonth);
        } finally {
          cleanup();
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('規格 v1.5: 報表快速月份區間調用時區模組 (ReportView Quick Range ShiftMonth)', () => {
    it('點擊「近3月」快選按鈕時，起訖月份區間正確設置為當前月份及其前 2 個月，且透過 shiftMonth 運算以避免時區月差', async () => {
      const fakeDate = new Date('2026-03-15T12:00:00+08:00');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(fakeDate);

      const shiftMonthSpy = vi.spyOn(dateUtils, 'shiftMonth');

      try {
        const { container, cleanup } = mountReportView();
        await flushAsyncWork();

        try {
          const quickRangeBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
          const btn3Months = quickRangeBtns.find(
            (b) => b.textContent?.trim() === '近3月' || b.textContent?.trim() === '近3個月'
          );
          expect(btn3Months, '應存在「近3月」快選按鈕').toBeDefined();

          btn3Months!.click();
          await flushAsyncWork();

          expect(
            shiftMonthSpy,
            '點擊「近3月」快選按鈕時，應調用 shiftMonth 進行時區安全之月份位移運算'
          ).toHaveBeenCalledWith('2026-03', -2);

          const startMonthInput = container.querySelector<HTMLInputElement>('#report-start-month');
          const endMonthInput = container.querySelector<HTMLInputElement>('#report-end-month');

          expect(endMonthInput?.value, '結束月份應正確設置為當前月份 2026-03').toBe('2026-03');
          expect(startMonthInput?.value, '起始月份應正確設置為當前月份前 2 個月 2026-01').toBe('2026-01');
        } finally {
          cleanup();
        }
      } finally {
        shiftMonthSpy.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe('摘要百分比/金額切換與圓餅圖細項前 5 大整合驗證', () => {
    it('財務核心摘要預設為「百分比」且可切換「百分比 / 金額」，無進帳月份顯示「—」，有進帳月份以總進帳為 100% 基準計算', async () => {
      const { container, cleanup } = mountReportView();
      await flushAsyncWork();

      try {
        const unitGroupButtons = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[aria-label="摘要顯示單位"] button')
        );
        expect(unitGroupButtons.map((b) => b.textContent?.trim())).toEqual(['百分比', '金額']);

        const [percentBtn, amountBtn] = unitGroupButtons;
        const monthSelect = container.querySelector<HTMLSelectElement>('#summary-month-select');

        expect(percentBtn.getAttribute('aria-pressed')).toBe('true');
        expect(amountBtn.getAttribute('aria-pressed')).toBe('false');
        expect(monthSelect).not.toBeNull();

        expect(container.querySelector('[data-testid="summary-expense-card"]')?.textContent).toContain('—');
        expect(container.querySelector('[data-testid="summary-income-card"]')?.textContent).toContain('—');
        expect(container.querySelector('[data-testid="summary-balance-card"]')?.textContent).toContain('—');
        expect(container.querySelector('[data-testid="summary-percent-note"]')?.textContent).toContain(
          '當月無進帳紀錄，無法計算百分比'
        );

        monthSelect!.value = '2024-11';
        monthSelect!.dispatchEvent(new Event('change'));
        await flushAsyncWork();

        expect(container.querySelector('[data-testid="summary-expense-card"]')?.textContent).toContain('2.4%');
        expect(container.querySelector('[data-testid="summary-income-card"]')?.textContent).toContain('100.0%');
        expect(container.querySelector('[data-testid="summary-balance-card"]')?.textContent).toContain('97.6%');

        amountBtn.click();
        await flushAsyncWork();

        expect(amountBtn.getAttribute('aria-pressed')).toBe('true');
        expect(percentBtn.getAttribute('aria-pressed')).toBe('false');
        expect(container.querySelector('[data-testid="summary-expense-card"]')?.textContent).toContain('NT$ 1200');
        expect(container.querySelector('[data-testid="summary-income-card"]')?.textContent).toContain('NT$ 50500');
        expect(container.querySelector('[data-testid="summary-balance-card"]')?.textContent).toContain('NT$ 49300');

        percentBtn.click();
        await flushAsyncWork();

        expect(percentBtn.getAttribute('aria-pressed')).toBe('true');
        expect(container.querySelector('[data-testid="summary-expense-card"]')?.textContent).toContain('2.4%');
      } finally {
        cleanup();
      }
    });

    it('圓餅圖連動選取月份，切換至「細項」時以每筆商品明細作圖並僅保留前 5 大其餘加總為「其他」', async () => {
      const sixItemsExpense: ExpenseRecord[] = [
        {
          id: 101,
          date: '2024-11-08',
          merchant: '超市',
          paymentMethod: '現金',
          totalAmount: 2100,
          isForeign: false,
          items: [
            { id: '1', type: 'item', name: '品項A', quantity: 1, unitPrice: 600, subtotal: 600, category: '餐飲' },
            { id: '2', type: 'item', name: '品項B', quantity: 1, unitPrice: 500, subtotal: 500, category: '餐飲' },
            { id: '3', type: 'item', name: '品項C', quantity: 1, unitPrice: 400, subtotal: 400, category: '餐飲' },
            { id: '4', type: 'item', name: '品項D', quantity: 1, unitPrice: 300, subtotal: 300, category: '日用品' },
            { id: '5', type: 'item', name: '品項E', quantity: 1, unitPrice: 200, subtotal: 200, category: '日用品' },
            { id: '6', type: 'item', name: '品項F', quantity: 1, unitPrice: 60, subtotal: 60, category: '日用品' },
            { id: '7', type: 'item', name: '品項G', quantity: 1, unitPrice: 40, subtotal: 40, category: '日用品' },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      vi.mocked(db.getExpenses).mockResolvedValueOnce(sixItemsExpense);

      const { container, cleanup } = mountReportView();
      await flushAsyncWork();

      try {
        const monthSelect = container.querySelector<HTMLSelectElement>('#summary-month-select')!;
        monthSelect.value = '2024-11';
        monthSelect.dispatchEvent(new Event('change'));
        await flushAsyncWork();

        expect(container.querySelector('[data-testid="pie-month-badge"]')?.textContent?.trim()).toBe('2024-11');

        const categoryPie = mockChartInstances.filter((inst) => inst.config?.type === 'pie').pop();
        expect(categoryPie.config.data.labels).toEqual(['餐飲', '日用品']);

        const detailBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) => b.textContent?.trim() === '細項'
        );
        expect(detailBtn).toBeDefined();
        detailBtn!.click();
        await flushAsyncWork();

        expect(categoryPie.destroy).toHaveBeenCalled();

        const detailPie = mockChartInstances.filter((inst) => inst.config?.type === 'pie').pop();
        expect(detailPie.config.data.labels).toEqual([
          '品項A (超市 11/08)',
          '品項B (超市 11/08)',
          '品項C (超市 11/08)',
          '品項D (超市 11/08)',
          '品項E (超市 11/08)',
          '其他',
        ]);
        expect(detailPie.config.data.datasets[0].data).toEqual([600, 500, 400, 300, 200, 100]);

        const incomeDetailBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) => b.textContent?.trim() === '收入細項'
        );
        expect(incomeDetailBtn).toBeDefined();
        incomeDetailBtn!.click();
        await flushAsyncWork();

        const incomeDetailPie = mockChartInstances.filter((inst) => inst.config?.type === 'pie').pop();
        expect(incomeDetailPie.config.data.labels).toEqual(['11月薪水 (11/05)']);
        expect(incomeDetailPie.config.data.datasets[0].data).toEqual([50000]);
      } finally {
        cleanup();
      }
    });
  });
});

