/**
 * @file worker/market/d1Store.ts
 * @description Cloudflare D1 公開市場行情與 LRU 500 / FIFO 歷史回補資料存取層。
 *
 * 核心職責：
 * 1. 提供嚴格參數化 SQL 查詢與 `isValidMarketSymbol` 代碼白名單驗證，防禦注入與路徑穿越。
 * 2. 實作追蹤清單（`market_tracked_assets`）LRU 最多 500 檔活躍標的淘汰機制（`is_pinned = 1` 永不淘汰，
 *    軟淘汰僅將 `is_active` 設為 0 並完整保留歷史價格）。
 * 3. 提供每日 FIFO 前 N 檔歷史價格回補佇列查詢、成功標記與失敗退避重排（連敗達上限轉 `'failed'`）。
 * 4. 所有批次寫入與 `IN (...)` 查詢皆自動分塊（每句綁定參數 <= 78 個），嚴格遵守 D1 SQLite 變數上限與 CPU 預算。
 */

/** 與 Cloudflare Workers D1PreparedStatement 相容之最小結構介面 */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success?: boolean; meta?: unknown }>;
}

/** 與 Cloudflare Workers D1Database 相容之最小結構介面 */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<Array<{ results?: T[] }>>;
}

/** 公開追蹤清單資料表列（對應 D1 market_tracked_assets，已將 SQLite 0/1 轉為 boolean） */
export interface MarketTrackedAssetRow {
  symbol: string;
  asset_name: string;
  asset_type: string;
  currency: string;
  provider_hint: string;
  last_source: string;
  is_pinned: boolean;
  is_active: boolean;
  evicted_by_lru: boolean;
  created_at: string;
  last_accessed_at: string;
  backfill_status: 'pending' | 'done' | 'failed';
  backfill_attempts: number;
  backfill_last_attempt_at: string | null;
  history_backfilled_from: string | null;
  last_fetched_date: string | null;
  last_error: string | null;
  updated_at: string;
}

/** 每日收盤價／基金淨值資料表列（對應 D1 market_daily_prices） */
export interface MarketDailyPriceRow {
  symbol: string;
  price_date: string;
  close_price: number;
  currency: string;
  source: string;
  updated_at: string;
}

/** 每日匯率資料表列（對應 D1 market_daily_fx） */
export interface MarketDailyFxRow {
  base_currency: string;
  quote_currency: string;
  rate_date: string;
  rate: number;
  source: string;
  updated_at: string;
}

/** D1 操作錯誤 */
export class D1MarketStoreError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'D1MarketStoreError';
    this.status = status;
  }
}

/** 公開行情追蹤清單活躍標的預設上限（0050 固定 51 檔 + 使用者持倉共最多 500 檔） */
export const DEFAULT_LRU_MAX_ACTIVE = 500;

/** 歷史價格回補最大連續失敗次數，達上限後改標記為 failed 避免卡死 FIFO 佇列 */
export const DEFAULT_BACKFILL_MAX_ATTEMPTS = 3;

/** D1 單句 SQL 允許綁定之參數保守上限（SQLite 限制為 100） */
const D1_MAX_BIND_PARAMS = 78;

/** 單次 `db.batch()` 最多包含之語句數 */
const D1_MAX_BATCH_STATEMENTS = 80;

/**
 * 嚴格驗證市場標的代碼白名單（防禦 SSRF、路徑穿越與運算子注入攻擊）：
 * 僅允許英數字、`.` 與 `-`，長度介於 1～15 字元，且拒絕 `..`、首尾點號與任何控制字元。
 */
export function isValidMarketSymbol(symbol: string): boolean {
  if (typeof symbol !== 'string') return false;
  if (symbol.length < 1 || symbol.length > 15) return false;
  if (symbol.includes('..')) return false;
  if (symbol.startsWith('.') || symbol.endsWith('.')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9.-]{0,14}$/.test(symbol);
}

/**
 * 將陣列依固定大小分塊，避免超過 D1 綁定參數或批次語句上限。
 */
function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * 將 D1 查詢回傳之原始追蹤資料列正規化為標準型別。
 */
function normalizeTrackedRow(raw: Record<string, unknown>): MarketTrackedAssetRow {
  const statusRaw = typeof raw.backfill_status === 'string' ? raw.backfill_status : 'pending';
  const backfillStatus: 'pending' | 'done' | 'failed' =
    statusRaw === 'done' || statusRaw === 'failed' ? statusRaw : 'pending';
  const attemptsNum = Number(raw.backfill_attempts ?? 0);

  return {
    symbol: String(raw.symbol ?? ''),
    asset_name: String(raw.asset_name ?? ''),
    asset_type: String(raw.asset_type ?? 'tw_stock'),
    currency: String(raw.currency ?? 'TWD'),
    provider_hint: String(raw.provider_hint ?? 'auto'),
    last_source: String(raw.last_source ?? ''),
    is_pinned: raw.is_pinned === true || Number(raw.is_pinned) === 1,
    is_active: raw.is_active === true || Number(raw.is_active) === 1,
    evicted_by_lru: raw.evicted_by_lru === true || Number(raw.evicted_by_lru) === 1,
    created_at: String(raw.created_at ?? raw.updated_at ?? ''),
    last_accessed_at: String(raw.last_accessed_at ?? raw.updated_at ?? ''),
    backfill_status: backfillStatus,
    backfill_attempts: Number.isFinite(attemptsNum) && attemptsNum >= 0 ? attemptsNum : 0,
    backfill_last_attempt_at:
      typeof raw.backfill_last_attempt_at === 'string' ? raw.backfill_last_attempt_at : null,
    history_backfilled_from:
      typeof raw.history_backfilled_from === 'string' ? raw.history_backfilled_from : null,
    last_fetched_date: typeof raw.last_fetched_date === 'string' ? raw.last_fetched_date : null,
    last_error: typeof raw.last_error === 'string' ? raw.last_error : null,
    updated_at: String(raw.updated_at ?? ''),
  };
}

/**
 * 將 D1 查詢回傳之原始每日價格列正規化為標準型別。
 */
