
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

  // 注意：Date 的月份為 0-based，因此傳入 month - 1 + offset
  const targetDate = new Date(year, month - 1 + offset, 1);
  return formatYearMonth(targetDate);
}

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

export function shiftDateByYears(dateStr: string, deltaYears: number): string {
  return shiftDateByMonths(dateStr, deltaYears * 12);
}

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

  if (spanDays <= 62) {
    return `${dateStr.slice(5, 7)}/${dateStr.slice(8, 10)}`;
  }

  const curYear = dateStr.slice(0, 4);
  const curMonthNum = Number(dateStr.slice(5, 7));
  const spansMultipleYears = firstDate.slice(0, 4) !== lastDate.slice(0, 4);

  if (tickPosition > 0 && ticks && ticks[tickPosition - 1]) {
    const prevIdx = ticks[tickPosition - 1].value;
    const prevDate = labels[prevIdx];
    if (prevDate && prevDate.slice(0, 4) !== curYear) {
      return curYear;
    }
  }

  if (tickPosition === 0 && spansMultipleYears) {
    return `${curYear.slice(2, 4)}'${dateStr.slice(5, 7)}`;
  }

  return `${curMonthNum}月`;
}

