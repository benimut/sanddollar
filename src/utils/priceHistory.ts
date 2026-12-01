/**
 * @file priceHistory.ts
 * @description 同一商店之同一商品價格變化運算核心模組
 *
 * 核心業務職責：
 * 1. 從歷史消費記錄中彙整具備一般商品明細之商店清單與商品數量統計。
 * 2. 針對指定商店彙整所有曾購買之商品清單、購買次數與最近一次單價。
 * 3. 針對「同一家商店 × 同一項產品」建立依時間升冪排序之價格時間序列、
 *    逐筆與前次價差以及價格摘要指標（最新價、最低價、最高價、累計漲跌幅）。
 */

import type { ExpenseItem, ExpenseRecord } from '@/types';
import { naturalCompare } from '@/utils/sort';

/**
 * 商店選項摘要（供 SelectModal 呈現）
 */
export interface MerchantOptionSummary {
  /** 店家名稱 */
  merchant: string;
  /** 該店不重複商品種類數 */
  productCount: number;
  /** 該店所有一般商品總購買紀錄筆數 */
  recordCount: number;
}

/**
 * 商店內產品選項摘要（供 SelectModal 呈現）
 */
export interface MerchantProductSummary {
  /** 產品名稱 */
  name: string;
  /** 該店購買此產品之紀錄次數 */
  purchaseCount: number;
  /** 最近一次購買單價 (新台幣) */
  latestUnitPrice: number;
  /** 最近一次購買日期 (YYYY-MM-DD) */
  latestDate: string;
}

/**
 * 單筆商品價格歷史資料點（依日期升冪排序）
 */
export interface PriceHistoryPoint {
  /** 對應之支出記錄 ID */
  expenseId?: number;
  /** 消費日期 (YYYY-MM-DD) */
  date: string;
  /** 單價 (新台幣) */
  unitPrice: number;
  /** 購買數量 */
  quantity: number;
  /** 小計金額 (新台幣) */
  subtotal: number;
  /** 與前一次購買之單價差額（首次購買為 null） */
  diffFromPrevious: number | null;
  /** 支出記錄備註（若有） */
  note?: string;
}

/**
 * 商品價格摘要統計指標
 */
export interface PriceHistorySummary {
  /** 總購買紀錄筆數 */
  purchaseCount: number;
  /** 最新單價（無資料為 null） */
  latestPrice: number | null;
  /** 最新購買日期 (YYYY-MM-DD) */
  latestDate: string | null;
  /** 歷史最低單價 */
  minPrice: number | null;
  /** 歷史最低單價對應日期（同價時取最近一次） */
  minDate: string | null;
  /** 歷史最高單價 */
  maxPrice: number | null;
  /** 歷史最高單價對應日期（同價時取最近一次） */
  maxDate: string | null;
  /** 首次購買單價 */
  firstPrice: number | null;
  /** 累計價差（最新價 - 首次價；少於 2 筆為 null） */
  totalDiff: number | null;
  /** 累計漲跌幅百分比，四捨五入至小數點後 1 位（少於 2 筆或首次單價 <= 0 時為 null） */
  changePercent: number | null;
}

/**
 * 完整商品價格趨勢結果
 */
export interface ProductPriceHistoryResult {
  /** 商店名稱 */
  merchant: string;
  /** 產品名稱 */
  productName: string;
  /** 依時間升冪排序之資料點（供折線圖繪製） */
  points: PriceHistoryPoint[];
  /** 價格摘要統計指標 */
  summary: PriceHistorySummary;
}

/**
 * 內部排序用之中繼資料點結構
 */
interface RawPriceEntry {
  expenseId?: number;
  date: string;
  createdAt: number;
  itemIndex: number;
  unitPrice: number;
  quantity: number;
  subtotal: number;
  note?: string;
}

/**
 * 判斷消費明細品項是否為有效的一般商品（排除折扣項目與無效名稱／單價）
 * 向下相容舊資料中可能未顯式設定 type 欄位之品項（僅排除 type === 'discount'）
 *
 * @param item - 消費明細品項
 * @returns 是否為有效一般商品
 */
export function isRegularProductItem(item: ExpenseItem | null | undefined): item is ExpenseItem {
  if (!item) return false;
  if (item.type === 'discount') return false;
  if (typeof item.name !== 'string' || item.name.trim().length === 0) return false;
  const price = Number(item.unitPrice);
  return Number.isFinite(price);
}

