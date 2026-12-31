import {
  getCategories,
  addCategory,
  updateCategory,
  deleteCategory,
  setPreferredCategory,
  getPaymentMethodRecords,
  addPaymentMethod,
  updatePaymentMethod,
  deletePaymentMethod,
  setPreferredPaymentMethod,
  getPreferredPaymentMethod,
  getIncomeSourceRecords,
  addIncomeSource,
  updateIncomeSource,
  deleteIncomeSource,
  setPreferredIncomeSource,
  getPreferredIncomeSource,
  getMerchantRecords,
  addMerchant,
  updateMerchant,
  deleteMerchant,
  togglePreferredMerchant,
  getDistinctMerchants,
  getPreferredMerchants,
  getItemsByMerchant,
  getLastPaymentMethodByMerchant,
} from '@/db';
import {
  getInvestmentSymbols,
  addInvestmentSymbol,
  deleteInvestmentSymbol,
  getInvestmentAccounts,
} from '@/db/investmentDb';
import { useInvestmentPreferences } from '@/investment/composables/useInvestmentPreferences';
import { readLocalStorage } from '@/storage/browserStorage';
import type {
  CategoryRecord,
  CategoryType,
  IncomeSourceRecord,
  MerchantRecord,
  PaymentMethodRecord,
} from '@/types';
import type { InvestmentAccount, InvestmentSymbolRecord } from '@/types/investment';
import type { UnifiedTransaction } from './types';

export async function loadSettingsCategories(type: CategoryType): Promise<CategoryRecord[]> {
  try {
    return await getCategories(type);
  } catch {
    return [];
  }
}

export async function createSettingsCategory(name: string, type: CategoryType): Promise<void> {
  await addCategory({ name, type, isDefault: false });
}

export async function renameSettingsCategory(id: number, name: string): Promise<void> {
  await updateCategory(id, name);
}

export async function preferSettingsCategory(id: number): Promise<void> {
  await setPreferredCategory(id);
}

export async function removeSettingsCategory(id: number): Promise<void> {
  await deleteCategory(id);
}

export async function loadSettingsPaymentMethods(): Promise<PaymentMethodRecord[]> {
  try {
    return await getPaymentMethodRecords();
  } catch {
    return [];
  }
}

export async function loadPreferredPaymentMethod(): Promise<string> {
  try {
    return await getPreferredPaymentMethod();
  } catch {
    return '';
  }
}

export async function createSettingsPaymentMethod(name: string): Promise<void> {
  await addPaymentMethod(name);
}

export async function renameSettingsPaymentMethod(id: number, name: string): Promise<void> {
  await updatePaymentMethod(id, name);
}

export async function preferSettingsPaymentMethod(id: number): Promise<void> {
  await setPreferredPaymentMethod(id);
}

export async function removeSettingsPaymentMethod(id: number): Promise<void> {
  await deletePaymentMethod(id);
}

export async function loadSettingsIncomeSources(): Promise<IncomeSourceRecord[]> {
  try {
    return await getIncomeSourceRecords();
  } catch {
    return [];
  }
}

export async function loadPreferredIncomeSource(): Promise<string> {
  try {
    return await getPreferredIncomeSource();
  } catch {
    return '';
  }
}

export async function createSettingsIncomeSource(name: string): Promise<void> {
  await addIncomeSource(name);
}

export async function renameSettingsIncomeSource(id: number, name: string): Promise<void> {
  await updateIncomeSource(id, name);
}

export async function preferSettingsIncomeSource(id: number): Promise<void> {
  await setPreferredIncomeSource(id);
}

export async function removeSettingsIncomeSource(id: number): Promise<void> {
  await deleteIncomeSource(id);
}

export async function loadSettingsMerchants(): Promise<MerchantRecord[]> {
  try {
    return await getMerchantRecords();
  } catch {
    return [];
  }
}

export async function createSettingsMerchant(name: string): Promise<void> {
  await addMerchant(name);
}

export async function renameSettingsMerchant(id: number, name: string): Promise<void> {
  await updateMerchant(id, name);
}

export async function toggleSettingsPreferredMerchant(id: number): Promise<void> {
  await togglePreferredMerchant(id);
}

export async function removeSettingsMerchant(id: number): Promise<void> {
  await deleteMerchant(id);
}

function readUnifiedStoredTransactions(): UnifiedTransaction[] {
  const raw = readLocalStorage('sanddollar_v2_transactions');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as UnifiedTransaction[]) : [];
  } catch {
    return [];
  }
}

export async function loadMerchantHelpers(): Promise<{
  merchants: string[];
  preferredMerchants: string[];
}> {
  try {
    const [merchants, preferredMerchants] = await Promise.all([
      getDistinctMerchants(),
      getPreferredMerchants(),
    ]);
    const set = new Set<string>(merchants);
    for (const tx of readUnifiedStoredTransactions()) {
      if (tx.merchant?.trim()) set.add(tx.merchant.trim());
    }
    return { merchants: Array.from(set), preferredMerchants };
  } catch {
    return { merchants: [], preferredMerchants: [] };
  }
}

export async function loadMerchantHistoryItems(
  merchant: string,
): Promise<Array<{ name: string; unitPrice: number; category: string }>> {
  const key = merchant.trim();
  if (!key) return [];
  try {
    const legacy = await getItemsByMerchant(key);
    const map = new Map<string, { name: string; unitPrice: number; category: string }>();
    const unified = readUnifiedStoredTransactions()
      .filter((tx) => tx.type === 'expense' && tx.merchant?.trim() === key)
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);

    for (const tx of unified) {
      for (const line of tx.items ?? []) {
        if (!line.name.trim()) continue;
        if (!map.has(line.name.trim())) {
          map.set(line.name.trim(), {
            name: line.name.trim(),
            unitPrice: line.type === 'discount' ? -Math.abs(line.unitPrice || 0) : (line.unitPrice || 0),
            category: line.category || '',
          });
        }
      }
    }
    for (const item of legacy) {
      if (!map.has(item.name)) {
        map.set(item.name, item);
      }
    }
    return Array.from(map.values());
  } catch {
    return [];
  }
}

export async function loadLastPaymentForMerchant(merchant: string): Promise<string | null> {
  const key = merchant.trim();
  if (!key) return null;
  try {
    const unified = readUnifiedStoredTransactions()
      .filter((tx) => tx.type === 'expense' && tx.merchant?.trim() === key && Boolean(tx.paymentMethod))
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
    if (unified.length > 0 && unified[0].paymentMethod) {
      return unified[0].paymentMethod;
    }
    return await getLastPaymentMethodByMerchant(key);
  } catch {
    return null;
  }
}

export async function loadSettingsSymbols(): Promise<{
  symbols: InvestmentSymbolRecord[];
  legacyAccounts: InvestmentAccount[];
}> {
  try {
    const [symbols, legacyAccounts] = await Promise.all([
      getInvestmentSymbols(),
      getInvestmentAccounts(),
    ]);
    return { symbols, legacyAccounts };
  } catch {
    return { symbols: [], legacyAccounts: [] };
  }
}

export async function createSettingsSymbol(symbol: string, assetName?: string): Promise<void> {
  await addInvestmentSymbol({ symbol, assetName });
}

export async function removeSettingsSymbol(id: number): Promise<void> {
  await deleteInvestmentSymbol(id);
}

export { useInvestmentPreferences };
