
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
  seed0050?: boolean;
  seedIndices?: boolean;
  failWithError?: Error | null;
}

export interface MockD1Database extends D1DatabaseLike {
  sqlite: SqliteDatabaseSync;
  readCount: number;
  writeCount: number;
  queries: string[];
  setFailWithError(err: Error | null): void;
  resetMetrics(): void;
  close(): void;
}

interface InternalPreparedStatement extends D1PreparedStatementLike {
  readonly __sql: string;
  readonly __binds: SqlitePrimitive[];
}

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
  store: Map<string, string>;
  getCount: number;
  putCount: number;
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
  entries: Map<string, Response>;
  matchCount: number;
  putCount: number;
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
