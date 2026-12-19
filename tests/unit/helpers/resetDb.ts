import 'fake-indexeddb/auto';
import Dexie from 'dexie';

interface FakeRawStore {
  keyGenerator?: { num: number };
}

interface FakeBackendDb {
  _rawDatabase?: {
    rawObjectStores?: Map<string, FakeRawStore>;
  };
}

interface DexieTableInternal {
  name: string;
  db: {
    backendDB?: () => FakeBackendDb | undefined;
  };
  clear: () => Promise<void>;
}

const PATCHED_FLAG = '__sanddollarAutoIncrementResetPatched';

/**
 * 在單元測試環境中修補 Dexie Table.prototype.clear，
 * 於清空資料表時同步重設 fake-indexeddb 的 autoIncrement 計數器，維持測試隔離性。
 */
function patchDexieTableClearForTests(): void {
  const probeDb = new Dexie('__sanddollar_test_probe__');
  probeDb.version(1).stores({ _probe: '++id' });
  const tableProto = Object.getPrototypeOf(
    Object.getPrototypeOf(probeDb.table('_probe'))
  ) as DexieTableInternal & {
    [PATCHED_FLAG]?: boolean;
  };
  probeDb.close();

  if (tableProto[PATCHED_FLAG]) return;

  const originalClear = tableProto.clear;
  tableProto.clear = async function patchedClear(this: DexieTableInternal) {
    const res = await originalClear.call(this);
    try {
      const backend = this.db?.backendDB?.();
      const rawStore = backend?._rawDatabase?.rawObjectStores?.get(this.name);
      if (rawStore?.keyGenerator) {
        rawStore.keyGenerator.num = 0;
      }
    } catch {
      // 不支援底層存取時安全忽略
    }
    return res;
  };
  tableProto[PATCHED_FLAG] = true;
}

patchDexieTableClearForTests();
