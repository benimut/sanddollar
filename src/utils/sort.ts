
const naturalCollator = new Intl.Collator('zh-Hant', {
  numeric: true,
  sensitivity: 'base',
});

export function naturalCompare(a: string, b: string): number {
  return naturalCollator.compare(a ?? '', b ?? '');
}

export function sortStringsNaturally(list: readonly string[]): string[] {
  return [...list].sort(naturalCompare);
}

export function sortByNameNaturally<T extends { name: string }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => naturalCompare(a.name, b.name));
}

export interface DateSortableRecord {
  date?: string;
  yearMonth?: string;
  createdAt?: number;
  id?: number;
}

export function compareByDateAndCreatedDesc<T extends DateSortableRecord>(a: T, b: T): number {
  const dateA = a.date ?? a.yearMonth ?? '';
  const dateB = b.date ?? b.yearMonth ?? '';

  if (dateA !== dateB) {
    return dateB.localeCompare(dateA);
  }

  const createdDiff = (b.createdAt ?? 0) - (a.createdAt ?? 0);
  if (createdDiff !== 0) {
    return createdDiff;
  }

  return (b.id ?? 0) - (a.id ?? 0);
}
