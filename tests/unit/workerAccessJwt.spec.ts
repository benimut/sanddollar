/**
 * @file tests/unit/workerAccessJwt.spec.ts
 * @description Worker `/api/*` 程式層 Cloudflare Access JWT 縱深防禦與路由保護測試
 *
 * 測試範圍：
 * 1. `worker/auth/accessJwt.ts`：`verifyCloudflareAccessRequest` 與 `clearAccessJwksCache` 之完整 JWT 驗簽、宣告檢查、降級格式驗證與 JWKS 快取行為。
 * 2. `worker/index.ts`：`worker.fetch` 對本機／非本機 `/api/*` 端點、`/api/auth?logout=1` 例外與靜態資產路徑之防護整合行為。
 *
 * 注意：本檔案所有網域、Team Domain、AUD、Email 與金鑰皆為純合成假資料。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../../worker/index';
import {
  verifyCloudflareAccessRequest,
  clearAccessJwksCache,
} from '../../worker/auth/accessJwt';

/** 純合成測試用應用來源網址 */
const SYNTHETIC_APP_ORIGIN = 'https://test-app.example.workers.dev';
/** 純合成測試用 Cloudflare Access Team Domain */
const SYNTHETIC_TEAM_DOMAIN = 'https://test-team.cloudflareaccess.com';
/** 純合成測試用另一個無關 Team Domain（驗證跨租戶阻擋） */
const SYNTHETIC_OTHER_TEAM_DOMAIN = 'https://other-team.cloudflareaccess.com';
/** 純合成測試用 Access Application AUD */
const SYNTHETIC_AUD = 'test-aud-123';
/** 純合成測試用使用者 Email */
const SYNTHETIC_EMAIL = 'tester@example.com';
/** 固定測試基準時間（秒） */
const FIXED_NOW_SECONDS = 1_800_000_000;

/** 測試用 RS256 金鑰與公開 JWK 包裝結構 */
interface SyntheticRsaKeyMaterial {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
}

/**
 * 將位元組陣列或 UTF-8 字串編碼為無填充 Base64URL 字串
 */
function encodeBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * 使用 Web Crypto API 即時產生測試用 RS256 金鑰對與公開 JWK
 */
async function generateSyntheticRs256Key(kid: string): Promise<SyntheticRsaKeyMaterial> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );

  const exportedPublicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  return {
    kid,
    privateKey: keyPair.privateKey,
    publicJwk: {
      ...exportedPublicJwk,
      kid,
      alg: 'RS256',
      use: 'sig',
    },
  };
}

/**
 * 使用指定的 RS256 私鑰簽發合成 Cloudflare Access JWT
 */
async function signSyntheticAccessJwt(options: {
  key: SyntheticRsaKeyMaterial;
  headerOverrides?: Record<string, unknown>;
  payloadOverrides?: Record<string, unknown>;
  nowSeconds?: number;
}): Promise<string> {
  const now = options.nowSeconds ?? FIXED_NOW_SECONDS;
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: options.key.kid,
    ...options.headerOverrides,
  };
  const payload = {
    aud: [SYNTHETIC_AUD],
    email: SYNTHETIC_EMAIL,
    exp: now + 3600,
    iat: now - 60,
    iss: SYNTHETIC_TEAM_DOMAIN,
    sub: 'test-user-sub-001',
    ...options.payloadOverrides,
  };

  const encodedHeader = encodeBase64Url(JSON.stringify(header));
  const encodedPayload = encodeBase64Url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signatureBuffer = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    options.key.privateKey,
    new TextEncoder().encode(signingInput)
  );
  const encodedSignature = encodeBase64Url(new Uint8Array(signatureBuffer));
  return `${signingInput}.${encodedSignature}`;
}

/**
 * 組裝不具簽章之三段 JWT（供未設定 CF_ACCESS_AUD 時測試格式、iss 與 exp 檢核）
 */
function buildUnsignedJwt(
  payload: Record<string, unknown>,
  header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT', kid: 'unsigned-kid' }
): string {
  const encodedHeader = encodeBase64Url(JSON.stringify(header));
  const encodedPayload = encodeBase64Url(JSON.stringify(payload));
  return `${encodedHeader}.${encodedPayload}.fake-signature-segment`;
}

/**
 * 建立模擬之 JWKS certs fetcher，並記錄請求次數
 */