function normalizePriceRow(raw: Record<string, unknown>): MarketDailyPriceRow {
  return {
    symbol: String(raw.symbol ?? ''),
    price_date: String(raw.price_date ?? ''),
    close_price: Number(raw.close_price ?? 0),
    currency: String(raw.currency ?? 'TWD'),
    source: String(raw.source ?? ''),
    updated_at: String(raw.updated_at ?? ''),
  };
}

/**
 * 將 D1 查詢回傳之原始每日匯率列正規化為標準型別。
 */
function normalizeFxRow(raw: Record<string, unknown>): MarketDailyFxRow {
  return {
    base_currency: String(raw.base_currency ?? ''),
    quote_currency: String(raw.quote_currency ?? 'TWD'),
    rate_date: String(raw.rate_date ?? ''),
    rate: Number(raw.rate ?? 0),
    source: String(raw.source ?? ''),
    updated_at: String(raw.updated_at ?? ''),
  };
}

/**
 * 安全執行 D1 批次語句（自動分塊避免超過 D1 單次 batch 上限）。
 */
async function executeBatchedStatements(
  db: D1DatabaseLike,
  statements: D1PreparedStatementLike[]
): Promise<void> {
  if (statements.length === 0) return;
  for (const chunk of chunkArray(statements, D1_MAX_BATCH_STATEMENTS)) {
    await db.batch(chunk);
  }
}

/**
 * 建立封裝 Cloudflare D1 市場行情資料操作的 Store 實例。
 */
