/**
 * @file worker/market/constituents0050.ts
 * @description 0050（元大台灣50）與臺灣 50 指數成分股固定追蹤清單與定期同步模組。
 *
 * 設計原則：
 * 1. 內建最新 0050 本身 + 50 檔成分股（共 51 檔）作為權威初始種子。
 * 2. 提供 `fetch0050ConstituentsFromPublicSource` 於 Cron 定期向公開來源同步成分股；
 *    嚴格驗證回傳數量（45～55 檔且全為合法台股代碼），抓取失敗時安全略過，絕不覆寫現有清單。
 */

import { isValidMarketSymbol } from './d1Store';

/** 單一 0050 固定追蹤條目 */
export interface Constituent0050Item {
  symbol: string;
  assetName: string;
  assetType: 'tw_etf' | 'tw_stock';
}

/** 0050 本身 + 50 檔台灣 50 指數成分股權威初始清單（共 51 檔） */
export const DEFAULT_0050_CONSTITUENTS: readonly Constituent0050Item[] = [
  { symbol: '0050', assetName: '元大台灣50', assetType: 'tw_etf' },
  { symbol: '2330', assetName: '台積電', assetType: 'tw_stock' },
  { symbol: '2454', assetName: '聯發科', assetType: 'tw_stock' },
  { symbol: '2317', assetName: '鴻海', assetType: 'tw_stock' },
  { symbol: '2308', assetName: '台達電', assetType: 'tw_stock' },
  { symbol: '3711', assetName: '日月光投控', assetType: 'tw_stock' },
  { symbol: '1303', assetName: '南亞', assetType: 'tw_stock' },
  { symbol: '2383', assetName: '台光電', assetType: 'tw_stock' },
  { symbol: '2891', assetName: '中信金', assetType: 'tw_stock' },
  { symbol: '2881', assetName: '富邦金', assetType: 'tw_stock' },
  { symbol: '2303', assetName: '聯電', assetType: 'tw_stock' },
  { symbol: '3037', assetName: '欣興', assetType: 'tw_stock' },
  { symbol: '3017', assetName: '奇鋐', assetType: 'tw_stock' },
  { symbol: '2882', assetName: '國泰金', assetType: 'tw_stock' },
  { symbol: '2345', assetName: '智邦', assetType: 'tw_stock' },
  { symbol: '2887', assetName: '台新新光金', assetType: 'tw_stock' },
  { symbol: '2885', assetName: '元大金', assetType: 'tw_stock' },
  { symbol: '2382', assetName: '廣達', assetType: 'tw_stock' },
  { symbol: '2327', assetName: '國巨*', assetType: 'tw_stock' },
  { symbol: '2884', assetName: '玉山金', assetType: 'tw_stock' },
  { symbol: '2412', assetName: '中華電', assetType: 'tw_stock' },
  { symbol: '2886', assetName: '兆豐金', assetType: 'tw_stock' },
  { symbol: '2357', assetName: '華碩', assetType: 'tw_stock' },
  { symbol: '2890', assetName: '永豐金', assetType: 'tw_stock' },
  { symbol: '3443', assetName: '創意', assetType: 'tw_stock' },
  { symbol: '3231', assetName: '緯創', assetType: 'tw_stock' },
  { symbol: '6669', assetName: '緯穎', assetType: 'tw_stock' },
  { symbol: '2360', assetName: '致茂', assetType: 'tw_stock' },
  { symbol: '2408', assetName: '南亞科', assetType: 'tw_stock' },
  { symbol: '2883', assetName: '凱基金', assetType: 'tw_stock' },
  { symbol: '3653', assetName: '健策', assetType: 'tw_stock' },
  { symbol: '2301', assetName: '光寶科', assetType: 'tw_stock' },
  { symbol: '3008', assetName: '大立光', assetType: 'tw_stock' },
  { symbol: '2892', assetName: '第一金', assetType: 'tw_stock' },
  { symbol: '2059', assetName: '川湖', assetType: 'tw_stock' },
  { symbol: '6446', assetName: '藥華藥', assetType: 'tw_stock' },
  { symbol: '2880', assetName: '華南金', assetType: 'tw_stock' },
  { symbol: '1216', assetName: '統一', assetType: 'tw_stock' },
  { symbol: '2344', assetName: '華邦電', assetType: 'tw_stock' },
  { symbol: '2368', assetName: '金像電', assetType: 'tw_stock' },
  { symbol: '4958', assetName: '臻鼎-KY', assetType: 'tw_stock' },
  { symbol: '3665', assetName: '貿聯-KY', assetType: 'tw_stock' },
  { symbol: '2395', assetName: '研華', assetType: 'tw_stock' },
  { symbol: '2603', assetName: '長榮', assetType: 'tw_stock' },
  { symbol: '5880', assetName: '合庫金', assetType: 'tw_stock' },
  { symbol: '2449', assetName: '京元電子', assetType: 'tw_stock' },
  { symbol: '7769', assetName: '鴻勁', assetType: 'tw_stock' },
  { symbol: '8046', assetName: '南電', assetType: 'tw_stock' },
  { symbol: '4904', assetName: '遠傳', assetType: 'tw_stock' },
  { symbol: '3045', assetName: '台灣大', assetType: 'tw_stock' },
  { symbol: '6505', assetName: '台塑化', assetType: 'tw_stock' },
];

