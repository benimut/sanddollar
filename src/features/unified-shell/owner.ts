import { getInvestmentAccounts } from '@/db/investmentDb';
import type { InvestmentAccount } from '@/types/investment';
import {
  ALL_INVESTMENT_ACCOUNT_ID,
  DEFAULT_DAILY_ACCOUNT_ID,
  buildInvestmentAccountOptionId,
  type UnifiedAccountOption,
} from './types';

export async function loadUnifiedAccountOptions(options?: {
  includeAllInvestment?: boolean;
}): Promise<UnifiedAccountOption[]> {
  const includeAllInvestment = options?.includeAllInvestment ?? true;
  let investmentAccounts: InvestmentAccount[] = [];
  try {
    investmentAccounts = await getInvestmentAccounts();
  } catch {
    investmentAccounts = [];
  }

  const list: UnifiedAccountOption[] = [
    {
      id: DEFAULT_DAILY_ACCOUNT_ID,
      name: '台幣日常',
      kind: 'daily',
      currency: 'TWD',
    },
  ];

  if (includeAllInvestment) {
    list.push({
      id: ALL_INVESTMENT_ACCOUNT_ID,
      name: '全部投資',
      kind: 'investment',
      currency: 'TWD',
    });
  }

  for (const acc of investmentAccounts) {
    if (acc.id === undefined) continue;
    list.push({
      id: buildInvestmentAccountOptionId(acc.id),
      name: acc.name,
      kind: 'investment',
      currency: 'TWD',
      investmentAccountId: acc.id,
    });
  }

  return list;
}
