export type UnifiedTab = 'list' | 'entry' | 'assets' | 'report' | 'settings';

export type UnifiedAccountKind = 'daily' | 'investment';

export interface UnifiedAccountOption {
  id: string;
  name: string;
  kind: UnifiedAccountKind;
  currency: string;
  investmentAccountId?: number;
}

export type ReportSubTab = 'daily' | 'investment';

export type SettingsSubTab = 'daily' | 'investment';

export const DEFAULT_DAILY_ACCOUNT_ID = 'daily:twd';
export const ALL_INVESTMENT_ACCOUNT_ID = 'inv:all';

export function buildInvestmentAccountOptionId(accountId: number): string {
  return `inv:${accountId}`;
}
