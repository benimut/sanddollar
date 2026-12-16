/**
 * @file mockCloudflare.ts
 * @description Cloudflare D1（基於 Node 內建 `node:sqlite` 真實載入 migrations）、KV 與 Edge Cache 的測試替身（Mock）。
 *
 * 設計目標：
 * 1. 使用真 SQLite 引擎與實際 `migrations/0001_init_market_d1.sql`（及可選 `0002_seed_0050_constituents.sql`），
 *    真實驗證所有 SQL 語法、主外鍵約束、LRU 500 軟淘汰條件與 FIFO 回補排序。
 * 2. 完整追蹤 D1 讀寫次數、執行語句清單與錯誤注入開關，以驗證「請求驗證失敗零觸碰 DB」與資安邊界。
 * 3. 提供輕量 KVNamespaceLike 與 Edge Cache API 測試替身，支援統計 `get` / `put` / `match` 次數。
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../../../worker/market/d1Store';
import type { KVNamespaceLike } from '../../../../worker/market/kvDirectory';

type SqlitePrimitive = string | number | bigint | Uint8Array | null;

interface SqliteStatementSync {
  get(...params: SqlitePrimitive[]): Record<string, unknown> | undefined;
  all(...params: SqlitePrimitive[]): Array<Record<string, unknown>>;
  run(...params: SqlitePrimitive[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface SqliteDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementSync;
  close(): void;
}

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as {
  DatabaseSync: new (location: string) => SqliteDatabaseSync;
};

const MIGRATION_0001_PATH = path.resolve(process.cwd(), 'migrations/0001_init_market_d1.sql');
const MIGRATION_0002_PATH = path.resolve(
  process.cwd(),
  'migrations/0002_seed_0050_constituents.sql',
);
const MIGRATION_0003_PATH = path.resolve(
  process.cwd(),
  'migrations/0003_seed_market_indices.sql',
);

/** 將傳入 D1 bind 的型別轉換為 node:sqlite 支援之原始型別 */
function normalizeSqliteBindValue(val: unknown): SqlitePrimitive {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number' || typeof val === 'string' || typeof val === 'bigint') return val;
  if (val instanceof Uint8Array) return val;
  return String(val);
}

/** 判斷 SQL 語句是否為唯讀查詢 */
function isReadQuery(sql: string): boolean {
  const head = sql.trimStart().slice(0, 12).toUpperCase();
  return head.startsWith('SELECT') || head.startsWith('WITH') || head.startsWith('PRAGMA');
}

export interface CreateMockD1Options {
  /** 是否一併套用 0002_seed_0050_constituents.sql（51 檔 pinned 成分股），預設 false */
  seed0050?: boolean;
  /** 是否一併套用 0003_seed_market_indices.sql（台美日韓 7 檔大盤指數 + 0050），預設 false */
  seedIndices?: boolean;
  /** 若設定此錯誤，任何查詢或批次寫入皆會拋出該錯誤（模擬 D1 服務異常） */
  failWithError?: Error | null;
}

export interface MockD1Database extends D1DatabaseLike {
  /** 底層 SQLite 資料庫實例 */
  sqlite: SqliteDatabaseSync;
  /** D1 累計讀取查詢次數 */
  readCount: number;
  /** D1 累計寫入查詢次數 */
  writeCount: number;
  /** 實際執行之 SQL 語句紀錄 */
  queries: string[];
  /** 動態設定或清除注入錯誤 */
  setFailWithError(err: Error | null): void;
  /** 重置讀寫計數器與語句紀錄 */
  resetMetrics(): void;
  /** 關閉記憶體資料庫連線 */
  close(): void;
}

/** 內部 PreparedStatement 實作介面，供 batch 直接取用 SQL 與綁定參數 */
interface InternalPreparedStatement extends D1PreparedStatementLike {
  readonly __sql: string;
  readonly __binds: SqlitePrimitive[];
}

/**
 * 建立基於 node:sqlite 與真實 migration SQL 的記憶體 Mock D1Database。
 */
