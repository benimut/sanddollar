
import { describe, it, expect } from 'vitest';
import {
  shiftMonth,
  formatYearMonth,
  getTodayDateString,
  getCurrentMonthString,
} from '@/utils/date';

describe('共用日期工具函式規格測試 (Date Utils Suite)', () => {
  describe('1. formatYearMonth: 日期格式化為 YYYY-MM 字串', () => {
    it('傳入指定 Date 實例時，應正確格式化為 YYYY-MM，且月份不足兩位數自動補零', () => {
      const dateJan = new Date(2026, 0, 15);
      expect(formatYearMonth(dateJan)).toBe('2026-01');

      const dateNov = new Date(2026, 10, 8);
      expect(formatYearMonth(dateNov)).toBe('2026-11');

      const dateSep = new Date(2025, 8, 30);
      expect(formatYearMonth(dateSep)).toBe('2025-09');
    });

    it('未傳入 date 參數時，預設回傳當前系統時間對應之 YYYY-MM 字串', () => {
      const now = new Date();
      const expectedYear = now.getFullYear();
      const expectedMonth = String(now.getMonth() + 1).padStart(2, '0');
      const expected = `${expectedYear}-${expectedMonth}`;

      expect(formatYearMonth()).toBe(expected);
    });
  });

  describe('2. shiftMonth: 年月份加減位移運算', () => {
    it('基本同年度內月份加減', () => {
      expect(shiftMonth('2026-11', -1)).toBe('2026-10');
      expect(shiftMonth('2026-11', 1)).toBe('2026-12');
      expect(shiftMonth('2026-06', 0)).toBe('2026-06');
    });

    it('跨年度邊界位移：1 月往前回推 1 個月變前一年 12 月；12 月往後推 1 個月變次年 1 月', () => {
      expect(shiftMonth('2026-01', -1)).toBe('2025-12');
      expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    });

    it('跨多年大幅度位移運算', () => {
      expect(shiftMonth('2026-05', -18)).toBe('2024-11');
      expect(shiftMonth('2024-11', 25)).toBe('2026-12');
    });

    it('非合法 YYYY-MM 格式或極端無效輸入時，容錯回退為當前月份', () => {
      const currentYearMonth = formatYearMonth();

      expect(shiftMonth('', 1)).toBe(currentYearMonth);
      expect(shiftMonth('invalid-date', -1)).toBe(currentYearMonth);
      expect(shiftMonth('2026', 1)).toBe(currentYearMonth);
      expect(shiftMonth('2026-13', 1)).toBe(currentYearMonth);
      expect(shiftMonth('2026-00', -1)).toBe(currentYearMonth);
    });
  });

  describe('3. getTodayDateString: 取得當地時區 YYYY-MM-DD 字串', () => {
    it('傳入特定 Date 實例時，應正確回傳本地時區 YYYY-MM-DD 格式，月份與日期自動補零', () => {
      const d1 = new Date(2026, 0, 5);
      expect(getTodayDateString(d1)).toBe('2026-01-05');

      const d2 = new Date(2026, 10, 8);
      expect(getTodayDateString(d2)).toBe('2026-11-08');

      const d3 = new Date(2025, 8, 30);
      expect(getTodayDateString(d3)).toBe('2025-09-30');
    });

    it('未傳入參數時，預設回傳當前系統時間對應之 YYYY-MM-DD 字串', () => {
      const now = new Date();
      const expectedYear = now.getFullYear();
      const expectedMonth = String(now.getMonth() + 1).padStart(2, '0');
      const expectedDay = String(now.getDate()).padStart(2, '0');
      const expected = `${expectedYear}-${expectedMonth}-${expectedDay}`;

      expect(getTodayDateString()).toBe(expected);
    });
  });

  describe('4. getCurrentMonthString: 取得當地時區 YYYY-MM 字串', () => {
    it('傳入特定 Date 實例時，應正確回傳本地時區 YYYY-MM 格式，月份自動補零', () => {
      const d1 = new Date(2026, 2, 14);
      expect(getCurrentMonthString(d1)).toBe('2026-03');

      const d2 = new Date(2026, 11, 25);
      expect(getCurrentMonthString(d2)).toBe('2026-12');
    });

    it('未傳入參數時，預設回傳當前系統時間對應之 YYYY-MM 字串', () => {
      const now = new Date();
      const expectedYear = now.getFullYear();
      const expectedMonth = String(now.getMonth() + 1).padStart(2, '0');
      const expected = `${expectedYear}-${expectedMonth}`;

      expect(getCurrentMonthString()).toBe(expected);
    });
  });
});
