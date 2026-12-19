
import type { ExpenseItem, ExpenseRecord } from '@/types';
import { naturalCompare } from '@/utils/sort';

export interface MerchantOptionSummary {
  merchant: string;
  /** 該店不重複商品種類數 */
  productCount: number;
  recordCount: number;
}

export interface MerchantProductSummary {
  name: string;
  purchaseCount: number;
  latestUnitPrice: number;
  latestDate: string;
}

export interface PriceHistoryPoint {
  expenseId?: number;
  date: string;
  unitPrice: number;
  quantity: number;
  subtotal: number;
  diffFromPrevious: number | null;
  note?: string;
}

export interface PriceHistorySummary {
  purchaseCount: number;
  latestPrice: number | null;
  latestDate: string | null;
  minPrice: number | null;
  minDate: string | null;
  maxPrice: number | null;
  maxDate: string | null;
  firstPrice: number | null;
  totalDiff: number | null;
  changePercent: number | null;
}

export interface ProductPriceHistoryResult {
  merchant: string;
  productName: string;
  points: PriceHistoryPoint[];
  summary: PriceHistorySummary;
}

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

export function isRegularProductItem(item: ExpenseItem | null | undefined): item is ExpenseItem {
  if (!item) return false;
  if (item.type === 'discount') return false;
  if (typeof item.name !== 'string' || item.name.trim().length === 0) return false;
  const price = Number(item.unitPrice);
  return Number.isFinite(price);
}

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

  rawEntries.sort(compareRawEntryAsc);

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
