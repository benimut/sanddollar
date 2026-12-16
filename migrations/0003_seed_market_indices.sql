-- =============================================================================
-- Sand Dollar — 全球主要大盤指數與 0050 固定追蹤清單（is_pinned = 1，永不遭 LRU 淘汰）
-- 涵蓋：0050 本身、台灣加權指數（TWII）、美股四大指數（DJI / GSPC / IXIC / SOX）、
--       日經 225 指數（N225）與韓國 KOSPI 綜合指數（KS11）
-- 注意：省略 Yahoo Finance 的 ^ 前綴，後端查詢時自動補回 ^（維持嚴格代碼白名單）
-- =============================================================================

INSERT INTO market_tracked_assets (
  symbol, asset_name, asset_type, currency, provider_hint, last_source,
  is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at,
  backfill_status, backfill_attempts, backfill_last_attempt_at, history_backfilled_from,
  last_fetched_date, last_error, updated_at
) VALUES
  ('0050', '元大台灣50', 'tw_etf', 'TWD', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('TWII', '台灣加權指數', 'index', 'TWD', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('DJI', '道瓊工業指數', 'index', 'USD', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('GSPC', 'S&P 500 指數', 'index', 'USD', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('IXIC', '那斯達克綜合指數', 'index', 'USD', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('SOX', '費城半導體指數', 'index', 'USD', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('N225', '日經 225 指數', 'index', 'JPY', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('KS11', '韓國 KOSPI 指數', 'index', 'KRW', 'auto', '', 1, 1, 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'pending', 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
ON CONFLICT(symbol) DO UPDATE SET
  is_pinned = 1,
  is_active = 1,
  evicted_by_lru = 0,
  updated_at = excluded.updated_at;
