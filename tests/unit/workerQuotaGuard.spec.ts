
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../../worker/index';
import { createMockKvNamespace } from './investment/helpers/mockCloudflare';
import {
  mergeDiscoveredSymbolsIntoKv,
  refreshTwSymbolsInKv,
  SYMBOL_DIRECTORY_KV_KEY,
  type KVNamespaceLike,
  type SymbolDirectoryEntry,
} from '../../worker/market/kvDirectory';

interface TestQuotaWorkerEnv {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  GEMINI_API_KEY?: string;
  GEMINI_API_BASE_URL?: string;
  CF_AIG_TOKEN?: string;
  MARKET_KV?: KVNamespaceLike;
  DAILY_PARSE_INVOICE_LIMIT?: string;
}

const EXPECTED_QUOTA_TTL_SECONDS = 172800;

const MINIMAL_VALID_JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAs=';

/**
 * 取得今日 UTC 日期對應之發票辨識每日計數 KV 鍵名
 */
function getTodayParseInvoiceQuotaKey(): string {
  const utcDate = new Date().toISOString().slice(0, 10);
  return `quota:parse_invoice:${utcDate}`;
}

/**
 * 建立測試用 `POST http://localhost:8788/api/parse-invoice` 合法 JSON 請求
 * （使用 `localhost` 使 Cloudflare Access JWT 依本機規則自動豁免）
 */
function createValidParseInvoiceRequest(): Request {
  return new Request('http://localhost:8788/api/parse-invoice', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      imageBase64: MINIMAL_VALID_JPEG_BASE64,
      mimeType: 'image/jpeg',
      categories: ['餐飲'],
    }),
  });
}

/**
 * 建立模擬 Gemini Interactions REST API 成功回應之 Response
 */
