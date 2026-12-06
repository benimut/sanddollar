-- =============================================================================
-- Sand Dollar 投資紀錄模組 — 純公開每日市場行情快取資料庫遷移腳本
-- 注意：本資料庫僅儲存公開標的追蹤清單、每日收盤價／淨值與每日匯率，
--       嚴禁儲存任何個人帳戶、持股數量、成交價格或交易明細（維持 Local-First 隱私邊界）。
-- =============================================================================

-- 1. 公開追蹤清單（完全由實際持倉自動登記，不提供手動新增非持倉觀察代碼）
CREATE TABLE IF NOT EXISTS public.market_tracked_assets (
  symbol TEXT PRIMARY KEY,
  asset_name TEXT NOT NULL DEFAULT '',
  asset_type TEXT NOT NULL,                   -- 資產類型：'tw_stock' | 'tw_etf' | 'us_stock' | 'us_etf' | 'fund'
  currency TEXT NOT NULL DEFAULT 'TWD',       -- 計價幣別，如 'TWD'、'USD'
  provider_hint TEXT NOT NULL DEFAULT 'auto', -- 報價來源提示：'auto' | 'twse' | 'tpex' | 'yahoo' | 'tw_fund' | 'manual_only'
  last_source TEXT NOT NULL DEFAULT '',       -- 上次成功抓取之實際報價資訊來源名稱
  is_active BOOLEAN NOT NULL DEFAULT true,    -- 是否啟用自動每日排程與按需抓取
  last_fetched_date DATE,                     -- 上次成功寫入行情的交易日期
  last_error TEXT,                            -- 最近一次抓取失敗的錯誤摘要（不含任何敏感金鑰）
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 每日收盤價／基金淨值快取
CREATE TABLE IF NOT EXISTS public.market_daily_prices (
  symbol TEXT NOT NULL REFERENCES public.market_tracked_assets(symbol) ON DELETE CASCADE,
  price_date DATE NOT NULL,
  close_price NUMERIC(18, 6) NOT NULL,
  currency TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (symbol, price_date)
);

-- 3. 每日匯率快取（對新台幣 TWD）
CREATE TABLE IF NOT EXISTS public.market_daily_fx (
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL DEFAULT 'TWD',
  rate_date DATE NOT NULL,
  rate NUMERIC(18, 6) NOT NULL,
  source TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (base_currency, quote_currency, rate_date)
);

-- 建立日期降冪索引以加速歷史區間與最新價格查詢
CREATE INDEX IF NOT EXISTS idx_market_daily_prices_date
  ON public.market_daily_prices (price_date DESC);

CREATE INDEX IF NOT EXISTS idx_market_daily_fx_date
  ON public.market_daily_fx (rate_date DESC);

-- 啟用資料列層級安全性（RLS），不建立匿名存取 Policy，預設全面拒絕匿名連線；
-- 僅授權 Cloudflare Worker 後端透過專屬 Secret / Service Role 金鑰讀寫。
ALTER TABLE public.market_tracked_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_daily_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_daily_fx ENABLE ROW LEVEL SECURITY;
