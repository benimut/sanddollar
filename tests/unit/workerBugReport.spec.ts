// @vitest-environment node
/**
 * @file tests/unit/workerBugReport.spec.ts
 * @description POST /api/report-bug 問題回報後端（multipart/form-data、R2 附圖上傳與失敗清理、GitHub Issue 建立）單元測試
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../../worker/index';

type WorkerEnv = Parameters<typeof worker.fetch>[1];

interface StoredR2Object {
  bytes: Uint8Array;
  httpMetadata?: {
    contentType?: string;
    cacheControl?: string;
  };
}

/**
 * 建立記憶體型模擬 R2Bucket，記錄 put/delete 歷程並支援模擬指定次序寫入失敗
 */
function createMemoryR2Bucket(options?: { failOnPutCall?: number }) {
  const objects = new Map<string, StoredR2Object>();
  const putKeys: string[] = [];
  const deletedKeys: string[] = [];
  let putAttemptCount = 0;

  const bucket = {
    objects,
    putKeys,
    deletedKeys,
    put: async (
      key: string,
      value: ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob | null,
      putOptions?: { httpMetadata?: { contentType?: string; cacheControl?: string } }
    ) => {
      putAttemptCount += 1;
      if (options?.failOnPutCall === putAttemptCount) {
        throw new Error(`Simulated R2 put failure at attempt #${putAttemptCount}`);
      }

      let bytes: Uint8Array;
      if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      } else if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value);
      } else {
        bytes = new Uint8Array();
      }

      objects.set(key, {
        bytes,
        httpMetadata: putOptions?.httpMetadata,
      });
      putKeys.push(key);
      return { key };
    },
    delete: async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        objects.delete(k);
        deletedKeys.push(k);
      }
    },
  };

  return bucket;
}

/** 建立測試用 Worker Env */
function createEnv(overrides: Partial<WorkerEnv> = {}) {
  const bucket = createMemoryR2Bucket();
  const defaultAssets = {
    fetch: async () => new Response('ok', { status: 200 }),
  } as unknown as Fetcher;

  const env: WorkerEnv = {
    ASSETS: defaultAssets,
    BUG_REPORT_IMAGES: bucket as unknown as WorkerEnv['BUG_REPORT_IMAGES'],
    R2_PUBLIC_BASE_URL: 'https://pub-test.r2.dev',
    GITHUB_TOKEN: 'github_pat_dummy_token_for_unit_test',
    GITHUB_OWNER: 'benimut',
    GITHUB_REPO: 'sanddollar',
    ...overrides,
  };

  return { env, bucket };
}

/** 產生含合法 JPEG Magic Bytes 的測試位元組 */
function makeJpegBytes(totalLength = 24): Uint8Array {
  const buf = new Uint8Array(Math.max(16, totalLength));
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  return buf;
}

/** 產生含合法 PNG Magic Bytes 的測試位元組 */
function makePngBytes(totalLength = 24): Uint8Array {
  const buf = new Uint8Array(Math.max(16, totalLength));
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  sig.forEach((b, idx) => {
    buf[idx] = b;
  });
  return buf;
}

/** 產生含合法 WebP Magic Bytes 的測試位元組 */
function makeWebpBytes(totalLength = 24): Uint8Array {
  const buf = new Uint8Array(Math.max(16, totalLength));
  // RIFF....WEBP
  buf[0] = 0x52;
  buf[1] = 0x49;
  buf[2] = 0x46;
  buf[3] = 0x46;
  buf[8] = 0x57;
  buf[9] = 0x45;
  buf[10] = 0x42;
  buf[11] = 0x50;
  return buf;
}

/** 建構標準 multipart/form-data 請求 */
function buildBugReportRequest(options?: {
  category?: string;
  title?: string;
  description?: string;
  diagnostics?: Record<string, unknown> | string | null;
  images?: Array<{ bytes: Uint8Array; type?: string; filename?: string }>;
}): Request {
  const formData = new FormData();
  formData.append('category', options?.category ?? 'bug');
  formData.append('title', options?.title ?? '記帳頁面閃退');
  formData.append('description', options?.description ?? '1. 開啟新增支出\n2. 儲存後無反應');

  if (options?.diagnostics !== undefined && options.diagnostics !== null) {
    formData.append(
      'diagnostics',
      typeof options.diagnostics === 'string'
        ? options.diagnostics
        : JSON.stringify(options.diagnostics)
    );
  }

  for (const [idx, img] of (options?.images ?? []).entries()) {
    const file = new File([img.bytes], img.filename ?? `shot-${idx + 1}.bin`, {
      type: img.type ?? '',
    });
    formData.append('images', file);
  }

  return new Request('http://localhost/api/report-bug', {
    method: 'POST',
    body: formData,
  });
}