function createMockGeminiSuccessResponse(): Response {
  const structuredInvoice = {
    merchant: '測試便利商店',
    invoiceNumber: 'AB12345678',
    date: '2026-12-07',
    randomCode: '1234',
    totalAmount: 100,
    items: [
      {
        name: '拿鐵咖啡',
        quantity: 1,
        unitPrice: 100,
        subtotal: 100,
        category: '餐飲',
      },
    ],
    discounts: [],
  };

  return new Response(
    JSON.stringify({
      status: 'completed',
      steps: [
        {
          type: 'model_output',
          content: [
            {
              type: 'text',
              text: JSON.stringify(structuredInvoice),
            },
          ],
        },
      ],
      usage: {
        total_input_tokens: 120,
        total_output_tokens: 60,
        total_thought_tokens: 0,
      },
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    }
  );
}

function createStubAssets(): TestQuotaWorkerEnv['ASSETS'] {
  return {
    fetch: async () => new Response('not-found', { status: 404 }),
  };
}

async function invokeWorker(request: Request, env: TestQuotaWorkerEnv): Promise<Response> {
  return worker.fetch(request, env as Parameters<typeof worker.fetch>[1]);
}

describe('POST /api/parse-invoice 每日呼叫上限保護 (workerQuotaGuard.spec.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('設定 DAILY_PARSE_INVOICE_LIMIT=2 且綁定 MARKET_KV 時，前 2 次成功、第 3 次回傳 429 且不再呼叫外部 Gemini API，並以 48 小時 TTL 寫入 KV', async () => {
    const mockKv = createMockKvNamespace();
    const kvPutSpy = vi.spyOn(mockKv, 'put');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => createMockGeminiSuccessResponse());

    const env: TestQuotaWorkerEnv = {
      ASSETS: createStubAssets(),
      GEMINI_API_KEY: 'test-gemini-key',
      MARKET_KV: mockKv,
      DAILY_PARSE_INVOICE_LIMIT: '2',
    };

    const expectedQuotaKey = getTodayParseInvoiceQuotaKey();

    // 第 1、2 次請求在每日上限（2 次）內，應正常呼叫外部 Gemini API 並回傳 HTTP 200
    const res1 = await invokeWorker(createValidParseInvoiceRequest(), env);
    expect(res1.status).toBe(200);

    const res2 = await invokeWorker(createValidParseInvoiceRequest(), env);
    expect(res2.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const res3 = await invokeWorker(createValidParseInvoiceRequest(), env);
    expect(res3.status).toBe(429);
    expect(res3.headers.get('Cache-Control')).toBe('no-store');

    const body3 = (await res3.json()) as { error?: string };
    expect(typeof body3.error).toBe('string');
    expect(body3.error).toMatch(/每日|上限/);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    expect(mockKv.store.get(expectedQuotaKey)).toBe('2');
    expect(kvPutSpy).toHaveBeenCalledWith(expectedQuotaKey, '1', {
      expirationTtl: EXPECTED_QUOTA_TTL_SECONDS,
    });
    expect(kvPutSpy).toHaveBeenCalledWith(expectedQuotaKey, '2', {
      expirationTtl: EXPECTED_QUOTA_TTL_SECONDS,
    });
  });

  it('未設定 DAILY_PARSE_INVOICE_LIMIT（預設上限 50）且 KV 今日計數已為 50 時，應直接回傳 HTTP 429 且零呼叫外部 Gemini API', async () => {
    const expectedQuotaKey = getTodayParseInvoiceQuotaKey();
    const mockKv = createMockKvNamespace({
      [expectedQuotaKey]: '50',
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => createMockGeminiSuccessResponse());

    const env: TestQuotaWorkerEnv = {
      ASSETS: createStubAssets(),
      GEMINI_API_KEY: 'test-gemini-key',
      MARKET_KV: mockKv,
    };

    const res = await invokeWorker(createValidParseInvoiceRequest(), env);
    expect(res.status).toBe(429);
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    const body = (await res.json()) as { error?: string };
    expect(typeof body.error).toBe('string');
    expect(body.error).toMatch(/每日|上限/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('未綁定 MARKET_KV 時應維持向下相容，合法請求正常呼叫外部 Gemini API 並回傳 HTTP 200', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => createMockGeminiSuccessResponse());

    const env: TestQuotaWorkerEnv = {
      ASSETS: createStubAssets(),
      GEMINI_API_KEY: 'test-gemini-key',
      MARKET_KV: undefined,
    };

    const res = await invokeWorker(createValidParseInvoiceRequest(), env);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const body = (await res.json()) as {
      result?: { merchant?: string; totalAmount?: number };
    };
    expect(body.result?.merchant).toBe('測試便利商店');
    expect(body.result?.totalAmount).toBe(100);
  });

  it('接受 model=gemini-helium 與 thinkingLevel=minimal，正確轉發至 Gemini Interactions API 並回傳對應 meta', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => createMockGeminiSuccessResponse());

    const env: TestQuotaWorkerEnv = {
      ASSETS: createStubAssets(),
      GEMINI_API_KEY: 'test-gemini-key',
      MARKET_KV: undefined,
    };

    const request = new Request('http://localhost:8788/api/parse-invoice', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        imageBase64: MINIMAL_VALID_JPEG_BASE64,
        mimeType: 'image/jpeg',
        categories: ['餐飲'],
        model: 'gemini-helium',
        thinkingLevel: 'minimal',
      }),
    });

    const res = await invokeWorker(request, env);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [, fetchInit] = fetchSpy.mock.calls[0];
    const forwardedPayload = JSON.parse(String(fetchInit?.body)) as {
      model?: string;
      generation_config?: { thinking_level?: string };
    };
    expect(forwardedPayload.model).toBe('gemini-helium');
    expect(forwardedPayload.generation_config?.thinking_level).toBe('minimal');

    const body = (await res.json()) as {
      meta?: { model?: string; thinkingLevel?: string };
    };
    expect(body.meta?.model).toBe('gemini-helium');
    expect(body.meta?.thinkingLevel).toBe('minimal');
  });

  it('設定 GEMINI_API_BASE_URL 與 CF_AIG_TOKEN 時，應轉發至 AI Gateway 端點並附帶 cf-aig-authorization 標頭', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => createMockGeminiSuccessResponse());

    const env: TestQuotaWorkerEnv = {
      ASSETS: createStubAssets(),
      GEMINI_API_KEY: 'test-gemini-key',
      GEMINI_API_BASE_URL:
        'https://gateway.ai.cloudflare.com/v1/acc123/gw-sanddollar/google-ai-studio',
      CF_AIG_TOKEN: 'aig-secret',
    };

    const res = await invokeWorker(createValidParseInvoiceRequest(), env);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [targetUrl, fetchInit] = fetchSpy.mock.calls[0];
    expect(targetUrl).toBe(
      'https://gateway.ai.cloudflare.com/v1/acc123/gw-sanddollar/google-ai-studio/v1beta/interactions'
    );
    const headers = fetchInit?.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('test-gemini-key');
    expect(headers['cf-aig-authorization']).toBe('Bearer aig-secret');
  });

  it('GET /api/auth?check=1&trace=1 應解析 cloudflare.com/cdn-cgi/trace 的 colo 與 loc 並回傳 aiGatewayEnabled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('fl=29f123\nh=www.cloudflare.com\ncolo=NRT\nloc=JP\n', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    );

    const env: TestQuotaWorkerEnv = {
      ASSETS: createStubAssets(),
      GEMINI_API_BASE_URL:
        'https://gateway.ai.cloudflare.com/v1/acc123/gw-sanddollar/google-ai-studio',
    };

    const request = new Request('http://localhost:8788/api/auth?check=1&trace=1', {
      method: 'GET',
    });

    const res = await invokeWorker(request, env);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://www.cloudflare.com/cdn-cgi/trace');

    const body = (await res.json()) as {
      authenticated?: boolean;
      aiGatewayEnabled?: boolean;
      colo?: string;
      loc?: string;
    };
    expect(body).toEqual({
      authenticated: true,
      aiGatewayEnabled: true,
      colo: 'NRT',
      loc: 'JP',
    });
  });
});