export function createMockD1Database(options?: CreateMockD1Options): MockD1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const initSql = fs.readFileSync(MIGRATION_0001_PATH, 'utf-8');
  sqlite.exec(initSql);

  if (options?.seed0050) {
    const seedSql = fs.readFileSync(MIGRATION_0002_PATH, 'utf-8');
    sqlite.exec(seedSql);
  }

  if (options?.seedIndices) {
    const indicesSql = fs.readFileSync(MIGRATION_0003_PATH, 'utf-8');
    sqlite.exec(indicesSql);
  }

  let injectedError: Error | null = options?.failWithError ?? null;

  const mockDb: MockD1Database = {
    sqlite,
    readCount: 0,
    writeCount: 0,
    queries: [],

    setFailWithError(err: Error | null) {
      injectedError = err;
    },

    resetMetrics() {
      mockDb.readCount = 0;
      mockDb.writeCount = 0;
      mockDb.queries = [];
    },

    close() {
      sqlite.close();
    },

    prepare(query: string): D1PreparedStatementLike {
      const makeStatement = (binds: SqlitePrimitive[]): InternalPreparedStatement => {
        const executeReadFirst = <T>(colName?: string): T | null => {
          if (injectedError) throw injectedError;
          // 嚴格檢查 Cloudflare D1 SQLite 變數上限（單句不可超過 100 個）
          if (binds.length > 100) {
            throw new Error(`too many SQL variables: ${binds.length}`);
          }
          mockDb.queries.push(query);
          mockDb.readCount += 1;
          const row = sqlite.prepare(query).get(...binds);
          if (!row) return null;
          if (colName !== undefined) {
            return (row[colName] ?? null) as T | null;
          }
          return { ...row } as T;
        };

        const executeAll = <T>(): { results: T[] } => {
          if (injectedError) throw injectedError;
          if (binds.length > 100) {
            throw new Error(`too many SQL variables: ${binds.length}`);
          }
          mockDb.queries.push(query);
          if (isReadQuery(query)) {
            mockDb.readCount += 1;
          } else {
            mockDb.writeCount += 1;
          }
          const rows = sqlite.prepare(query).all(...binds);
          return {
            results: rows.map((row) => ({ ...row }) as T),
          };
        };

        const executeRun = () => {
          if (injectedError) throw injectedError;
          if (binds.length > 100) {
            throw new Error(`too many SQL variables: ${binds.length}`);
          }
          mockDb.queries.push(query);
          if (isReadQuery(query)) {
            mockDb.readCount += 1;
          } else {
            mockDb.writeCount += 1;
          }
          const info = sqlite.prepare(query).run(...binds);
          return {
            success: true,
            meta: {
              changes: Number(info.changes),
              last_row_id: Number(info.lastInsertRowid),
            },
          };
        };

        return {
          __sql: query,
          __binds: binds,
          bind(...values: unknown[]) {
            return makeStatement(values.map(normalizeSqliteBindValue));
          },
          async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
            return executeReadFirst<T>(colName);
          },
          async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
            return executeAll<T>();
          },
          async run() {
            return executeRun();
          },
        };
      };

      return makeStatement([]);
    },

    async batch<T = unknown>(
      statements: D1PreparedStatementLike[],
    ): Promise<Array<{ results?: T[] }>> {
      if (injectedError) throw injectedError;
      if (statements.length === 0) return [];

      const out: Array<{ results?: T[] }> = [];
      sqlite.exec('BEGIN IMMEDIATE;');
      try {
        for (const stmt of statements) {
          const internal = stmt as InternalPreparedStatement;
          if (isReadQuery(internal.__sql)) {
            out.push(await internal.all<T>());
          } else {
            await internal.run();
            out.push({ results: [] });
          }
        }
        sqlite.exec('COMMIT;');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK;');
        throw err;
      }
    },
  };

  return mockDb;
}

export interface MockKvNamespace extends KVNamespaceLike {
  /** 內部儲存鍵值對映射 */
  store: Map<string, string>;
  /** KV 累計讀取次數 */
  getCount: number;
  /** KV 累計寫入次數 */
  putCount: number;
  /** 重置讀寫計數器 */
  resetMetrics(): void;
}

/**
 * 建立模擬 Cloudflare KVNamespace 實例。
 */
export function createMockKvNamespace(initial?: Record<string, unknown>): MockKvNamespace {
  const store = new Map<string, string>();
  if (initial) {
    for (const [k, v] of Object.entries(initial)) {
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }

  const kv: MockKvNamespace = {
    store,
    getCount: 0,
    putCount: 0,
    resetMetrics() {
      kv.getCount = 0;
      kv.putCount = 0;
    },
    async get(key: string, type?: 'text' | 'json'): Promise<unknown> {
      kv.getCount += 1;
      const raw = store.get(key);
      if (raw === undefined) return null;
      if (type === 'json') {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      }
      return raw;
    },
    async put(key: string, value: string): Promise<void> {
      kv.putCount += 1;
      store.set(key, value);
    },
  };

  return kv;
}

export interface MockEdgeCache extends Cache {
  /** 內部快取鍵對應之 Response */
  entries: Map<string, Response>;
  /** 呼叫 match 次數 */
  matchCount: number;
  /** 呼叫 put 次數 */
  putCount: number;
  /** 重置讀寫計數器 */
  resetMetrics(): void;
}

/**
 * 建立模擬 Cloudflare Edge Cache (`caches.default`) 實例。
 */
export function createMockEdgeCache(): MockEdgeCache {
  const entries = new Map<string, Response>();

  const toKey = (req: RequestInfo | URL): string => {
    if (typeof req === 'string') return req;
    if (req instanceof URL) return req.toString();
    return req.url;
  };

  const cache: MockEdgeCache = {
    entries,
    matchCount: 0,
    putCount: 0,
    resetMetrics() {
      cache.matchCount = 0;
      cache.putCount = 0;
    },
    async match(request: RequestInfo | URL): Promise<Response | undefined> {
      cache.matchCount += 1;
      const hit = entries.get(toKey(request));
      return hit ? hit.clone() : undefined;
    },
    async put(request: RequestInfo | URL, response: Response): Promise<void> {
      cache.putCount += 1;
      entries.set(toKey(request), response.clone());
    },
    async add(): Promise<void> {},
    async addAll(): Promise<void> {},
    async delete(request: RequestInfo | URL): Promise<boolean> {
      return entries.delete(toKey(request));
    },
    async keys(): Promise<readonly Request[]> {
      return Array.from(entries.keys()).map((u) => new Request(u));
    },
    async matchAll(): Promise<readonly Response[]> {
      return [];
    },
  };

  return cache;
}
