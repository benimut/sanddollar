import { beforeEach, describe, expect, it } from 'vitest';
import { unifiedRepository, DEFAULT_DAILY_ACCOUNT_ID } from '@/features/unified-shell';

describe('統一介面第三輪人工審閱修正', () => {
  beforeEach(async () => {
    await unifiedRepository.clearAllData();
  });

  it('預設台幣日常帳戶可修改名稱與起始餘額且幣別維持台幣', async () => {
    await unifiedRepository.updateAccount({
      id: DEFAULT_DAILY_ACCOUNT_ID,
      name: '我的錢包',
      initialBalance: 1234,
      initialDate: '2026-02-01',
      note: '備註',
    });
    const accounts = await unifiedRepository.listAccounts();
    const daily = accounts.find((a) => a.id === DEFAULT_DAILY_ACCOUNT_ID)!;
    expect(daily.name).toBe('我的錢包');
    expect(daily.initialBalance).toBe(1234);
    expect(daily.currency).toBe('TWD');
    expect(daily.canDelete).toBe(false);
    expect(accounts.filter((a) => a.id === DEFAULT_DAILY_ACCOUNT_ID)).toHaveLength(1);
  });

  it('日常支出金額可為負、零與小數', async () => {
    const base = {
      accountId: DEFAULT_DAILY_ACCOUNT_ID,
      type: 'expense' as const,
      category: '餐',
      date: '2026-03-01',
      settlementStatus: 'settled' as const,
    };
    for (const amount of [-50, 0, 12.5]) {
      await unifiedRepository.saveTransaction({ ...base, amount, merchant: '店' });
    }
    const txs = await unifiedRepository.listTransactions();
    expect(txs.map((t) => t.amount).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([-50, 0, 12.5]);
  });
});