/** 元大投信 0050 持股權重公開 API 端點 */
const YUANTA_0050_HOLDINGS_URL =
  'https://www.yuantaetfs.com/api/StkWeights?date=&fundid=1066';

/** 合法台股股票成分代碼格式（排除期貨契約或現金代碼） */
const TW_STOCK_COMPONENT_REGEX = /^\d{4,6}[A-Z]?$/;

/**
 * 嘗試從公開來源抓取最新 0050 成分股清單；
 * 若上游無法連線、格式異常或成分數量不合理（需 45～55 檔），安全回傳 `ok: false` 保留現有清單不覆寫。
 */
export async function fetch0050ConstituentsFromPublicSource(options?: {
  fetcher?: typeof fetch;
}): Promise<
  | { ok: true; items: Constituent0050Item[] }
  | { ok: false; error: string }
> {
  const fetcher = options?.fetcher ?? fetch;
  try {
    const response = await fetcher(YUANTA_0050_HOLDINGS_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    if (!response.ok) {
      return { ok: false, error: `0050 成分股公開來源回應 HTTP ${response.status}` };
    }

    const payload = (await response.json()) as unknown;
    const rawList: unknown[] = Array.isArray(payload)
      ? payload
      : payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
        ? ((payload as { data: unknown[] }).data)
        : [];

    if (rawList.length === 0) {
      return { ok: false, error: '0050 成分股公開來源回傳空清單' };
    }

    const seen = new Set<string>(['0050']);
    const items: Constituent0050Item[] = [
      { symbol: '0050', assetName: '元大台灣50', assetType: 'tw_etf' },
    ];
    let constituentCount = 0;

    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const rawCode =
        typeof obj.code === 'string'
          ? obj.code
          : typeof obj.Code === 'string'
            ? obj.Code
            : typeof obj.symbol === 'string'
              ? obj.symbol
              : '';
      const rawName =
        typeof obj.name === 'string'
          ? obj.name
          : typeof obj.Name === 'string'
            ? obj.Name
            : typeof obj.ym === 'string'
              ? ''
              : '';

      const code = rawCode.trim().toUpperCase();
      const name = rawName.trim();
      if (!code || !TW_STOCK_COMPONENT_REGEX.test(code) || !isValidMarketSymbol(code)) {
        continue;
      }
      if (seen.has(code)) continue;
      seen.add(code);
      constituentCount += 1;
      items.push({
        symbol: code,
        assetName: name,
        assetType: 'tw_stock',
      });
    }

    if (constituentCount < 45 || constituentCount > 55) {
      return {
        ok: false,
        error: `0050 成分股筆數異常（取得 ${constituentCount} 檔），已保留現有清單`,
      };
    }

    return { ok: true, items };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err || '連線失敗');
    return { ok: false, error: `無法取得 0050 成分股清單：${msg.slice(0, 140)}` };
  }
}
