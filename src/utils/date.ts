/**
 * @file date.ts
 * @description Sanddollar 日期與月份計算處理工具模組
 * 提供月份格式化與跨年度月份位移運算，封裝日期計算細節，消除 Primitive Obsession。
 */

/**
 * 將 Date 物件格式化為 'YYYY-MM' 月份字串
 *
 * @param date - 選填之 Date 物件，預設為當前時間
 * @returns 'YYYY-MM' 格式字串，例如 '2026-11'
 */
export function formatYearMonth(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * 取得指定 Date 或當前本地時區之 'YYYY-MM-DD' 日期字串
 * 避免使用 toISOString() 導致在台灣 (UTC+8) 清晨時產生日期跨日偏差
 *
 * @param date - 選填之 Date 物件，預設為當前時間
 * @returns 'YYYY-MM-DD' 格式之日期字串，例如 '2026-11-08'
 */
export function getTodayDateString(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 取得指定 Date 或當前本地時區之 'YYYY-MM' 月份字串
 *
 * @param date - 選填之 Date 物件，預設為當前時間
 * @returns 'YYYY-MM' 格式之月份字串，例如 '2026-11'
 */
export function getCurrentMonthString(date: Date = new Date()): string {
  return formatYearMonth(date);
}

/**
 * 依位移量計算目標月份字串
 * 支援跨年度位移與多年份偏移，若輸入格式不合則安全回退為當前月份
 *
 * @param yearMonth - 基準月份字串，格式為 'YYYY-MM'
 * @param offset - 月份位移量 (例如 -1 為上一月，1 為下一月，-12 為前一年同月)
 * @returns 計算後之 'YYYY-MM' 字串
 */
export function shiftMonth(yearMonth: string, offset: number): string {
  if (!yearMonth || typeof yearMonth !== 'string') {
    return formatYearMonth();
  }

  const parts = yearMonth.trim().split('-');
  if (parts.length !== 2) {
    return formatYearMonth();
  }

  const year = Number(parts[0]);
  const month = Number(parts[1]);

  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return formatYearMonth();
  }

  // 利用 Date 物件的月份溢位特性處理跨年與多年份位移
  // 注意：Date 的月份為 0-based，因此傳入 month - 1 + offset
  const targetDate = new Date(year, month - 1 + offset, 1);
  return formatYearMonth(targetDate);
}

/**
 * 依指定月數偏移 'YYYY-MM-DD' 日期（符合 TradingView 1M / 3M / 6M 定義）
 * 若目標月份天數較少（例如 3/31 往回推 1 個月或閏年 2/29 推 12 個月），自動夾限至目標月底而不溢位至下月
 *
 * @param dateStr - 基準日期字串，格式為 'YYYY-MM-DD'
 * @param deltaMonths - 月數位移量（例如 -1、-3、-6、-12）
 * @returns 偏移後之 'YYYY-MM-DD' 日期字串
 */
export function shiftDateByMonths(dateStr: string, deltaMonths: number): string {
  const parts = dateStr.trim().split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) {
    return dateStr;
  }
  const [year, month, day] = parts;
  // 先將年月換算成 0-based 總月數，避免 Date.setMonth 因日數溢位跳月
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);

  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

/**
 * 依指定年數偏移 'YYYY-MM-DD' 日期（符合 TradingView 1Y 定義，遇閏年 2/29 自動退回 2/28）
 *
 * @param dateStr - 基準日期字串，格式為 'YYYY-MM-DD'
 * @param deltaYears - 年數位移量（例如 -1）
 * @returns 偏移後之 'YYYY-MM-DD' 日期字串
 */
export function shiftDateByYears(dateStr: string, deltaYears: number): string {
  return shiftDateByMonths(dateStr, deltaYears * 12);
}

/**
 * 依據 TradingView 時間軸設計，將 Chart.js X 軸日期刻度轉換為水平極簡語境標籤
 * - 區間 <= 62 天：顯示 'MM/DD'（例如 '12/01'）
 * - 區間 > 62 天：跨年點顯示 'YYYY'（例如 '2026'）；跨年區間首個刻度顯示 "YY'MM"；其餘顯示 'M月'（例如 '3月'）
 *
 * @param labels - 圖表完整的 'YYYY-MM-DD' 日期標籤陣列
 * @param labelIndex - 當前刻度對應於 labels 的索引
 * @param tickPosition - 當前刻度在 Chart.js 已篩選 ticks 陣列中的位置
 * @param ticks - Chart.js 傳入的已篩選刻度陣列
 * @returns 簡短水平刻度文字
 */
export function formatTradingViewDateTick(
  labels: ReadonlyArray<string>,
  labelIndex: number,
  tickPosition: number,
  ticks?: ReadonlyArray<{ value: number }>,
): string {
  const dateStr = labels[labelIndex];
  if (!dateStr || dateStr.length < 10) return dateStr ?? '';

  const firstDate = labels[0];
  const lastDate = labels[labels.length - 1];
  const firstMs = Date.parse(firstDate);
  const lastMs = Date.parse(lastDate);
  const spanDays =
    Number.isFinite(firstMs) && Number.isFinite(lastMs)
      ? Math.max(0, Math.round((lastMs - firstMs) / 86_400_000))
      : 0;

  // 短區間（<= 62 天，約 2 個月內）：顯示 MM/DD
  if (spanDays <= 62) {
    return `${dateStr.slice(5, 7)}/${dateStr.slice(8, 10)}`;
  }

  const curYear = dateStr.slice(0, 4);
  const curMonthNum = Number(dateStr.slice(5, 7));
  const spansMultipleYears = firstDate.slice(0, 4) !== lastDate.slice(0, 4);

  // 中長區間：與前一個顯示刻度跨年時顯示四位數年份 (YYYY)
  if (tickPosition > 0 && ticks && ticks[tickPosition - 1]) {
    const prevIdx = ticks[tickPosition - 1].value;
    const prevDate = labels[prevIdx];
    if (prevDate && prevDate.slice(0, 4) !== curYear) {
      return curYear;
    }
  }

  // 跨年區間的第一個刻度標示 YY'MM，方便辨識起始年份
  if (tickPosition === 0 && spansMultipleYears) {
    return `${curYear.slice(2, 4)}'${dateStr.slice(5, 7)}`;
  }

  return `${curMonthNum}月`;
}