describe('POST /api/report-bug 後端附圖與 R2 整合行為', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('應拒絕 application/json 請求並回傳 415，且不存取 R2 或呼叫 GitHub', async () => {
    const { env, bucket } = createEnv();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const req = new Request('http://localhost/api/report-bug', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'bug',
        title: '舊格式請求',
        description: '應被拒絕',
      }),
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(415);
    expect(bucket.putKeys).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('純文字 FormData（0 張附圖）應不碰 R2 即可建立 Issue，即使 R2_PUBLIC_BASE_URL 為空字串', async () => {
    const { env, bucket } = createEnv({ R2_PUBLIC_BASE_URL: '' });
    const capturedBodies: Array<Record<string, unknown>> = [];

    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ number: 42 }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const req = buildBugReportRequest({
      category: 'ui',
      title: '深色環境按鈕邊框過淡',
      description: '設定頁底部按鈕不明顯',
      diagnostics: {
        appVersion: '1.0.0',
        browserSummary: 'Android (Mobile) · Chrome 157',
      },
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(201);
    const json = (await res.json()) as { issueNumber?: number };
    expect(json.issueNumber).toBe(42);
    expect(bucket.putKeys).toHaveLength(0);
    expect(bucket.deletedKeys).toHaveLength(0);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const issueBody = String(capturedBodies[0].body);
    expect(issueBody).not.toContain('## 附圖截圖');
    expect(issueBody).toContain('設定頁底部按鈕不明顯');
    expect(issueBody).toContain('Android (Mobile) · Chrome 157');
  });

  it('含 1~3 張合法 JPEG/PNG/WebP 圖片時應上傳至 R2、去除基底網址尾端斜線並嵌入 Issue Markdown', async () => {
    const { env, bucket } = createEnv({
      R2_PUBLIC_BASE_URL: 'https://pub-test.r2.dev///',
    });
    const capturedPayloads: Array<{ title?: string; body?: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { title?: string; body?: string });
        return new Response(JSON.stringify({ number: 105 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    const jpg = makeJpegBytes(32);
    const png = makePngBytes(40);
    const webp = makeWebpBytes(48);

    const req = buildBugReportRequest({
      category: 'ai-invoice',
      title: '掃描辨識金額偏移',
      description: '如附圖所示，總金額辨識少了尾數',
      images: [
        { bytes: jpg, type: 'image/jpeg', filename: 'a.jpg' },
        { bytes: png, type: 'image/png', filename: 'b.png' },
        { bytes: webp, type: 'image/webp', filename: 'c.webp' },
      ],
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(201);
    const json = (await res.json()) as { issueNumber?: number };
    expect(json.issueNumber).toBe(105);

    // 驗證 3 張皆寫入 R2 且格式、中繼資料與位元組一致
    expect(bucket.putKeys).toHaveLength(3);
    expect(bucket.objects.size).toBe(3);

    const expectedExts = ['jpg', 'png', 'webp'];
    const expectedMimes = ['image/jpeg', 'image/png', 'image/webp'];
    const expectedBytes = [jpg, png, webp];

    bucket.putKeys.forEach((key, idx) => {
      expect(key).toMatch(
        new RegExp(`^bug-reports/\\d{4}-\\d{2}/[0-9a-f-]{36}\\.${expectedExts[idx]}$`)
      );
      const stored = bucket.objects.get(key);
      expect(stored).toBeDefined();
      expect(stored?.httpMetadata?.contentType).toBe(expectedMimes[idx]);
      expect(stored?.httpMetadata?.cacheControl).toContain('immutable');
      expect(Array.from(stored!.bytes)).toEqual(Array.from(expectedBytes[idx]));
    });

    // 驗證 GitHub Issue Markdown 含附圖截圖區塊且無雙斜線
    const issueBody = String(capturedPayloads[0].body);
    expect(issueBody).toContain('## 附圖截圖');
    bucket.putKeys.forEach((key, idx) => {
      const expectedMarkdown = `![截圖 ${idx + 1}](https://pub-test.r2.dev/${key})`;
      expect(issueBody).toContain(expectedMarkdown);
    });
    expect(issueBody).not.toContain('r2.dev//');
  });

  it('應阻擋超過張數上限、超過 2MB、空檔案、偽造 SVG/HTML 與檔頭不符的圖片，且不可寫入 R2', async () => {
    const { env, bucket } = createEnv();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    // 1. 超過 3 張 -> 400
    const tooManyReq = buildBugReportRequest({
      images: [
        { bytes: makePngBytes(), type: 'image/png', filename: '1.png' },
        { bytes: makePngBytes(), type: 'image/png', filename: '2.png' },
        { bytes: makePngBytes(), type: 'image/png', filename: '3.png' },
        { bytes: makePngBytes(), type: 'image/png', filename: '4.png' },
      ],
    });
    expect((await worker.fetch(tooManyReq, env)).status).toBe(400);

    // 2. 單張 > 2 MB -> 413
    const oversizedReq = buildBugReportRequest({
      images: [
        { bytes: makePngBytes(2 * 1024 * 1024 + 1), type: 'image/png', filename: 'huge.png' },
      ],
    });
    expect((await worker.fetch(oversizedReq, env)).status).toBe(413);

    // 3. 空檔案 -> 400
    const emptyImgReq = buildBugReportRequest({
      images: [{ bytes: new Uint8Array(0), type: 'image/png', filename: 'empty.png' }],
    });
    expect((await worker.fetch(emptyImgReq, env)).status).toBe(400);

    // 4. 偽裝 SVG/HTML -> 400
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const fakeSvgReq = buildBugReportRequest({
      images: [{ bytes: svgBytes, type: 'image/png', filename: 'xss.png' }],
    });
    expect((await worker.fetch(fakeSvgReq, env)).status).toBe(400);

    // 5. 宣告為 image/jpeg 但實際為 PNG 檔頭 -> 400
    const mismatchReq = buildBugReportRequest({
      images: [{ bytes: makePngBytes(), type: 'image/jpeg', filename: 'fake.jpg' }],
    });
    expect((await worker.fetch(mismatchReq, env)).status).toBe(400);

    expect(bucket.putKeys).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('有附圖但 R2_PUBLIC_BASE_URL 缺失或不合法或缺少 BUG_REPORT_IMAGES 時應回傳 503', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const invalidBaseUrls = ['', '   ', 'http://pub-test.r2.dev', 'https://pub-test.r2.dev?x=1', 'https://user:pass@pub-test.r2.dev', 'not-a-url'];
    for (const badUrl of invalidBaseUrls) {
      const { env, bucket } = createEnv({ R2_PUBLIC_BASE_URL: badUrl });
      const req = buildBugReportRequest({
        images: [{ bytes: makePngBytes(), type: 'image/png', filename: 'shot.png' }],
      });
      const res = await worker.fetch(req, env);
      expect(res.status).toBe(503);
      expect(bucket.putKeys).toHaveLength(0);
    }

    const { env: missingBucketEnv } = createEnv({
      BUG_REPORT_IMAGES: undefined as unknown as WorkerEnv['BUG_REPORT_IMAGES'],
    });
    const req = buildBugReportRequest({
      images: [{ bytes: makePngBytes(), type: 'image/png', filename: 'shot.png' }],
    });
    expect((await worker.fetch(req, missingBucketEnv)).status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('上傳第 2 張圖片至 R2 失敗時應回滾刪除第 1 張並回傳 502，且不呼叫 GitHub', async () => {
    const failingBucket = createMemoryR2Bucket({ failOnPutCall: 2 });
    const { env } = createEnv({
      BUG_REPORT_IMAGES: failingBucket as unknown as WorkerEnv['BUG_REPORT_IMAGES'],
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const req = buildBugReportRequest({
      images: [
        { bytes: makePngBytes(), type: 'image/png', filename: '1.png' },
        { bytes: makeJpegBytes(), type: 'image/jpeg', filename: '2.jpg' },
      ],
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(502);
    expect(failingBucket.putKeys).toHaveLength(1);
    expect(failingBucket.deletedKeys).toEqual(failingBucket.putKeys);
    expect(failingBucket.objects.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('GitHub API 建立失敗（500、422 非 label、回傳缺編號、網路錯誤）時皆應清理已上傳 R2 圖片並回傳 502', async () => {
    const failureModes: Array<() => Promise<Response>> = [
      async () => new Response(JSON.stringify({ message: 'Internal Error' }), { status: 500 }),
      async () =>
        new Response(JSON.stringify({ message: 'Validation Failed', errors: [{ field: 'title', code: 'invalid' }] }), {
          status: 422,
        }),
      async () => new Response(JSON.stringify({ id: 'missing-number' }), { status: 201 }),
      async () => {
        throw new Error('Network unreachable');
      },
    ];

    for (const responder of failureModes) {
      const { env, bucket } = createEnv();
      vi.stubGlobal('fetch', vi.fn(responder));

      const req = buildBugReportRequest({
        images: [
          { bytes: makePngBytes(), type: 'image/png', filename: '1.png' },
          { bytes: makeWebpBytes(), type: 'image/webp', filename: '2.webp' },
        ],
      });

      const res = await worker.fetch(req, env);
      expect(res.status).toBe(502);
      expect(bucket.putKeys).toHaveLength(2);
      expect(bucket.deletedKeys).toHaveLength(2);
      expect(bucket.objects.size).toBe(0);
    }
  });

  it('GitHub API 因 labels 權限回傳 422 並於降級重試成功時，應回傳 201 且保留已上傳 R2 圖片', async () => {
    const { env, bucket } = createEnv();
    let callCount = 0;
    const sentPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        callCount += 1;
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (callCount === 1) {
          return new Response(
            JSON.stringify({ message: 'Validation Failed', errors: [{ field: 'labels', code: 'invalid' }] }),
            { status: 422 }
          );
        }
        return new Response(JSON.stringify({ number: 88 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    const req = buildBugReportRequest({
      images: [{ bytes: makePngBytes(), type: 'image/png', filename: 'shot.png' }],
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(201);
    const json = (await res.json()) as { issueNumber?: number };
    expect(json.issueNumber).toBe(88);
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]).toHaveProperty('labels');
    expect(sentPayloads[1]).not.toHaveProperty('labels');
    expect(bucket.objects.size).toBe(1);
    expect(bucket.deletedKeys).toHaveLength(0);
  });
});