function createMockCertsFetcher(
  getKeysForUrl: (url: string, callCount: number) => Array<JsonWebKey & { kid?: string }>
): {
  fetcher: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const keys = getKeysForUrl(url, calls.length);
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { fetcher, calls };
}

/**
 * 建立測試用 Worker Env 物件
 */
function createWorkerEnv(
  overrides: Partial<{
    ASSETS: Fetcher;
    CF_ACCESS_AUD: string;
    CF_ACCESS_TEAM_DOMAIN: string;
    ENFORCE_ACCESS_JWT: string;
    GEMINI_API_KEY: string;
    GITHUB_TOKEN: string;
    SUPABASE_URL: string;
    SUPABASE_SERVICE_ROLE_KEY: string;
  }> = {}
): Parameters<typeof worker.fetch>[1] {
  const defaultAssets = {
    fetch: async () =>
      new Response('<!doctype html><html><body>Sand Dollar App</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
  } as unknown as Fetcher;

  return {
    ASSETS: overrides.ASSETS ?? defaultAssets,
    ...overrides,
  } as Parameters<typeof worker.fetch>[1];
}

describe('Worker Cloudflare Access JWT 縱深防禦', () => {
  afterEach(() => {
    clearAccessJwksCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('1. verifyCloudflareAccessRequest 核心驗證模組 (worker/auth/accessJwt.ts)', () => {
    it('缺少 Cf-Access-Jwt-Assertion 標頭或標頭為空白時應回傳 401', async () => {
      const missingReq = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`);
      const missingRes = await verifyCloudflareAccessRequest(missingReq, {});
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) {
        expect(missingRes.status).toBe(401);
        expect(missingRes.error.length).toBeGreaterThan(0);
      }

      const blankReq = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
        headers: { 'Cf-Access-Jwt-Assertion': '   ' },
      });
      const blankRes = await verifyCloudflareAccessRequest(blankReq, {});
      expect(blankRes.ok).toBe(false);
      if (!blankRes.ok) {
        expect(blankRes.status).toBe(401);
      }
    });

    describe('1.1 未設定 CF_ACCESS_AUD 時的結構與基本宣告檢查', () => {
      it('JWT 結構非三段或無法解析 JSON 時應回傳 401', async () => {
        const malformedTokens = [
          'not-a-jwt',
          'only.two',
          'a.b.c.d',
          '!!!.???.sig',
          `${encodeBase64Url('{"alg":"RS256"}')}.${encodeBase64Url('not-json')}.sig`,
        ];

        for (const token of malformedTokens) {
          const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': token },
          });
          const res = await verifyCloudflareAccessRequest(
            req,
            {},
            { nowSeconds: () => FIXED_NOW_SECONDS }
          );
          expect(res).toMatchObject({ ok: false, status: 401 });
        }
      });

      it('缺少 iss 或 iss 非合法 https://<team>.cloudflareaccess.com 格式時應回傳 401', async () => {
        const invalidIssList = [
          undefined,
          '',
          'http://test-team.cloudflareaccess.com',
          'https://evil.example.com',
          'https://test-team.cloudflareaccess.com/evil',
          'https://sub.test-team.cloudflareaccess.com',
        ];

        for (const iss of invalidIssList) {
          const token = buildUnsignedJwt({
            ...(iss !== undefined ? { iss } : {}),
            exp: FIXED_NOW_SECONDS + 300,
            email: SYNTHETIC_EMAIL,
          });
          const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': token },
          });
          const res = await verifyCloudflareAccessRequest(
            req,
            {},
            { nowSeconds: () => FIXED_NOW_SECONDS }
          );
          expect(res).toMatchObject({ ok: false, status: 401 });
        }
      });

      it('exp 已過期時應回傳 401', async () => {
        const expiredToken = buildUnsignedJwt({
          iss: SYNTHETIC_TEAM_DOMAIN,
          exp: FIXED_NOW_SECONDS - 1,
          email: SYNTHETIC_EMAIL,
        });
        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': expiredToken },
        });
        const res = await verifyCloudflareAccessRequest(
          req,
          {},
          { nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res).toMatchObject({ ok: false, status: 401 });
      });

      it('格式正確、具合法 cloudflareaccess.com iss 且未過期之三段 JWT 應放行並回傳正規化 teamDomain', async () => {
        const validToken = buildUnsignedJwt({
          iss: 'HTTPS://Test-Team.CloudflareAccess.com/',
          exp: FIXED_NOW_SECONDS + 600,
          email: SYNTHETIC_EMAIL,
        });
        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': validToken },
        });
        const res = await verifyCloudflareAccessRequest(
          req,
          {},
          { nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res).toEqual({
          ok: true,
          teamDomain: SYNTHETIC_TEAM_DOMAIN,
        });
      });
    });

    describe('1.2 設定 CF_ACCESS_AUD 時的完整 RS256 JWKS 驗簽與宣告檢查', () => {
      it('有效 RS256 簽章、aud（字串與字串陣列）、iss 與未過期 JWT 應驗證通過', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-valid-01');
        const { fetcher, calls } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);

        // 情境 A：aud 為字串陣列
        const jwtWithArrayAud = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { aud: ['other-aud', SYNTHETIC_AUD] },
        });
        const reqA = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': jwtWithArrayAud },
        });
        const resA = await verifyCloudflareAccessRequest(
          reqA,
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(resA).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });

        // 情境 B：aud 為單一字串
        const jwtWithStringAud = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { aud: SYNTHETIC_AUD },
        });
        const reqB = new Request(`${SYNTHETIC_APP_ORIGIN}/api/parse-invoice`, {
          method: 'POST',
          headers: { 'Cf-Access-Jwt-Assertion': jwtWithStringAud },
        });
        const resB = await verifyCloudflareAccessRequest(
          reqB,
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(resB).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });
        expect(calls).toEqual([`${SYNTHETIC_TEAM_DOMAIN}/cdn-cgi/access/certs`]);
      });

      it('篡改 payload 後簽章失效，應回傳 401', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-tamper-payload');
        const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
        const validJwt = await signSyntheticAccessJwt({ key: keyMaterial });
        const [headerSeg, , sigSeg] = validJwt.split('.');
        const tamperedPayload = encodeBase64Url(
          JSON.stringify({
            aud: [SYNTHETIC_AUD],
            email: 'attacker@example.com',
            exp: FIXED_NOW_SECONDS + 7200,
            iss: SYNTHETIC_TEAM_DOMAIN,
          })
        );
        const tamperedJwt = `${headerSeg}.${tamperedPayload}.${sigSeg}`;

        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': tamperedJwt },
        });
        const res = await verifyCloudflareAccessRequest(
          req,
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res).toMatchObject({ ok: false, status: 401 });
      });

      it('篡改簽章內容應回傳 401', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-tamper-sig');
        const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
        const validJwt = await signSyntheticAccessJwt({ key: keyMaterial });
        const [headerSeg, payloadSeg, sigSeg] = validJwt.split('.');
        // 篡改第一個字元而非最後一個字元：RSA-2048 簽章（256 bytes）編碼為 Base64URL 後最後一字元含 unused padding bits，改第一個字元才保證改變實質簽章位元組
        const flippedFirstChar = sigSeg.startsWith('A') ? 'B' : 'A';
        const tamperedSigJwt = `${headerSeg}.${payloadSeg}.${flippedFirstChar}${sigSeg.slice(1)}`;

        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': tamperedSigJwt },
        });
        const res = await verifyCloudflareAccessRequest(
          req,
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res).toMatchObject({ ok: false, status: 401 });
      });

      it('已過期 exp 之已簽章 JWT 應回傳 401', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-expired');
        const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
        const expiredJwt = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { exp: FIXED_NOW_SECONDS - 10 },
        });

        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': expiredJwt },
        });
        const res = await verifyCloudflareAccessRequest(
          req,
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res).toMatchObject({ ok: false, status: 401 });
      });

      it('aud 不符時應回傳 401', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-wrong-aud');
        const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
        const wrongAudJwt = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { aud: ['wrong-aud-999'] },
        });

        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': wrongAudJwt },
        });
        const res = await verifyCloudflareAccessRequest(
          req,
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res).toMatchObject({ ok: false, status: 401 });
      });

      it('iss 與設定之 CF_ACCESS_TEAM_DOMAIN 不符時應回傳 401', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-wrong-iss');
        const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
        const wrongIssJwt = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { iss: SYNTHETIC_OTHER_TEAM_DOMAIN },
        });

        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': wrongIssJwt },
        });
        const res = await verifyCloudflareAccessRequest(
          req,
          {
            CF_ACCESS_AUD: SYNTHETIC_AUD,
            CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
          },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res).toMatchObject({ ok: false, status: 401 });
      });

      it('非 RS256 演算法（例如 HS256 或 none）應回傳 401', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-bad-alg');
        const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);

        for (const alg of ['HS256', 'none']) {
          const badAlgJwt = await signSyntheticAccessJwt({
            key: keyMaterial,
            headerOverrides: { alg },
          });
          const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': badAlgJwt },
          });
          const res = await verifyCloudflareAccessRequest(
            req,
            { CF_ACCESS_AUD: SYNTHETIC_AUD },
            { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
          );
          expect(res).toMatchObject({ ok: false, status: 401 });
        }
      });

      it('JWKS 快取在遇到未知新 kid 時應重新抓取 certs 一次並驗證通過', async () => {
        const firstKey = await generateSyntheticRs256Key('kid-rotation-1');
        const secondKey = await generateSyntheticRs256Key('kid-rotation-2');

        const { fetcher, calls } = createMockCertsFetcher((_url, callCount) => {
          // 第一次抓取僅回傳舊金鑰；金鑰輪替重新抓取後才回傳新金鑰
          return callCount === 1 ? [firstKey.publicJwk] : [firstKey.publicJwk, secondKey.publicJwk];
        });

        // 第 1 次：使用第一把金鑰（應抓取 certs 1 次）
        const jwt1 = await signSyntheticAccessJwt({ key: firstKey });
        const res1 = await verifyCloudflareAccessRequest(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': jwt1 },
          }),
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res1).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });
        expect(calls).toHaveLength(1);

        // 第 2 次：同一個 kid 應直接命中快取，不再重新抓取 certs
        const res1Cached = await verifyCloudflareAccessRequest(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': jwt1 },
          }),
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res1Cached).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });
        expect(calls).toHaveLength(1);

        // 第 3 次：遇見未知新 kid-rotation-2，應重新抓取 certs 一次並成功驗簽
        const jwt2 = await signSyntheticAccessJwt({ key: secondKey });
        const res2 = await verifyCloudflareAccessRequest(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': jwt2 },
          }),
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res2).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });
        expect(calls).toHaveLength(2);
      });
    });
  });

  describe('2. worker.fetch 主入口整合路由防護 (worker/index.ts)', () => {
    it('本機請求（localhost / 127.0.0.1）未設定 ENFORCE_ACCESS_JWT=true 時應放行', async () => {
      const env = createWorkerEnv();

      const authRes = await worker.fetch(new Request('http://localhost/api/auth?check=1'), env);
      expect(authRes.status).toBe(200);
      expect(await authRes.json()).toEqual({ authenticated: true });

      const marketRes = await worker.fetch(
        new Request('http://127.0.0.1/api/market/tracked'),
        env
      );
      expect(marketRes.status).toBe(503);
    });

    it('本機請求若設定 ENFORCE_ACCESS_JWT=true 且缺少 JWT 標頭時應回傳 401', async () => {
      const env = createWorkerEnv({ ENFORCE_ACCESS_JWT: 'true' });

      const res = await worker.fetch(new Request('http://localhost/api/auth?check=1'), env);
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
      const body = (await res.json()) as { error?: string };
      expect(typeof body.error).toBe('string');
      expect(body.error!.length).toBeGreaterThan(0);
    });

    it('非本機 /api/* 請求缺少 Cf-Access-Jwt-Assertion 標頭時應一律回傳 401 與 Cache-Control: no-store', async () => {
      const env = createWorkerEnv({
        GEMINI_API_KEY: 'dummy-gemini-key',
        GITHUB_TOKEN: 'dummy-github-token',
      });

      const protectedRequests = [
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, { method: 'GET' }),
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/parse-invoice`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/report-bug`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/market/tracked`, { method: 'GET' }),
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/market/tw-symbols`, { method: 'GET' }),
      ];

      for (const req of protectedRequests) {
        const res = await worker.fetch(req, env);
        expect(res.status).toBe(401);
        expect(res.headers.get('Cache-Control')).toContain('no-store');
        const json = (await res.json()) as { error?: string };
        expect(typeof json.error).toBe('string');
        expect(json.error!.length).toBeGreaterThan(0);
      }
    });

    it('非本機 GET /api/auth?logout=1 即使未帶 JWT 標頭仍應安全清除 Cookie 並 302 導回站內', async () => {
      const env = createWorkerEnv();
      const res = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?logout=1&returnTo=/settings`, {
          method: 'GET',
        }),
        env
      );

      expect(res.status).toBe(302);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
      expect(res.headers.get('Location')).toBe(`${SYNTHETIC_APP_ORIGIN}/settings`);
      const setCookieHeader = res.headers.get('Set-Cookie') ?? '';
      expect(setCookieHeader).toContain('CF_Authorization=;');
      expect(setCookieHeader).toContain('CF_AppSession=;');
    });

    it('非本機 GET /api/auth?logout=1 攜帶含合法 iss 的 JWT 時應清除 Cookie 並導向 teamDomain logout', async () => {
      const env = createWorkerEnv();
      const futureExp = Math.floor(Date.now() / 1000) + 600;
      const token = buildUnsignedJwt({
        iss: SYNTHETIC_TEAM_DOMAIN,
        exp: futureExp,
        email: SYNTHETIC_EMAIL,
      });

      const res = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?logout=1&returnTo=/settings`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': token },
        }),
        env
      );

      expect(res.status).toBe(302);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
      expect(res.headers.get('Location')).toBe(
        `${SYNTHETIC_TEAM_DOMAIN}/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${SYNTHETIC_APP_ORIGIN}/settings`)}`
      );
      const setCookieHeader = res.headers.get('Set-Cookie') ?? '';
      expect(setCookieHeader).toContain('CF_Authorization=;');
      expect(setCookieHeader).toContain('CF_AppSession=;');
    });

    it('非本機未設定 CF_ACCESS_AUD 時，格式正確且未過期之三段 JWT 應放行，無效或過期 JWT 應回 401', async () => {
      const env = createWorkerEnv();
      const nowSeconds = Math.floor(Date.now() / 1000);

      const validFormatJwt = buildUnsignedJwt({
        iss: SYNTHETIC_TEAM_DOMAIN,
        exp: nowSeconds + 600,
        email: SYNTHETIC_EMAIL,
      });
      const okRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validFormatJwt },
        }),
        env
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ authenticated: true });

      const invalidIssJwt = buildUnsignedJwt({
        iss: 'https://evil.example.com',
        exp: nowSeconds + 600,
        email: SYNTHETIC_EMAIL,
      });
      const badIssRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': invalidIssJwt },
        }),
        env
      );
      expect(badIssRes.status).toBe(401);
      expect(badIssRes.headers.get('Cache-Control')).toContain('no-store');

      const expiredJwt = buildUnsignedJwt({
        iss: SYNTHETIC_TEAM_DOMAIN,
        exp: nowSeconds - 60,
        email: SYNTHETIC_EMAIL,
      });
      const expiredRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': expiredJwt },
        }),
        env
      );
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.headers.get('Cache-Control')).toContain('no-store');
    });

    it('非本機 /api/* 攜帶有效 RS256 JWT 時應通過驗證並正常進入對應路由', async () => {
      const keyMaterial = await generateSyntheticRs256Key('kid-worker-valid');
      const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
      vi.stubGlobal('fetch', fetcher);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const validJwt = await signSyntheticAccessJwt({
        key: keyMaterial,
        nowSeconds,
      });

      const env = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });

      const authRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        env
      );
      expect(authRes.status).toBe(200);
      expect(await authRes.json()).toEqual({ authenticated: true });

      const marketRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/market/tracked`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        env
      );
      expect(marketRes.status).toBe(503);
    });

    it('非本機 /api/* 攜帶無效或過期 JWT 時應在進入業務端點前被回絕 401', async () => {
      const keyMaterial = await generateSyntheticRs256Key('kid-worker-expired');
      const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
      vi.stubGlobal('fetch', fetcher);

      const pastSeconds = Math.floor(Date.now() / 1000) - 3600;
      const expiredJwt = await signSyntheticAccessJwt({
        key: keyMaterial,
        nowSeconds: pastSeconds,
        payloadOverrides: { exp: pastSeconds + 60 },
      });

      const env = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });

      const res = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': expiredJwt },
        }),
        env
      );
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
    });

    it('靜態資產請求（非 /api/*）不應被 Access JWT 擋下，應正常委派 env.ASSETS.fetch', async () => {
      const assetsFetchSpy = vi.fn(
        async () =>
          new Response('<!doctype html><html><body>SPA Home</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
      );
      const env = createWorkerEnv({
        ASSETS: { fetch: assetsFetchSpy } as unknown as Fetcher,
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        ENFORCE_ACCESS_JWT: 'true',
      });

      const res = await worker.fetch(new Request(`${SYNTHETIC_APP_ORIGIN}/`), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('SPA Home');
      expect(assetsFetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});