/**
 * 比較兩筆價格紀錄的時間先後順序（升冪：舊至新）
 * 依序比較：消費日期 -> 寫入時間戳記 -> 支出 ID -> 同筆消費內品項順序
 */
function compareRawEntryAsc(a: RawPriceEntry, b: RawPriceEntry): number {
  if (a.date !== b.date) {
    return a.date.localeCompare(b.date);
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt - b.createdAt;
  }
  const idDiff = (a.expenseId ?? 0) - (b.expenseId ?? 0);
  if (idDiff !== 0) {
    return idDiff;
  }
  return a.itemIndex - b.itemIndex;
}

/**
 * 從歷史支出記錄萃取所有具備一般商品品項的商店清單
 *
 * @param expenses - 歷史消費支出記錄陣列
 * @returns 依商店名稱自然排序之商店摘要清單
 */
export function extractMerchantsWithProducts(
  expenses: readonly ExpenseRecord[]
): MerchantOptionSummary[] {
  const merchantMap = new Map<string, { products: Set<string>; recordCount: number }>();

  for (const exp of expenses || []) {
    const merchantName = typeof exp?.merchant === 'string' ? exp.merchant.trim() : '';
    if (!merchantName || !Array.isArray(exp.items)) continue;

    for (const item of exp.items) {
      if (!isRegularProductItem(item)) continue;
      const productName = item.name.trim();

      let bucket = merchantMap.get(merchantName);
      if (!bucket) {
        bucket = { products: new Set<string>(), recordCount: 0 };
        merchantMap.set(merchantName, bucket);
      }
      bucket.products.add(productName);
      bucket.recordCount += 1;
    }
  }

  return Array.from(merchantMap.entries())
    .map(([merchant, info]) => ({
      merchant,
      productCount: info.products.size,
      recordCount: info.recordCount,
    }))
    .sort((a, b) => naturalCompare(a.merchant, b.merchant));
}

/**
 * 萃取指定商店所有曾購買過的一般商品清單與購買次數統計
 *
 * @param expenses - 歷史消費支出記錄陣列
 * @param merchant - 目標商店名稱
 * @returns 依產品名稱自然排序之商店產品摘要清單
 */
export function extractProductsByMerchant(
  expenses: readonly ExpenseRecord[],
  merchant: string
): MerchantProductSummary[] {
  const targetMerchant = typeof merchant === 'string' ? merchant.trim() : '';
  if (!targetMerchant) return [];

  const productMap = new Map<
    string,
    { purchaseCount: number; latestEntry: RawPriceEntry }
  >();

  for (const exp of expenses || []) {
    const expMerchant = typeof exp?.merchant === 'string' ? exp.merchant.trim() : '';
    if (expMerchant !== targetMerchant || !Array.isArray(exp.items)) continue;

    const expDate = typeof exp.date === 'string' ? exp.date.trim() : '';
    const createdAt = Number(exp.createdAt) || 0;

    exp.items.forEach((item, itemIndex) => {
      if (!isRegularProductItem(item)) return;
      const productName = item.name.trim();
      const unitPrice = Number(item.unitPrice);
      const quantity = Number(item.quantity) || 1;
      const subtotal = Number.isFinite(Number(item.subtotal))
        ? Number(item.subtotal)
        : unitPrice * quantity;

      const entry: RawPriceEntry = {
        expenseId: exp.id,
        date: expDate,
        createdAt,
        itemIndex,
        unitPrice,
        quantity,
        subtotal,
        note: exp.note,
      };

      const existing = productMap.get(productName);
      if (!existing) {
        productMap.set(productName, { purchaseCount: 1, latestEntry: entry });
      } else {
        existing.purchaseCount += 1;
        if (compareRawEntryAsc(existing.latestEntry, entry) <= 0) {
          existing.latestEntry = entry;
        }
      }
    });
  }

  return Array.from(productMap.entries())
    .map(([name, info]) => ({
      name,
      purchaseCount: info.purchaseCount,
      latestUnitPrice: info.latestEntry.unitPrice,
      latestDate: info.latestEntry.date,
    }))
    .sort((a, b) => naturalCompare(a.name, b.name));
}