interface StoredKvSymbolDirectoryPayload {
  updatedAt: string;
  items: SymbolDirectoryEntry[];
  dailyMergeDate?: string;
  dailyMergeWrites?: number;
}

function readStoredDirectoryPayload(
  kv: ReturnType<typeof createMockKvNamespace>
): StoredKvSymbolDirectoryPayload {
  const raw = kv.store.get(SYMBOL_DIRECTORY_KV_KEY);
  expect(raw, 'KV 應已寫入 symbol_directory:v1 酬載').toBeDefined();
  return JSON.parse(raw as string) as StoredKvSymbolDirectoryPayload;
}

describe('MARKET_KV 非必要合併寫入每日軟上限保護 (worker/market/kvDirectory.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('同 UTC 日期連續呼叫 mergeDiscoveredSymbolsIntoKv 寫入新標的時，應累計 dailyMergeDate 與 dailyMergeWrites', async () => {
    const mockKv = createMockKvNamespace();

    const firstWritten = await mergeDiscoveredSymbolsIntoKv(
      mockKv,
      [{ symbol: 'SNOW', name: 'Snowflake Inc.', assetType: 'us_stock' }],
      '2026-12-07T08:00:00Z'
    );
    expect(firstWritten).toBe(true);

    const secondWritten = await mergeDiscoveredSymbolsIntoKv(
      mockKv,
      [{ symbol: 'CRWD', name: 'CrowdStrike Holdings, Inc.', assetType: 'us_stock' }],
      '2026-12-07T09:00:00Z'
    );
    expect(secondWritten).toBe(true);

    const stored = readStoredDirectoryPayload(mockKv);
    expect(stored.dailyMergeDate).toBe('2026-12-07');
    expect(stored.dailyMergeWrites).toBe(2);
    expect(stored.items.some((it) => it.symbol === 'SNOW')).toBe(true);
    expect(stored.items.some((it) => it.symbol === 'CRWD')).toBe(true);
  });

  it('同日 dailyMergeWrites 已達預設每日軟上限 200 次時，mergeDiscoveredSymbolsIntoKv 應回傳 false 且完全不呼叫 kv.put', async () => {
    const mockKv = createMockKvNamespace({
      [SYMBOL_DIRECTORY_KV_KEY]: {
        updatedAt: '2026-12-07T09:00:00Z',
        items: [{ symbol: 'AAPL', name: 'Apple Inc.', assetType: 'us_stock' }],
        dailyMergeDate: '2026-12-07',
        dailyMergeWrites: 200,
      },
    });
    const kvPutSpy = vi.spyOn(mockKv, 'put');

    const written = await mergeDiscoveredSymbolsIntoKv(
      mockKv,
      [{ symbol: 'DDOG', name: 'Datadog, Inc.', assetType: 'us_stock' }],
      '2026-12-07T10:00:00Z'
    );

    expect(written).toBe(false);
    expect(kvPutSpy).not.toHaveBeenCalled();
    expect(mockKv.putCount).toBe(0);
  });

  it('跨 UTC 日期後應自動重置計數，允許 mergeDiscoveredSymbolsIntoKv 恢復寫入並記錄新日期與計數 1', async () => {
    const mockKv = createMockKvNamespace({
      [SYMBOL_DIRECTORY_KV_KEY]: {
        updatedAt: '2026-12-07T23:55:00Z',
        items: [{ symbol: 'AAPL', name: 'Apple Inc.', assetType: 'us_stock' }],
        dailyMergeDate: '2026-12-07',
        dailyMergeWrites: 200,
      },
    });
    const kvPutSpy = vi.spyOn(mockKv, 'put');

    const written = await mergeDiscoveredSymbolsIntoKv(
      mockKv,
      [{ symbol: 'NET', name: 'Cloudflare, Inc.', assetType: 'us_stock' }],
      '2026-12-08T00:05:00Z'
    );

    expect(written).toBe(true);
    expect(kvPutSpy).toHaveBeenCalledTimes(1);

    const stored = readStoredDirectoryPayload(mockKv);
    expect(stored.dailyMergeDate).toBe('2026-12-08');
    expect(stored.dailyMergeWrites).toBe(1);
    expect(stored.items.some((it) => it.symbol === 'NET')).toBe(true);
  });

  it('同日 dailyMergeWrites 已滿 200 時，每日台股排程 refreshTwSymbolsInKv 仍應正常寫入最新台股清單並保留當日計數不歸零', async () => {
    const mockKv = createMockKvNamespace({
      [SYMBOL_DIRECTORY_KV_KEY]: {
        updatedAt: '2026-12-07T06:00:00Z',
        items: [{ symbol: 'SNOW', name: 'Snowflake Inc.', assetType: 'us_stock' }],
        dailyMergeDate: '2026-12-07',
        dailyMergeWrites: 200,
      },
    });
    const kvPutSpy = vi.spyOn(mockKv, 'put');

    const refreshed = await refreshTwSymbolsInKv(
      mockKv,
      [{ symbol: '2330', name: '台積電', assetType: 'tw_stock', market: 'TWSE' }],
      '2026-12-07T07:00:00Z'
    );

    expect(refreshed).toBe(true);
    expect(kvPutSpy).toHaveBeenCalledTimes(1);

    const stored = readStoredDirectoryPayload(mockKv);
    expect(stored.items.some((it) => it.symbol === '2330' && it.name === '台積電')).toBe(true);
    expect(stored.items.some((it) => it.symbol === 'SNOW')).toBe(true);
    expect(stored.dailyMergeDate).toBe('2026-12-07');
    expect(stored.dailyMergeWrites).toBe(200);
  });
});
