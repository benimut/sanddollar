-- =============================================================================
-- Sand Dollar 投資紀錄模組 — Cloudflare D1 公開每日市場行情快取初始化腳本
-- 注意：本資料庫僅儲存公開標的追蹤清單、每日收盤價／淨值與每日匯率，
--       嚴禁儲存任何個人帳戶、持股數量、成交價格或交易明細（維持 Local-First 隱私邊界）。
-- =============================================================================

-- 1. 公開追蹤清單（0050 成分股固定追蹤 + 使用者持倉動態登記，採 LRU 最多 500 檔活躍標的）
CREATE TABLE IF NOT EXISTS market_tracked_assets (
  symbol TEXT PRIMARY KEY,
  asset_name TEXT NOT NULL DEFAULT '',
  asset_type TEXT NOT NULL,                    -- 資產類型：'tw_stock' | 'tw_etf' | 'us_stock' | 'us_etf' | 'fund'
  currency TEXT NOT NULL DEFAULT 'TWD',        -- 計價幣別，如 'TWD'、'USD'
  provider_hint TEXT NOT NULL DEFAULT 'auto',  -- 報價來源提示：'auto' | 'twse' | 'tpex' | 'yahoo' | 'tw_fund' | 'manual_only'
  last_source TEXT NOT NULL DEFAULT '',        -- 上次成功抓取之實際報價資訊來源名稱
  is_pinned INTEGER NOT NULL DEFAULT 0,        -- 1 = 0050 本身或其成分股，永不遭 LRU 淘汰
  is_active INTEGER NOT NULL DEFAULT 1,        -- 1 = 啟用自動每日排程與按需抓取，0 = 暫停或已遭 LRU 軟淘汰
  evicted_by_lru INTEGER NOT NULL DEFAULT 0,   -- 1 = 曾遭 LRU 500 軟淘汰，重新被查詢時可自動復活；手動暫停則為 0
  created_at TEXT NOT NULL,                    -- ISO 8601 建立時間（供 FIFO 歷史回補排序）
  last_accessed_at TEXT NOT NULL,              -- ISO 8601 最近查詢時間（供 LRU 500 淘汰排序）
  backfill_status TEXT NOT NULL DEFAULT 'pending', -- 歷史回補狀態：'pending' | 'done' | 'failed'
  backfill_attempts INTEGER NOT NULL DEFAULT 0,    -- 歷史回補連續失敗次數（達 3 次轉為 'failed'）
  backfill_last_attempt_at TEXT,                   -- 上次嘗試歷史回補時間（ISO 8601）
  history_backfilled_from TEXT,                    -- 已完成回補的歷史起始日期（YYYY-MM-DD）
  last_fetched_date TEXT,                      -- 上次成功寫入行情的交易日期（YYYY-MM-DD）
  last_error TEXT,                             -- 最近一次抓取或回補失敗的錯誤摘要（不含任何敏感金鑰）
  updated_at TEXT NOT NULL                     -- ISO 8601 更新時間
);

-- 2. 每日收盤價／基金淨值快取
CREATE TABLE IF NOT EXISTS market_daily_prices (
  symbol TEXT NOT NULL,
  price_date TEXT NOT NULL,
  close_price REAL NOT NULL,
  currency TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, price_date),
  FOREIGN KEY (symbol) REFERENCES market_tracked_assets(symbol) ON DELETE CASCADE
);

-- 3. 每日匯率快取（對新台幣 TWD）
CREATE TABLE IF NOT EXISTS market_daily_fx (
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL DEFAULT 'TWD',
  rate_date TEXT NOT NULL,
  rate REAL NOT NULL,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (base_currency, quote_currency, rate_date)
);

-- 建立價格、匯率與 LRU / FIFO 排程專用索引
CREATE INDEX IF NOT EXISTS idx_market_daily_prices_date
  ON market_daily_prices (price_date DESC);

CREATE INDEX IF NOT EXISTS idx_market_daily_prices_symbol_date
  ON market_daily_prices (symbol, price_date DESC);

CREATE INDEX IF NOT EXISTS idx_market_daily_fx_date
  ON market_daily_fx (rate_date DESC);

CREATE INDEX IF NOT EXISTS idx_market_tracked_lru
  ON market_tracked_assets (is_active, is_pinned, last_accessed_at ASC);

CREATE INDEX IF NOT EXISTS idx_market_tracked_backfill_fifo
  ON market_tracked_assets (is_active, backfill_status, backfill_attempts ASC, created_at ASC);