/**
 * 建立「同一家商店 × 同一項產品」的完整價格歷史時間序列與統計摘要
 *
 * @param expenses - 歷史消費支出記錄陣列
 * @param merchant - 目標商店名稱
 * @param productName - 目標產品名稱
 * @returns 價格歷史資料點陣列（升冪）與摘要統計物件
 */
export function buildProductPriceHistory(
  expenses: readonly ExpenseRecord[],
  merchant: string,
  productName: string
): ProductPriceHistoryResult {
  const targetMerchant = typeof merchant === 'string' ? merchant.trim() : '';
  const targetProduct = typeof productName === 'string' ? productName.trim() : '';

  const emptySummary: PriceHistorySummary = {
    purchaseCount: 0,
    latestPrice: null,
    latestDate: null,
    minPrice: null,
    minDate: null,
    maxPrice: null,
    maxDate: null,
    firstPrice: null,
    totalDiff: null,
    changePercent: null,
  };

  if (!targetMerchant || !targetProduct) {
    return {
      merchant: targetMerchant,
      productName: targetProduct,
      points: [],
      summary: emptySummary,
    };
  }

  const rawEntries: RawPriceEntry[] = [];

  for (const exp of expenses || []) {
    const expMerchant = typeof exp?.merchant === 'string' ? exp.merchant.trim() : '';
    if (expMerchant !== targetMerchant || !Array.isArray(exp.items)) continue;

    const expDate = typeof exp.date === 'string' ? exp.date.trim() : '';
    const createdAt = Number(exp.createdAt) || 0;

    exp.items.forEach((item, itemIndex) => {
      if (!isRegularProductItem(item)) return;
      if (item.name.trim() !== targetProduct) return;

      const unitPrice = Number(item.unitPrice);
      const quantity = Number(item.quantity) || 1;
      const subtotal = Number.isFinite(Number(item.subtotal))
        ? Number(item.subtotal)
        : unitPrice * quantity;

      rawEntries.push({
        expenseId: exp.id,
        date: expDate,
        createdAt,
        itemIndex,
        unitPrice,
        quantity,
        subtotal,
        note: exp.note,
      });
    });
  }

  if (rawEntries.length === 0) {
    return {
      merchant: targetMerchant,
      productName: targetProduct,
      points: [],
      summary: emptySummary,
    };
  }

  // 依時間升冪排序（舊至新）
  rawEntries.sort(compareRawEntryAsc);

  // 轉換為 PriceHistoryPoint 並計算逐筆與前次價差
  const points: PriceHistoryPoint[] = rawEntries.map((entry, idx) => {
    const prev = idx > 0 ? rawEntries[idx - 1] : null;
    const diffFromPrevious =
      prev !== null ? Math.round((entry.unitPrice - prev.unitPrice) * 100) / 100 : null;

    return {
      expenseId: entry.expenseId,
      date: entry.date,
      unitPrice: entry.unitPrice,
      quantity: entry.quantity,
      subtotal: entry.subtotal,
      diffFromPrevious,
      note: entry.note,
    };
  });

  // 計算摘要指標（最低與最高價同值時取較新日期）
  const firstPoint = points[0];
  const latestPoint = points[points.length - 1];
  let minPoint = points[0];
  let maxPoint = points[0];

  for (const pt of points) {
    if (pt.unitPrice <= minPoint.unitPrice) {
      minPoint = pt;
    }
    if (pt.unitPrice >= maxPoint.unitPrice) {
      maxPoint = pt;
    }
  }

  const purchaseCount = points.length;
  const totalDiff =
    purchaseCount >= 2
      ? Math.round((latestPoint.unitPrice - firstPoint.unitPrice) * 100) / 100
      : null;
  const changePercent =
    purchaseCount >= 2 && firstPoint.unitPrice > 0
      ? Math.round(((latestPoint.unitPrice - firstPoint.unitPrice) / firstPoint.unitPrice) * 1000) /
        10
      : null;

  return {
    merchant: targetMerchant,
    productName: targetProduct,
    points,
    summary: {
      purchaseCount,
      latestPrice: latestPoint.unitPrice,
      latestDate: latestPoint.date,
      minPrice: minPoint.unitPrice,
      minDate: minPoint.date,
      maxPrice: maxPoint.unitPrice,
      maxDate: maxPoint.date,
      firstPrice: firstPoint.unitPrice,
      totalDiff,
      changePercent,
    },
  };
}