export function createD1MarketStore(db: D1DatabaseLike) {
  /**
   * 執行 LRU 500 活躍上限檢查與軟淘汰：
   * 若 `is_active = 1` 總數超過 `maxActive`，挑出最久未被查詢且非 `is_pinned` 的標的設為 `is_active = 0`（保留歷史價格）。
   */
  async function enforceLruCap(maxActive = DEFAULT_LRU_MAX_ACTIVE, nowIso?: string): Promise<string[]> {
    const safeMax = Math.max(1, Math.floor(maxActive));
    const countRow = await db
      .prepare('SELECT COUNT(*) AS cnt FROM market_tracked_assets WHERE is_active = 1')
      .first<{ cnt: number }>();
    const activeCount = Number(countRow?.cnt ?? 0);
    if (activeCount <= safeMax) {
      return [];
    }

    const excess = activeCount - safeMax;
    const victimRes = await db
      .prepare(
        `SELECT symbol FROM market_tracked_assets
         WHERE is_active = 1 AND is_pinned = 0
         ORDER BY last_accessed_at ASC, created_at ASC, symbol ASC
         LIMIT ?`
      )
      .bind(excess)
      .all<{ symbol: string }>();

    const victims = (victimRes.results ?? [])
      .map((r) => String(r.symbol ?? '').trim())
      .filter(Boolean);
    if (victims.length === 0) {
      return [];
    }

    const ts = nowIso || new Date().toISOString();
    const stmts: D1PreparedStatementLike[] = [];
    for (const chunk of chunkArray(victims, D1_MAX_BIND_PARAMS - 1)) {
      const placeholders = chunk.map(() => '?').join(', ');
      stmts.push(
        db
          .prepare(
            `UPDATE market_tracked_assets
             SET is_active = 0, evicted_by_lru = 1, updated_at = ?
             WHERE symbol IN (${placeholders})`
          )
          .bind(ts, ...chunk)
      );
    }
    await executeBatchedStatements(db, stmts);
    return victims;
  }

  return {
    /**
     * 查詢追蹤清單（支援指定代碼清單、啟用狀態與固定追蹤篩選）。
     */
    async getTrackedAssets(params?: {
      symbols?: string[];
      isActive?: boolean;
      isPinned?: boolean;
    }): Promise<MarketTrackedAssetRow[]> {
      const symbolList = Array.from(
        new Set((params?.symbols ?? []).map((s) => s.trim()).filter(Boolean))
      );

      if (params?.symbols && symbolList.length === 0) {
        return [];
      }

      const whereClauses: string[] = [];
      const baseBinds: unknown[] = [];

      if (params?.isActive !== undefined) {
        whereClauses.push('is_active = ?');
        baseBinds.push(params.isActive ? 1 : 0);
      }
      if (params?.isPinned !== undefined) {
        whereClauses.push('is_pinned = ?');
        baseBinds.push(params.isPinned ? 1 : 0);
      }

      const rows: MarketTrackedAssetRow[] = [];

      if (symbolList.length > 0) {
        const chunkSize = Math.max(1, D1_MAX_BIND_PARAMS - baseBinds.length);
        for (const chunk of chunkArray(symbolList, chunkSize)) {
          const placeholders = chunk.map(() => '?').join(', ');
          const sql = `SELECT * FROM market_tracked_assets
            WHERE ${[...whereClauses, `symbol IN (${placeholders})`].join(' AND ')}
            ORDER BY is_pinned DESC, is_active DESC, symbol ASC`;
          const res = await db
            .prepare(sql)
            .bind(...baseBinds, ...chunk)
            .all<Record<string, unknown>>();
          for (const raw of res.results ?? []) {
            rows.push(normalizeTrackedRow(raw));
          }
        }
        return rows.sort((a, b) => {
          if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
          if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
          return a.symbol.localeCompare(b.symbol);
        });
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const res = await db
        .prepare(
          `SELECT * FROM market_tracked_assets ${whereSql}
           ORDER BY is_pinned DESC, is_active DESC, symbol ASC`
        )
        .bind(...baseBinds)
        .all<Record<string, unknown>>();
      return (res.results ?? []).map(normalizeTrackedRow);
    },

    /**
     * 登記或觸碰持倉標的：
     * - 未存在標的以 `INSERT OR IGNORE` 新增（不寫入個人自訂名稱，維持隱私）。
     * - 既有標的刷新 `last_accessed_at`；僅對先前遭 LRU 軟淘汰（`evicted_by_lru = 1`）且非手動模式者復活 `is_active = 1`。
     * - 使用者手動暫停（`is_active = 0, evicted_by_lru = 0`）者絕不自動復活。
     * - 完成後自動執行 LRU 上限檢查（預設 500 檔，pinned 標的永不淘汰）。
     */
    async registerOrTouchTrackedAssets(
      assets: Array<{ symbol: string; assetType: string; currency: string }>,
      nowIso = new Date().toISOString(),
      maxActive = DEFAULT_LRU_MAX_ACTIVE
    ): Promise<MarketTrackedAssetRow[]> {
      if (assets.length === 0) return [];

      const deduped = new Map<string, { symbol: string; assetType: string; currency: string }>();
      for (const a of assets) {
        const symbol = a.symbol.trim();
        if (!symbol || !isValidMarketSymbol(symbol) || deduped.has(symbol)) continue;
        deduped.set(symbol, {
          symbol,
          assetType: a.assetType,
          currency: a.currency,
        });
      }

      const validAssets = Array.from(deduped.values());
      if (validAssets.length === 0) return [];

      const symbols = validAssets.map((a) => a.symbol);
      const existing = await this.getTrackedAssets({ symbols });
      const existingMap = new Map(existing.map((r) => [r.symbol, r]));

      const stmts: D1PreparedStatementLike[] = [];

      // 1. 對尚未存在的標的執行 INSERT OR IGNORE
      for (const asset of validAssets) {
        if (existingMap.has(asset.symbol)) continue;
        stmts.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO market_tracked_assets (
                symbol, asset_name, asset_type, currency, provider_hint, last_source,
                is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at,
                backfill_status, backfill_attempts, backfill_last_attempt_at, history_backfilled_from,
                last_fetched_date, last_error, updated_at
              ) VALUES (?, '', ?, ?, 'auto', '', 0, 1, 0, ?, ?, 'pending', 0, NULL, NULL, NULL, NULL, ?)`
            )
            .bind(asset.symbol, asset.assetType, asset.currency, nowIso, nowIso, nowIso)
        );
      }

      // 2. 刷新既有標的之 last_accessed_at；僅對曾遭 LRU 淘汰（evicted_by_lru = true）且非 manual_only 者復活
      const toTouchOnly: string[] = [];
      const toReviveAndTouch: string[] = [];
      for (const asset of validAssets) {
        const prev = existingMap.get(asset.symbol);
        if (!prev) continue;
        if (!prev.is_active && prev.evicted_by_lru && prev.provider_hint !== 'manual_only') {
          toReviveAndTouch.push(asset.symbol);
        } else {
          toTouchOnly.push(asset.symbol);
        }
      }

      for (const chunk of chunkArray(toTouchOnly, D1_MAX_BIND_PARAMS - 1)) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `UPDATE market_tracked_assets
               SET last_accessed_at = ?
               WHERE symbol IN (${placeholders})`
            )
            .bind(nowIso, ...chunk)
        );
      }

      for (const chunk of chunkArray(toReviveAndTouch, D1_MAX_BIND_PARAMS - 2)) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `UPDATE market_tracked_assets
               SET is_active = 1, evicted_by_lru = 0, last_accessed_at = ?, updated_at = ?
               WHERE symbol IN (${placeholders})`
            )
            .bind(nowIso, nowIso, ...chunk)
        );
      }

      await executeBatchedStatements(db, stmts);

      // 3. 強制執行 LRU 500 活躍標的上限
      await enforceLruCap(maxActive, nowIso);

      return this.getTrackedAssets({ symbols });
    },

    /**
     * 刷新已存在標的之最近查詢時間（用於 `/api/market/history` 等純查詢路徑），
     * 僅對先前遭 LRU 軟淘汰（`evicted_by_lru = 1`）且非 `manual_only` 者重新啟用並套用 LRU 500 上限。
     */
    async touchTrackedAssets(
      symbols: string[],
      nowIso = new Date().toISOString(),
      maxActive = DEFAULT_LRU_MAX_ACTIVE
    ): Promise<void> {
      const cleanSymbols = Array.from(
        new Set(symbols.map((s) => s.trim()).filter((s) => isValidMarketSymbol(s)))
      );
      if (cleanSymbols.length === 0) return;

      const existing = await this.getTrackedAssets({ symbols: cleanSymbols });
      if (existing.length === 0) return;

      const stmts: D1PreparedStatementLike[] = [];
      const reviveList = existing
        .filter((r) => !r.is_active && r.evicted_by_lru && r.provider_hint !== 'manual_only')
        .map((r) => r.symbol);
      const reviveSet = new Set(reviveList);
      const touchOnlyList = existing
        .filter((r) => !reviveSet.has(r.symbol))
        .map((r) => r.symbol);

      for (const chunk of chunkArray(touchOnlyList, D1_MAX_BIND_PARAMS - 1)) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `UPDATE market_tracked_assets
               SET last_accessed_at = ?
               WHERE symbol IN (${placeholders})`
            )
            .bind(nowIso, ...chunk)
        );
      }

      for (const chunk of chunkArray(reviveList, D1_MAX_BIND_PARAMS - 2)) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `UPDATE market_tracked_assets
               SET is_active = 1, evicted_by_lru = 0, last_accessed_at = ?, updated_at = ?
               WHERE symbol IN (${placeholders})`
            )
            .bind(nowIso, nowIso, ...chunk)
        );
      }

      await executeBatchedStatements(db, stmts);
      if (reviveList.length > 0) {
        await enforceLruCap(maxActive, nowIso);
      }
    },

    /**
     * 同步固定追蹤清單（0050 本身與成分股）：
     * - 清單內標的標記為 `is_pinned = 1, is_active = 1`（若尚無公開名稱則寫入官方名稱）。
     * - 已移出 0050 的舊成分股降為 `is_pinned = 0`（回歸一般 LRU 池，不立即刪除）。
     * - 完成後套用 LRU 500 活躍上限。
     */
    async syncPinned0050Constituents(
      constituents: Array<{ symbol: string; assetName: string; assetType: 'tw_stock' | 'tw_etf' }>,
      nowIso = new Date().toISOString(),
      maxActive = DEFAULT_LRU_MAX_ACTIVE
    ): Promise<{ pinnedCount: number; unpinnedCount: number }> {
      if (constituents.length === 0) {
        return { pinnedCount: 0, unpinnedCount: 0 };
      }

      const validItems = constituents.filter((c) => isValidMarketSymbol(c.symbol.trim()));
      if (validItems.length === 0) {
        return { pinnedCount: 0, unpinnedCount: 0 };
      }

      const currentPinned = await this.getTrackedAssets({ isPinned: true });
      const targetSymbolSet = new Set(validItems.map((c) => c.symbol.trim()));

      const toUnpin = currentPinned
        .filter((row) => row.asset_type !== 'index' && !targetSymbolSet.has(row.symbol))
        .map((row) => row.symbol);

      const stmts: D1PreparedStatementLike[] = [];

      for (const item of validItems) {
        const sym = item.symbol.trim();
        const name = item.assetName.trim();
        stmts.push(
          db
            .prepare(
              `INSERT INTO market_tracked_assets (
                symbol, asset_name, asset_type, currency, provider_hint, last_source,
                is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at,
                backfill_status, backfill_attempts, backfill_last_attempt_at, history_backfilled_from,
                last_fetched_date, last_error, updated_at
              ) VALUES (?, ?, ?, 'TWD', 'auto', '', 1, 1, 0, ?, ?, 'pending', 0, NULL, NULL, NULL, NULL, ?)
              ON CONFLICT(symbol) DO UPDATE SET
                is_pinned = 1,
                is_active = CASE WHEN provider_hint = 'manual_only' THEN is_active ELSE 1 END,
                evicted_by_lru = 0,
                asset_name = CASE WHEN asset_name = '' THEN excluded.asset_name ELSE asset_name END,
                last_accessed_at = excluded.last_accessed_at,
                updated_at = excluded.updated_at`
            )
            .bind(sym, name, item.assetType, nowIso, nowIso, nowIso)
        );
      }

      for (const chunk of chunkArray(toUnpin, D1_MAX_BIND_PARAMS - 1)) {
        const placeholders = chunk.map(() => '?').join(', ');
        stmts.push(
          db
            .prepare(
              `UPDATE market_tracked_assets
               SET is_pinned = 0, updated_at = ?
               WHERE symbol IN (${placeholders})`
            )
            .bind(nowIso, ...chunk)
        );
      }

      await executeBatchedStatements(db, stmts);
      await enforceLruCap(maxActive, nowIso);

      return { pinnedCount: validItems.length, unpinnedCount: toUnpin.length };
    },

    /**
     * 更新指定追蹤標的欄位，若標的不存在則回傳 null。
     */
    async patchTrackedAsset(
      symbol: string,
      patch: Partial<
        Pick<
          MarketTrackedAssetRow,
          | 'asset_name'
          | 'provider_hint'
          | 'last_source'
          | 'is_active'
          | 'last_fetched_date'
          | 'last_error'
          | 'updated_at'
        >
      >
    ): Promise<MarketTrackedAssetRow | null> {
      if (!isValidMarketSymbol(symbol)) {
        throw new D1MarketStoreError('無效的追蹤標的代碼格式', 400);
      }

      const assignments: string[] = [];
      const values: unknown[] = [];

      if (patch.asset_name !== undefined) {
        assignments.push('asset_name = ?');
        values.push(patch.asset_name);
      }
      if (patch.provider_hint !== undefined) {
        assignments.push('provider_hint = ?');
        values.push(patch.provider_hint);
      }
      if (patch.last_source !== undefined) {
        assignments.push('last_source = ?');
        values.push(patch.last_source);
      }
      if (patch.is_active !== undefined) {
        assignments.push('is_active = ?');
        values.push(patch.is_active ? 1 : 0);
        // 使用者顯式切換啟停狀態時，清除自動 LRU 淘汰旗標，避免之後自動復活覆蓋手動停用決定
        assignments.push('evicted_by_lru = 0');
      }
      if (patch.last_fetched_date !== undefined) {
        assignments.push('last_fetched_date = ?');
        values.push(patch.last_fetched_date);
      }
      if (patch.last_error !== undefined) {
        assignments.push('last_error = ?');
        values.push(patch.last_error);
      }

      const updatedAt = patch.updated_at || new Date().toISOString();
      assignments.push('updated_at = ?');
      values.push(updatedAt);

      if (assignments.length === 1) {
        const existing = await this.getTrackedAssets({ symbols: [symbol] });
        return existing[0] ?? null;
      }

      await db
        .prepare(`UPDATE market_tracked_assets SET ${assignments.join(', ')} WHERE symbol = ?`)
        .bind(...values, symbol)
        .run();

      const rows = await this.getTrackedAssets({ symbols: [symbol] });
      return rows[0] ?? null;
    },

    /**
     * 批次更新多檔追蹤標的之狀態欄位（供 Cron 使用 `db.batch()` 節省 CPU 與往返時間）。
     */
    async batchUpdateTrackedStatuses(
      updates: Array<{
        symbol: string;
        lastSource?: string;
        lastFetchedDate?: string | null;
        lastError?: string | null;
        assetName?: string;
        updatedAt?: string;
      }>
    ): Promise<void> {
      if (updates.length === 0) return;
      const nowIso = new Date().toISOString();
      const stmts: D1PreparedStatementLike[] = [];

      for (const item of updates) {
        if (!isValidMarketSymbol(item.symbol)) continue;
        const ts = item.updatedAt || nowIso;
        if (item.lastError !== undefined && item.lastSource === undefined) {
          stmts.push(
            db
              .prepare(
                `UPDATE market_tracked_assets
                 SET last_error = ?, updated_at = ?
                 WHERE symbol = ?`
              )
              .bind(item.lastError, ts, item.symbol)
          );
          continue;
        }

        stmts.push(
          db
            .prepare(
              `UPDATE market_tracked_assets
               SET last_source = COALESCE(?, last_source),
                   last_fetched_date = COALESCE(?, last_fetched_date),
                   last_error = ?,
                   asset_name = CASE WHEN asset_name = '' AND ? != '' THEN ? ELSE asset_name END,
                   updated_at = ?
               WHERE symbol = ?`
            )
            .bind(
              item.lastSource ?? null,
              item.lastFetchedDate ?? null,
              item.lastError ?? null,
              item.assetName?.trim() || '',
              item.assetName?.trim() || '',
              ts,
              item.symbol
            )
        );
      }

      await executeBatchedStatements(db, stmts);
    },

    /**
     * 依 FIFO 順序撈取尚未完成 2020 歷史回補之活躍標的（最多 `limit` 檔）。
     * 排序條件 `backfill_attempts ASC, created_at ASC` 確保失敗標的會自動退排至未失敗新標的之後，絕不卡死隊列。
     */
    async getNextBackfillBatch(limit = 5): Promise<MarketTrackedAssetRow[]> {
      const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
      const res = await db
        .prepare(
          `SELECT * FROM market_tracked_assets
           WHERE is_active = 1
             AND provider_hint != 'manual_only'
             AND backfill_status = 'pending'
           ORDER BY backfill_attempts ASC, created_at ASC, symbol ASC
           LIMIT ?`
        )
        .bind(safeLimit)
        .all<Record<string, unknown>>();
      return (res.results ?? []).map(normalizeTrackedRow);
    },

    /**
     * 標記單一標的已完成歷史價格回補。
     */
    async markBackfillSuccess(
      symbol: string,
      fromDate: string,
      nowIso = new Date().toISOString()
    ): Promise<void> {
      if (!isValidMarketSymbol(symbol)) return;
      await db
        .prepare(
          `UPDATE market_tracked_assets
           SET backfill_status = 'done',
               history_backfilled_from = ?,
               backfill_attempts = 0,
               backfill_last_attempt_at = ?,
               last_error = NULL,
               updated_at = ?
           WHERE symbol = ?`
        )
        .bind(fromDate, nowIso, nowIso, symbol)
        .run();
    },

    /**
     * 記錄單一標的歷史回補失敗；遞增 `backfill_attempts`，達上限（預設 3 次）時轉為 `'failed'` 停止自動重試。
     */
    async markBackfillFailure(
      symbol: string,
      errorMessage: string,
      nowIso = new Date().toISOString(),
      maxAttempts = DEFAULT_BACKFILL_MAX_ATTEMPTS
    ): Promise<{ status: 'pending' | 'failed'; attempts: number }> {
      if (!isValidMarketSymbol(symbol)) {
        return { status: 'failed', attempts: maxAttempts };
      }

      const currentRows = await this.getTrackedAssets({ symbols: [symbol] });
      const prevAttempts = currentRows[0]?.backfill_attempts ?? 0;
      const nextAttempts = prevAttempts + 1;
      const nextStatus: 'pending' | 'failed' = nextAttempts >= maxAttempts ? 'failed' : 'pending';
      const safeError = errorMessage.trim().slice(0, 200);

      await db
        .prepare(
          `UPDATE market_tracked_assets
           SET backfill_status = ?,
               backfill_attempts = ?,
               backfill_last_attempt_at = ?,
               last_error = ?,
               updated_at = ?
           WHERE symbol = ?`
        )
        .bind(nextStatus, nextAttempts, nowIso, safeError, nowIso, symbol)
        .run();

      return { status: nextStatus, attempts: nextAttempts };
    },

    /**
     * 輕量查詢指定標的列表之「今日快取」與「最近一筆保底收盤價」，避免將 2020 至今全量日線讀進記憶體。
     */
    async getLatestPricesBySymbols(
      symbols: string[],
      today: string
    ): Promise<{
      todayMap: Map<string, MarketDailyPriceRow>;
      latestMap: Map<string, MarketDailyPriceRow>;
    }> {
      const cleanSymbols = Array.from(new Set(symbols.map((s) => s.trim()).filter(Boolean)));
      const todayMap = new Map<string, MarketDailyPriceRow>();
      const latestMap = new Map<string, MarketDailyPriceRow>();

      if (cleanSymbols.length === 0) {
        return { todayMap, latestMap };
      }

      for (const chunk of chunkArray(cleanSymbols, D1_MAX_BIND_PARAMS)) {
        const placeholders = chunk.map(() => '?').join(', ');
        // 使用關聯查詢取出每個 symbol 最新日期的一筆資料（包含今日即為最新），僅回傳每個標的最多 1 列
        const latestRes = await db
          .prepare(
            `SELECT p.* FROM market_daily_prices p
             INNER JOIN (
               SELECT symbol, MAX(price_date) AS max_date
               FROM market_daily_prices
               WHERE symbol IN (${placeholders})
               GROUP BY symbol
             ) m ON p.symbol = m.symbol AND p.price_date = m.max_date`
          )
          .bind(...chunk)
          .all<Record<string, unknown>>();

        for (const raw of latestRes.results ?? []) {
          const row = normalizePriceRow(raw);
          latestMap.set(row.symbol, row);
          if (row.price_date === today) {
            todayMap.set(row.symbol, row);
          }
        }
      }

      // 若當日日期為補寫但資料庫存在比 today 更新之異常日期時，額外針對尚未在 todayMap 的標的檢查精確 today 列
      const missingToday = cleanSymbols.filter((s) => !todayMap.has(s) && latestMap.has(s));
      if (missingToday.length > 0) {
        for (const chunk of chunkArray(missingToday, D1_MAX_BIND_PARAMS - 1)) {
          const placeholders = chunk.map(() => '?').join(', ');
          const todayRes = await db
            .prepare(
              `SELECT * FROM market_daily_prices
               WHERE price_date = ? AND symbol IN (${placeholders})`
            )
            .bind(today, ...chunk)
            .all<Record<string, unknown>>();
          for (const raw of todayRes.results ?? []) {
            const row = normalizePriceRow(raw);
            todayMap.set(row.symbol, row);
          }
        }
      }

      return { todayMap, latestMap };
    },

    /**
     * 查詢每日收盤價／淨值快取（支援代碼清單、起訖日期、排序與筆數限制）。
     */
    async getDailyPrices(params: {
      symbols?: string[];
      startDate?: string;
      endDate?: string;
      exactDate?: string;
      order?: 'price_date.asc' | 'price_date.desc';
      limit?: number;
    }): Promise<MarketDailyPriceRow[]> {
      const symbolList = Array.from(
        new Set((params.symbols ?? []).map((s) => s.trim()).filter(Boolean))
      );
      if (params.symbols && symbolList.length === 0) {
        return [];
      }

      const whereClauses: string[] = [];
      const baseBinds: unknown[] = [];

      if (params.exactDate) {
        whereClauses.push('price_date = ?');
        baseBinds.push(params.exactDate);
      }
      if (params.startDate) {
        whereClauses.push('price_date >= ?');
        baseBinds.push(params.startDate);
      }
      if (params.endDate) {
        whereClauses.push('price_date <= ?');
        baseBinds.push(params.endDate);
      }

      const isDesc = params.order === 'price_date.desc';
      const orderSql = isDesc ? 'price_date DESC, symbol ASC' : 'price_date ASC, symbol ASC';

      const rows: MarketDailyPriceRow[] = [];

      if (symbolList.length > 0) {
        const reserve = baseBinds.length + (params.limit !== undefined ? 1 : 0);
        const chunkSize = Math.max(1, D1_MAX_BIND_PARAMS - reserve);
        for (const chunk of chunkArray(symbolList, chunkSize)) {
          const placeholders = chunk.map(() => '?').join(', ');
          const allWhere = [...whereClauses, `symbol IN (${placeholders})`];
          const limitSql = params.limit !== undefined ? ' LIMIT ?' : '';
          const binds =
            params.limit !== undefined
              ? [...baseBinds, ...chunk, Math.max(0, Math.floor(params.limit))]
              : [...baseBinds, ...chunk];
          const res = await db
            .prepare(
              `SELECT * FROM market_daily_prices
               WHERE ${allWhere.join(' AND ')}
               ORDER BY ${orderSql}${limitSql}`
            )
            .bind(...binds)
            .all<Record<string, unknown>>();
          for (const raw of res.results ?? []) {
            rows.push(normalizePriceRow(raw));
          }
        }

        rows.sort((a, b) => {
          if (a.price_date !== b.price_date) {
            return isDesc
              ? b.price_date.localeCompare(a.price_date)
              : a.price_date.localeCompare(b.price_date);
          }
          return a.symbol.localeCompare(b.symbol);
        });

        return params.limit !== undefined ? rows.slice(0, params.limit) : rows;
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const limitSql = params.limit !== undefined ? ' LIMIT ?' : '';
      const binds =
        params.limit !== undefined
          ? [...baseBinds, Math.max(0, Math.floor(params.limit))]
          : baseBinds;
      const res = await db
        .prepare(`SELECT * FROM market_daily_prices ${whereSql} ORDER BY ${orderSql}${limitSql}`)
        .bind(...binds)
        .all<Record<string, unknown>>();

      return (res.results ?? []).map(normalizePriceRow);
    },

    /**
     * 寫入或忽略每日收盤價／淨值快取（支援 `upsert` 或歷史回補專用 `insert_ignore`）。
     */
    async upsertDailyPrices(
      rows: Array<Omit<MarketDailyPriceRow, 'updated_at'> & { updated_at?: string }>,
      mode: 'upsert' | 'insert_ignore' = 'upsert'
    ): Promise<MarketDailyPriceRow[]> {
      if (rows.length === 0) return [];
      const nowIso = new Date().toISOString();
      const normalized = rows.map((r) => ({
        symbol: r.symbol.trim(),
        price_date: r.price_date.trim(),
        close_price: Number(r.close_price),
        currency: r.currency.trim().toUpperCase(),
        source: r.source.trim(),
        updated_at: r.updated_at || nowIso,
      }));

      // 每筆 6 個欄位，單句最多 13 筆 = 78 綁定參數
      const perStmtRows = Math.floor(D1_MAX_BIND_PARAMS / 6);
      const stmts: D1PreparedStatementLike[] = [];

      for (const chunk of chunkArray(normalized, perStmtRows)) {
        const valuePlaceholders = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
        const binds: unknown[] = [];
        for (const r of chunk) {
          binds.push(r.symbol, r.price_date, r.close_price, r.currency, r.source, r.updated_at);
        }

        const sql =
          mode === 'insert_ignore'
            ? `INSERT OR IGNORE INTO market_daily_prices
               (symbol, price_date, close_price, currency, source, updated_at)
               VALUES ${valuePlaceholders}`
            : `INSERT INTO market_daily_prices
               (symbol, price_date, close_price, currency, source, updated_at)
               VALUES ${valuePlaceholders}
               ON CONFLICT(symbol, price_date) DO UPDATE SET
                 close_price = excluded.close_price,
                 currency = excluded.currency,
                 source = excluded.source,
                 updated_at = excluded.updated_at`;

        stmts.push(db.prepare(sql).bind(...binds));
      }

      await executeBatchedStatements(db, stmts);
      return normalized;
    },

    /**
     * 查詢每日匯率快取（對 TWD）。
     */
    async getDailyFx(params: {
      baseCurrencies?: string[];
      quoteCurrency?: string;
      startDate?: string;
      endDate?: string;
      exactDate?: string;
      order?: 'rate_date.asc' | 'rate_date.desc';
      limit?: number;
    }): Promise<MarketDailyFxRow[]> {
      const baseList = Array.from(
        new Set((params.baseCurrencies ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean))
      );
      if (params.baseCurrencies && baseList.length === 0) {
        return [];
      }

      const quote = (params.quoteCurrency ?? 'TWD').trim().toUpperCase();
      const whereClauses: string[] = ['quote_currency = ?'];
      const baseBinds: unknown[] = [quote];

      if (params.exactDate) {
        whereClauses.push('rate_date = ?');
        baseBinds.push(params.exactDate);
      }
      if (params.startDate) {
        whereClauses.push('rate_date >= ?');
        baseBinds.push(params.startDate);
      }
      if (params.endDate) {
        whereClauses.push('rate_date <= ?');
        baseBinds.push(params.endDate);
      }

      const isDesc = params.order === 'rate_date.desc';
      const orderSql = isDesc
        ? 'rate_date DESC, base_currency ASC'
        : 'rate_date ASC, base_currency ASC';

      const rows: MarketDailyFxRow[] = [];

      if (baseList.length > 0) {
        const reserve = baseBinds.length + (params.limit !== undefined ? 1 : 0);
        const chunkSize = Math.max(1, D1_MAX_BIND_PARAMS - reserve);
        for (const chunk of chunkArray(baseList, chunkSize)) {
          const placeholders = chunk.map(() => '?').join(', ');
          const allWhere = [...whereClauses, `base_currency IN (${placeholders})`];
          const limitSql = params.limit !== undefined ? ' LIMIT ?' : '';
          const binds =
            params.limit !== undefined
              ? [...baseBinds, ...chunk, Math.max(0, Math.floor(params.limit))]
              : [...baseBinds, ...chunk];
          const res = await db
            .prepare(
              `SELECT * FROM market_daily_fx
               WHERE ${allWhere.join(' AND ')}
               ORDER BY ${orderSql}${limitSql}`
            )
            .bind(...binds)
            .all<Record<string, unknown>>();
          for (const raw of res.results ?? []) {
            rows.push(normalizeFxRow(raw));
          }
        }

        rows.sort((a, b) => {
          if (a.rate_date !== b.rate_date) {
            return isDesc
              ? b.rate_date.localeCompare(a.rate_date)
              : a.rate_date.localeCompare(b.rate_date);
          }
          return a.base_currency.localeCompare(b.base_currency);
        });

        return params.limit !== undefined ? rows.slice(0, params.limit) : rows;
      }

      const limitSql = params.limit !== undefined ? ' LIMIT ?' : '';
      const binds =
        params.limit !== undefined
          ? [...baseBinds, Math.max(0, Math.floor(params.limit))]
          : baseBinds;
      const res = await db
        .prepare(
          `SELECT * FROM market_daily_fx
           WHERE ${whereClauses.join(' AND ')}
           ORDER BY ${orderSql}${limitSql}`
        )
        .bind(...binds)
        .all<Record<string, unknown>>();
      return (res.results ?? []).map(normalizeFxRow);
    },

    /**
     * 寫入或忽略每日匯率快取。
     */
    async upsertDailyFx(
      rows: Array<Omit<MarketDailyFxRow, 'updated_at'> & { updated_at?: string }>,
      mode: 'upsert' | 'insert_ignore' = 'upsert'
    ): Promise<MarketDailyFxRow[]> {
      if (rows.length === 0) return [];
      const nowIso = new Date().toISOString();
      const normalized = rows.map((r) => ({
        base_currency: r.base_currency.trim().toUpperCase(),
        quote_currency: r.quote_currency.trim().toUpperCase(),
        rate_date: r.rate_date.trim(),
        rate: Number(r.rate),
        source: r.source.trim(),
        updated_at: r.updated_at || nowIso,
      }));

      const perStmtRows = Math.floor(D1_MAX_BIND_PARAMS / 6);
      const stmts: D1PreparedStatementLike[] = [];

      for (const chunk of chunkArray(normalized, perStmtRows)) {
        const valuePlaceholders = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
        const binds: unknown[] = [];
        for (const r of chunk) {
          binds.push(
            r.base_currency,
            r.quote_currency,
            r.rate_date,
            r.rate,
            r.source,
            r.updated_at
          );
        }

        const sql =
          mode === 'insert_ignore'
            ? `INSERT OR IGNORE INTO market_daily_fx
               (base_currency, quote_currency, rate_date, rate, source, updated_at)
               VALUES ${valuePlaceholders}`
            : `INSERT INTO market_daily_fx
               (base_currency, quote_currency, rate_date, rate, source, updated_at)
               VALUES ${valuePlaceholders}
               ON CONFLICT(base_currency, quote_currency, rate_date) DO UPDATE SET
                 rate = excluded.rate,
                 source = excluded.source,
                 updated_at = excluded.updated_at`;

        stmts.push(db.prepare(sql).bind(...binds));
      }

      await executeBatchedStatements(db, stmts);
      return normalized;
    },

    /**
     * 查詢指定外幣最早的匯率日期，用於判斷是否尚未補齊 2020 年起歷史匯率。
     */
    async getEarliestFxDate(baseCurrency: string, quoteCurrency = 'TWD'): Promise<string | null> {
      const row = await db
        .prepare(
          `SELECT MIN(rate_date) AS min_date
           FROM market_daily_fx
           WHERE base_currency = ? AND quote_currency = ?`
        )
        .bind(baseCurrency.trim().toUpperCase(), quoteCurrency.trim().toUpperCase())
        .first<{ min_date: string | null }>();
      return typeof row?.min_date === 'string' ? row.min_date : null;
    },

    /**
     * 查詢指定資料表之全域最新 updated_at 與總筆數（僅 1 次精簡聚合查詢）。
     */
    async getTableSyncMeta(
      table: 'market_tracked_assets' | 'market_daily_prices' | 'market_daily_fx'
    ): Promise<{ updatedAt: string | null; count: number }> {
      // 白名單保護資料表名稱，防止任何動態識別字風險
      const allowedTables = new Set([
        'market_tracked_assets',
        'market_daily_prices',
        'market_daily_fx',
      ]);
      if (!allowedTables.has(table)) {
        throw new D1MarketStoreError('不合法的資料表名稱', 400);
      }

      const row = await db
        .prepare(
          `SELECT MAX(updated_at) AS latest_updated_at, COUNT(*) AS total_count FROM ${table}`
        )
        .first<{ latest_updated_at: string | null; total_count: number }>();

      const updatedAt = typeof row?.latest_updated_at === 'string' ? row.latest_updated_at : null;
      const count = Number(row?.total_count ?? 0);
      return {
        updatedAt,
        count: Number.isFinite(count) && count >= 0 ? count : 0,
      };
    },

    /**
     * 依 optional sinceUpdatedAt 撈取追蹤清單。
     */
    async getAllTrackedAssetsSince(sinceUpdatedAt?: string): Promise<MarketTrackedAssetRow[]> {
      if (sinceUpdatedAt) {
        const res = await db
          .prepare(
            `SELECT * FROM market_tracked_assets
             WHERE updated_at > ?
             ORDER BY updated_at ASC, symbol ASC`
          )
          .bind(sinceUpdatedAt)
          .all<Record<string, unknown>>();
        return (res.results ?? []).map(normalizeTrackedRow);
      }

      const res = await db
        .prepare(
          `SELECT * FROM market_tracked_assets
           ORDER BY is_pinned DESC, is_active DESC, symbol ASC`
        )
        .all<Record<string, unknown>>();
      return (res.results ?? []).map(normalizeTrackedRow);
    },

    /**
     * 依指定標的（或 latestOnly 僅取每檔最新一筆）與 optional sinceUpdatedAt 撈取每日價格，
     * 避免一次性將數十萬筆歷史日線全量傾倒至前端。
     */
    async getDailyPricesForBackup(params?: {
      symbols?: string[];
      sinceUpdatedAt?: string;
      latestOnly?: boolean;
    }): Promise<MarketDailyPriceRow[]> {
      const symbols = Array.from(
        new Set((params?.symbols ?? []).map((s) => s.trim()).filter((s) => isValidMarketSymbol(s)))
      );

      if (params?.symbols && symbols.length === 0) {
        return [];
      }

      if (params?.latestOnly) {
        if (symbols.length > 0) {
          const rows: MarketDailyPriceRow[] = [];
          for (const chunk of chunkArray(symbols, D1_MAX_BIND_PARAMS - (params.sinceUpdatedAt ? 1 : 0))) {
            const placeholders = chunk.map(() => '?').join(', ');
            const sinceClause = params.sinceUpdatedAt ? ' AND p.updated_at > ?' : '';
            const binds = params.sinceUpdatedAt ? [...chunk, params.sinceUpdatedAt] : chunk;
            const res = await db
              .prepare(
                `SELECT p.* FROM market_daily_prices p
                 INNER JOIN (
                   SELECT symbol, MAX(price_date) AS max_date
                   FROM market_daily_prices
                   WHERE symbol IN (${placeholders})
                   GROUP BY symbol
                 ) m ON p.symbol = m.symbol AND p.price_date = m.max_date
                 WHERE 1=1${sinceClause}
                 ORDER BY p.price_date ASC, p.symbol ASC`
              )
              .bind(...binds)
              .all<Record<string, unknown>>();
            for (const raw of res.results ?? []) {
              rows.push(normalizePriceRow(raw));
            }
          }
          return rows;
        }

        const sinceClause = params?.sinceUpdatedAt ? ' WHERE p.updated_at > ?' : '';
        const stmt = db.prepare(
          `SELECT p.* FROM market_daily_prices p
           INNER JOIN (
             SELECT symbol, MAX(price_date) AS max_date
             FROM market_daily_prices
             GROUP BY symbol
           ) m ON p.symbol = m.symbol AND p.price_date = m.max_date${sinceClause}
           ORDER BY p.price_date ASC, p.symbol ASC`
        );
        const res = params?.sinceUpdatedAt
          ? await stmt.bind(params.sinceUpdatedAt).all<Record<string, unknown>>()
          : await stmt.all<Record<string, unknown>>();
        return (res.results ?? []).map(normalizePriceRow);
      }

      if (symbols.length > 0) {
        const rows: MarketDailyPriceRow[] = [];
        const reserve = params?.sinceUpdatedAt ? 1 : 0;
        for (const chunk of chunkArray(symbols, D1_MAX_BIND_PARAMS - reserve)) {
          const placeholders = chunk.map(() => '?').join(', ');
          const sinceClause = params?.sinceUpdatedAt ? ' AND updated_at > ?' : '';
          const binds = params?.sinceUpdatedAt ? [...chunk, params.sinceUpdatedAt] : chunk;
          const res = await db
            .prepare(
              `SELECT * FROM market_daily_prices
               WHERE symbol IN (${placeholders})${sinceClause}
               ORDER BY price_date ASC, symbol ASC`
            )
            .bind(...binds)
            .all<Record<string, unknown>>();
          for (const raw of res.results ?? []) {
            rows.push(normalizePriceRow(raw));
          }
        }
        return rows.sort((a, b) =>
          a.price_date !== b.price_date
            ? a.price_date.localeCompare(b.price_date)
            : a.symbol.localeCompare(b.symbol)
        );
      }

      if (params?.sinceUpdatedAt) {
        const res = await db
          .prepare(
            `SELECT * FROM market_daily_prices
             WHERE updated_at > ?
             ORDER BY price_date ASC, symbol ASC`
          )
          .bind(params.sinceUpdatedAt)
          .all<Record<string, unknown>>();
        return (res.results ?? []).map(normalizePriceRow);
      }

      const res = await db
        .prepare(
          `SELECT * FROM market_daily_prices
           ORDER BY price_date ASC, symbol ASC`
        )
        .all<Record<string, unknown>>();
      return (res.results ?? []).map(normalizePriceRow);
    },

    /**
     * 依指定外幣清單與 optional sinceUpdatedAt 撈取每日匯率。
     */
    async getDailyFxForBackup(params?: {
      baseCurrencies?: string[];
      sinceUpdatedAt?: string;
    }): Promise<MarketDailyFxRow[]> {
      const currencies = Array.from(
        new Set((params?.baseCurrencies ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean))
      );
      if (params?.baseCurrencies && currencies.length === 0) {
        return [];
      }

      if (currencies.length > 0) {
        const rows: MarketDailyFxRow[] = [];
        const reserve = 1 + (params?.sinceUpdatedAt ? 1 : 0);
        for (const chunk of chunkArray(currencies, D1_MAX_BIND_PARAMS - reserve)) {
          const placeholders = chunk.map(() => '?').join(', ');
          const sinceClause = params?.sinceUpdatedAt ? ' AND updated_at > ?' : '';
          const binds = params?.sinceUpdatedAt
            ? ['TWD', ...chunk, params.sinceUpdatedAt]
            : ['TWD', ...chunk];
          const res = await db
            .prepare(
              `SELECT * FROM market_daily_fx
               WHERE quote_currency = ? AND base_currency IN (${placeholders})${sinceClause}
               ORDER BY rate_date ASC, base_currency ASC`
            )
            .bind(...binds)
            .all<Record<string, unknown>>();
          for (const raw of res.results ?? []) {
            rows.push(normalizeFxRow(raw));
          }
        }
        return rows.sort((a, b) =>
          a.rate_date !== b.rate_date
            ? a.rate_date.localeCompare(b.rate_date)
            : a.base_currency.localeCompare(b.base_currency)
        );
      }

      if (params?.sinceUpdatedAt) {
        const res = await db
          .prepare(
            `SELECT * FROM market_daily_fx
             WHERE quote_currency = 'TWD' AND updated_at > ?
             ORDER BY rate_date ASC, base_currency ASC`
          )
          .bind(params.sinceUpdatedAt)
          .all<Record<string, unknown>>();
        return (res.results ?? []).map(normalizeFxRow);
      }

      const res = await db
        .prepare(
          `SELECT * FROM market_daily_fx
           WHERE quote_currency = 'TWD'
           ORDER BY rate_date ASC, base_currency ASC`
        )
        .all<Record<string, unknown>>();
      return (res.results ?? []).map(normalizeFxRow);
    },
  };
}

/** D1 市場行情 Store 實例型別 */
export type D1MarketStore = ReturnType<typeof createD1MarketStore>;
