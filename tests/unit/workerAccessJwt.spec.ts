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
 * 建立記憶體型模擬 R2Bucket（實作 put 與 delete）
 */
function createMemoryR2Bucket() {
  const objects = new Map<string, Uint8Array>();
  return {
    put: async (key: string, value: ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob | null) => {
      if (value instanceof Uint8Array) {
        objects.set(key, new Uint8Array(value));
      } else if (value instanceof ArrayBuffer) {
        objects.set(key, new Uint8Array(value));
      } else {
        objects.set(key, new Uint8Array());
      }
      return { key };
    },
    delete: async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        objects.delete(k);
      }
    },
  };
}

/**
 * 建立測試用 Worker Env 物件
 */
function createWorkerEnv(
  overrides: Partial<{
    ASSETS: Fetcher;
    BUG_REPORT_IMAGES: Parameters<typeof worker.fetch>[1]['BUG_REPORT_IMAGES'];
    R2_PUBLIC_BASE_URL: string;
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

  const defaultBucket = createMemoryR2Bucket() as unknown as Parameters<
    typeof worker.fetch
  >[1]['BUG_REPORT_IMAGES'];

  return {
    ASSETS: overrides.ASSETS ?? defaultAssets,
    BUG_REPORT_IMAGES: overrides.BUG_REPORT_IMAGES ?? defaultBucket,
    R2_PUBLIC_BASE_URL: overrides.R2_PUBLIC_BASE_URL ?? 'https://pub-test.r2.dev',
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
      const fullEnv = {
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      };
      const missingReq = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`);
      const missingRes = await verifyCloudflareAccessRequest(missingReq, fullEnv);
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) {
        expect(missingRes.status).toBe(401);
        expect(missingRes.error.length).toBeGreaterThan(0);
      }

      const blankReq = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
        headers: { 'Cf-Access-Jwt-Assertion': '   ' },
      });
      const blankRes = await verifyCloudflareAccessRequest(blankReq, fullEnv);
      expect(blankRes.ok).toBe(false);
      if (!blankRes.ok) {
        expect(blankRes.status).toBe(401);
      }
    });

    describe('1.1 Fail-Closed 設定檢核（503）與完整設定下的基本格式／宣告檢查（401）', () => {
      it('缺少 CF_ACCESS_AUD（或為空白／僅逗號）、缺少 CF_ACCESS_TEAM_DOMAIN 或格式不合法時應 Fail-Closed 回傳 503', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-fail-closed-01');
        const { fetcher, calls } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);

        const unsignedValidFormatJwt = buildUnsignedJwt({
          iss: SYNTHETIC_TEAM_DOMAIN,
          exp: FIXED_NOW_SECONDS + 600,
          email: SYNTHETIC_EMAIL,
        });
        const signedValidJwt = await signSyntheticAccessJwt({ key: keyMaterial });

        const invalidEnvs = [
          {},
          { CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
          { CF_ACCESS_AUD: '   ', CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
          { CF_ACCESS_AUD: ' , , ', CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
          { CF_ACCESS_AUD: SYNTHETIC_AUD },
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: '   ' },
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: 'invalid-domain' },
          {
            CF_ACCESS_AUD: SYNTHETIC_AUD,
            CF_ACCESS_TEAM_DOMAIN: 'http://test-team.cloudflareaccess.com',
          },
          {
            CF_ACCESS_AUD: SYNTHETIC_AUD,
            CF_ACCESS_TEAM_DOMAIN: 'https://evil.example.com',
          },
          {
            CF_ACCESS_AUD: SYNTHETIC_AUD,
            CF_ACCESS_TEAM_DOMAIN: `${SYNTHETIC_TEAM_DOMAIN}/extra-path`,
          },
        ];

        for (const env of invalidEnvs) {
          for (const token of [unsignedValidFormatJwt, signedValidJwt]) {
            const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
              headers: { 'Cf-Access-Jwt-Assertion': token },
            });
            const res = await verifyCloudflareAccessRequest(req, env, {
              fetcher,
              nowSeconds: () => FIXED_NOW_SECONDS,
            });
            expect(res).toMatchObject({ ok: false, status: 503 });
            if (!res.ok) {
              expect(res.error.length).toBeGreaterThan(0);
            }
          }
        }
        expect(calls).toHaveLength(0);
      });

      it('完整設定下，JWT 結構非三段或無法解析 JSON 時應回傳 401', async () => {
        const fullEnv = {
          CF_ACCESS_AUD: SYNTHETIC_AUD,
          CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
        };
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
          const res = await verifyCloudflareAccessRequest(req, fullEnv, {
            nowSeconds: () => FIXED_NOW_SECONDS,
          });
          expect(res).toMatchObject({ ok: false, status: 401 });
        }
      });

      it('完整設定下，缺少 iss 或 iss 非合法 https://<team>.cloudflareaccess.com 格式時應回傳 401', async () => {
        const fullEnv = {
          CF_ACCESS_AUD: SYNTHETIC_AUD,
          CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
        };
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
            aud: [SYNTHETIC_AUD],
            exp: FIXED_NOW_SECONDS + 300,
            email: SYNTHETIC_EMAIL,
          });
          const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': token },
          });
          const res = await verifyCloudflareAccessRequest(req, fullEnv, {
            nowSeconds: () => FIXED_NOW_SECONDS,
          });
          expect(res).toMatchObject({ ok: false, status: 401 });
        }
      });

      it('完整設定下，exp 已過期時應回傳 401', async () => {
        const fullEnv = {
          CF_ACCESS_AUD: SYNTHETIC_AUD,
          CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
        };
        const expiredToken = buildUnsignedJwt({
          iss: SYNTHETIC_TEAM_DOMAIN,
          aud: [SYNTHETIC_AUD],
          exp: FIXED_NOW_SECONDS - 1,
          email: SYNTHETIC_EMAIL,
        });
        const req = new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          headers: { 'Cf-Access-Jwt-Assertion': expiredToken },
        });
        const res = await verifyCloudflareAccessRequest(req, fullEnv, {
          nowSeconds: () => FIXED_NOW_SECONDS,
        });
        expect(res).toMatchObject({ ok: false, status: 401 });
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
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(resB).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });
        expect(calls).toEqual([`${SYNTHETIC_TEAM_DOMAIN}/cdn-cgi/access/certs`]);
      });

      it('支援逗號分隔多組 CF_ACCESS_AUD，字串或陣列任一命中即驗證通過，未授權則回傳 401', async () => {
        const keyMaterial = await generateSyntheticRs256Key('kid-multi-aud-01');
        const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
        const multiAudEnv = {
          CF_ACCESS_AUD: 'aud-prod-1, aud-preview-2',
          CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
        };

        // 情境 A：aud 為單一字串且命中第一組
        const jwtProd = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { aud: 'aud-prod-1' },
        });
        const resProd = await verifyCloudflareAccessRequest(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': jwtProd },
          }),
          multiAudEnv,
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(resProd).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });

        // 情境 B：aud 為字串陣列且包含第二組
        const jwtPreview = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { aud: ['other', 'aud-preview-2'] },
        });
        const resPreview = await verifyCloudflareAccessRequest(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': jwtPreview },
          }),
          multiAudEnv,
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(resPreview).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });

        // 情境 C：攜帶未授權第三組 aud-unknown-3 應回傳 401
        const jwtUnknown = await signSyntheticAccessJwt({
          key: keyMaterial,
          payloadOverrides: { aud: 'aud-unknown-3' },
        });
        const resUnknown = await verifyCloudflareAccessRequest(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': jwtUnknown },
          }),
          multiAudEnv,
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(resUnknown).toMatchObject({ ok: false, status: 401 });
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
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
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
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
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
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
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
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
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
            { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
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
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res1).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });
        expect(calls).toHaveLength(1);

        // 第 2 次：同一個 kid 應直接命中快取，不再重新抓取 certs
        const res1Cached = await verifyCloudflareAccessRequest(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
            headers: { 'Cf-Access-Jwt-Assertion': jwt1 },
          }),
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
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
          { CF_ACCESS_AUD: SYNTHETIC_AUD, CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN },
          { fetcher, nowSeconds: () => FIXED_NOW_SECONDS }
        );
        expect(res2).toEqual({ ok: true, teamDomain: SYNTHETIC_TEAM_DOMAIN });
        expect(calls).toHaveLength(2);
      });
    });
  });

  describe('2. worker.fetch 主入口整合路由防護 (worker/index.ts)', () => {
    it('純本機請求（localhost / 127.0.0.1）未設定 CF_ACCESS_AUD / CF_ACCESS_TEAM_DOMAIN 且未設定 ENFORCE_ACCESS_JWT=true 時應放行', async () => {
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

    it('雲端環境已設定 CF_ACCESS_AUD 或 CF_ACCESS_TEAM_DOMAIN 時，即使為 localhost / 127.0.0.1 且未設 ENFORCE_ACCESS_JWT 仍停用本機豁免', async () => {
      const fullEnv = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });

      for (const localUrl of [
        'http://localhost/api/auth?check=1',
        'http://127.0.0.1/api/market/tracked',
      ]) {
        const res = await worker.fetch(new Request(localUrl), fullEnv);
        expect(res.status).toBe(401);
        expect(res.headers.get('Cache-Control')).toContain('no-store');
      }

      const partialEnvs = [
        createWorkerEnv({ CF_ACCESS_AUD: SYNTHETIC_AUD }),
        createWorkerEnv({ CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN }),
      ];
      for (const partialEnv of partialEnvs) {
        for (const localUrl of [
          'http://localhost/api/auth?check=1',
          'http://127.0.0.1/api/market/tracked',
        ]) {
          const res = await worker.fetch(new Request(localUrl), partialEnv);
          expect(res.status).toBe(503);
          expect(res.headers.get('Cache-Control')).toContain('no-store');
        }
      }
    });

    it('本機請求若設定 ENFORCE_ACCESS_JWT=true 且缺少 JWT 標頭時應回傳 401', async () => {
      const env = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
        ENFORCE_ACCESS_JWT: 'true',
      });

      const res = await worker.fetch(new Request('http://localhost/api/auth?check=1'), env);
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
      const body = (await res.json()) as { error?: string };
      expect(typeof body.error).toBe('string');
      expect(body.error!.length).toBeGreaterThan(0);
    });

    it('非本機 /api/* 請求缺少 Cf-Access-Jwt-Assertion 標頭時應一律回傳 401 與 Cache-Control: no-store', async () => {
      const env = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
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
        (() => {
          const formData = new FormData();
          formData.append('category', 'bug');
          formData.append('title', '未授權回報測試');
          formData.append('description', '未攜帶 Access JWT 應回傳 401');
          return new Request(`${SYNTHETIC_APP_ORIGIN}/api/report-bug`, {
            method: 'POST',
            body: formData,
          });
        })(),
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

    it('非本機 GET /api/auth?logout=1 僅信任環境變數 CF_ACCESS_TEAM_DOMAIN，忽略未驗簽 JWT 中的 iss', async () => {
      const futureExp = Math.floor(Date.now() / 1000) + 600;
      const forgedOtherTeamJwt = buildUnsignedJwt({
        iss: SYNTHETIC_OTHER_TEAM_DOMAIN,
        exp: futureExp,
        email: SYNTHETIC_EMAIL,
      });
      const claimedValidTeamJwt = buildUnsignedJwt({
        iss: SYNTHETIC_TEAM_DOMAIN,
        exp: futureExp,
        email: SYNTHETIC_EMAIL,
      });

      // 情境 A：env.CF_ACCESS_TEAM_DOMAIN 已設定時，即使未帶 JWT 或帶有偽造 iss 之未驗簽 JWT，一律導向環境變數設定的 teamDomain logout
      const envWithTeam = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });
      const expectedTeamLogoutLocation = `${SYNTHETIC_TEAM_DOMAIN}/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${SYNTHETIC_APP_ORIGIN}/settings`)}`;

      for (const headers of [undefined, { 'Cf-Access-Jwt-Assertion': forgedOtherTeamJwt }]) {
        const res = await worker.fetch(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?logout=1&returnTo=/settings`, {
            method: 'GET',
            ...(headers ? { headers } : {}),
          }),
          envWithTeam
        );

        expect(res.status).toBe(302);
        expect(res.headers.get('Cache-Control')).toContain('no-store');
        expect(res.headers.get('Location')).toBe(expectedTeamLogoutLocation);
        const setCookieHeader = res.headers.get('Set-Cookie') ?? '';
        expect(setCookieHeader).toContain('CF_Authorization=;');
        expect(setCookieHeader).toContain('CF_AppSession=;');
      }

      // 情境 B：env.CF_ACCESS_TEAM_DOMAIN 未設定時，即使帶有含合法 teamDomain iss 的未驗簽 JWT 標頭，仍應忽略並導回站內
      const envWithoutTeam = createWorkerEnv();
      const resWithoutTeam = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?logout=1&returnTo=/settings`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': claimedValidTeamJwt },
        }),
        envWithoutTeam
      );

      expect(resWithoutTeam.status).toBe(302);
      expect(resWithoutTeam.headers.get('Cache-Control')).toContain('no-store');
      expect(resWithoutTeam.headers.get('Location')).toBe(`${SYNTHETIC_APP_ORIGIN}/settings`);
      const setCookieHeader = resWithoutTeam.headers.get('Set-Cookie') ?? '';
      expect(setCookieHeader).toContain('CF_Authorization=;');
      expect(setCookieHeader).toContain('CF_AppSession=;');
    });

    it('GET /api/auth 應阻擋反斜線與跨網域 Open Redirect（涵蓋 logout=1 與有效 JWT 登入導回）', async () => {
      const keyMaterial = await generateSyntheticRs256Key('kid-worker-redirect');
      const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
      vi.stubGlobal('fetch', fetcher);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const validJwt = await signSyntheticAccessJwt({
        key: keyMaterial,
        nowSeconds,
      });

      const envWithTeam = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });
      const envWithoutTeam = createWorkerEnv();

      const maliciousReturnToPayloads = [
        '/\\evil.com',
        '/%5Cevil.com',
        '//evil.com',
        'https://evil.com',
      ];
      const safeOriginRoot = `${SYNTHETIC_APP_ORIGIN}/`;
      const expectedTeamLogoutRoot = `${SYNTHETIC_TEAM_DOMAIN}/cdn-cgi/access/logout?returnTo=${encodeURIComponent(safeOriginRoot)}`;

      for (const payload of maliciousReturnToPayloads) {
        // 1. logout=1（有設定 CF_ACCESS_TEAM_DOMAIN）
        const logoutTeamRes = await worker.fetch(
          new Request(
            `${SYNTHETIC_APP_ORIGIN}/api/auth?logout=1&returnTo=${encodeURIComponent(payload)}`,
            { method: 'GET' }
          ),
          envWithTeam
        );
        expect(logoutTeamRes.status).toBe(302);
        const logoutTeamLoc = logoutTeamRes.headers.get('Location') ?? '';
        expect(logoutTeamLoc).toBe(expectedTeamLogoutRoot);
        expect(logoutTeamLoc).not.toContain('evil.com');

        // 1b. logout=1（未編碼之原始 query 向量，覆蓋 /%5Cevil.com 等直接輸入）
        const logoutRawTeamRes = await worker.fetch(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?logout=1&returnTo=${payload}`, {
            method: 'GET',
          }),
          envWithTeam
        );
        expect(logoutRawTeamRes.status).toBe(302);
        expect(logoutRawTeamRes.headers.get('Location')).toBe(expectedTeamLogoutRoot);

        // 2. logout=1（未設定 CF_ACCESS_TEAM_DOMAIN，導回站內根路徑）
        const logoutLocalRes = await worker.fetch(
          new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?logout=1&returnTo=${payload}`, {
            method: 'GET',
          }),
          envWithoutTeam
        );
        expect(logoutLocalRes.status).toBe(302);
        expect(logoutLocalRes.headers.get('Location')).toBe(safeOriginRoot);

        // 3. 一般登入導回（攜帶有效 RS256 JWT，不含 check=1 與 logout=1）
        for (const queryReturnTo of [encodeURIComponent(payload), payload]) {
          const authRedirectRes = await worker.fetch(
            new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?returnTo=${queryReturnTo}`, {
              method: 'GET',
              headers: { 'Cf-Access-Jwt-Assertion': validJwt },
            }),
            envWithTeam
          );
          expect(authRedirectRes.status).toBe(302);
          const authRedirectLoc = authRedirectRes.headers.get('Location') ?? '';
          expect(authRedirectLoc).toBe(safeOriginRoot);
          expect(authRedirectLoc).not.toContain('evil.com');
        }
      }
    });

    it('非本機缺少完整 Access 設定（缺 AUD／空白逗號、缺 TEAM_DOMAIN 或格式不合法）時應 Fail-Closed 回傳 503 與 no-store，即使攜帶看似合法 JWT 亦不可放行', async () => {
      const keyMaterial = await generateSyntheticRs256Key('kid-worker-fail-closed');
      const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
      vi.stubGlobal('fetch', fetcher);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const validFormatJwt = buildUnsignedJwt({
        iss: SYNTHETIC_TEAM_DOMAIN,
        exp: nowSeconds + 600,
        email: SYNTHETIC_EMAIL,
      });
      const signedJwt = await signSyntheticAccessJwt({
        key: keyMaterial,
        nowSeconds,
      });

      const incompleteEnvs = [
        createWorkerEnv(),
        createWorkerEnv({ CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN }),
        createWorkerEnv({
          CF_ACCESS_AUD: ' ,  , ',
          CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
        }),
        createWorkerEnv({ CF_ACCESS_AUD: SYNTHETIC_AUD }),
        createWorkerEnv({
          CF_ACCESS_AUD: SYNTHETIC_AUD,
          CF_ACCESS_TEAM_DOMAIN: 'invalid-domain',
        }),
      ];

      for (const env of incompleteEnvs) {
        for (const token of [validFormatJwt, signedJwt]) {
          const res = await worker.fetch(
            new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
              method: 'GET',
              headers: { 'Cf-Access-Jwt-Assertion': token },
            }),
            env
          );
          expect(res.status).toBe(503);
          expect(res.headers.get('Cache-Control')).toContain('no-store');
          const body = (await res.json()) as { error?: string };
          expect(typeof body.error).toBe('string');
          expect(body.error!.length).toBeGreaterThan(0);
        }
      }

      // 完整設定下，無效 iss 或過期 JWT 應回傳 401
      const fullEnv = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });

      const invalidIssJwt = buildUnsignedJwt({
        iss: 'https://evil.example.com',
        aud: [SYNTHETIC_AUD],
        exp: nowSeconds + 600,
        email: SYNTHETIC_EMAIL,
      });
      const badIssRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': invalidIssJwt },
        }),
        fullEnv
      );
      expect(badIssRes.status).toBe(401);
      expect(badIssRes.headers.get('Cache-Control')).toContain('no-store');

      const expiredJwt = buildUnsignedJwt({
        iss: SYNTHETIC_TEAM_DOMAIN,
        aud: [SYNTHETIC_AUD],
        exp: nowSeconds - 60,
        email: SYNTHETIC_EMAIL,
      });
      const expiredRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': expiredJwt },
        }),
        fullEnv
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
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
        ENFORCE_ACCESS_JWT: 'true',
      });

      const res = await worker.fetch(new Request(`${SYNTHETIC_APP_ORIGIN}/`), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('SPA Home');
      expect(assetsFetchSpy).toHaveBeenCalledTimes(1);
    });

    it('變形 API 路徑（多斜線、大小寫混合、裸 /api）應經正規化由 Access 閘門攔截，不可穿透至 env.ASSETS.fetch', async () => {
      const keyMaterial = await generateSyntheticRs256Key('kid-worker-path-norm');
      const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
      vi.stubGlobal('fetch', fetcher);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const validJwt = await signSyntheticAccessJwt({
        key: keyMaterial,
        nowSeconds,
      });

      const assetsFetchSpy = vi.fn(
        async () =>
          new Response('<!doctype html><html><body>SPA Home</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
      );

      const fullEnv = createWorkerEnv({
        ASSETS: { fetch: assetsFetchSpy } as unknown as Fetcher,
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });
      const unconfiguredEnv = createWorkerEnv({
        ASSETS: { fetch: assetsFetchSpy } as unknown as Fetcher,
      });

      const malformedApiPaths = [
        '//api/parse-invoice',
        '///api/market/tracked',
        '/API/parse-invoice',
        '/Api/auth?check=1',
        '/api',
      ];

      // 1. 完整設定下未帶 JWT：皆應回傳 401，且絕不呼叫 ASSETS.fetch
      for (const path of malformedApiPaths) {
        const method = path.toLowerCase().includes('parse-invoice') ? 'POST' : 'GET';
        const res = await worker.fetch(new Request(`${SYNTHETIC_APP_ORIGIN}${path}`, { method }), fullEnv);
        expect(res.status).toBe(401);
        expect(res.headers.get('Cache-Control')).toContain('no-store');
      }
      expect(assetsFetchSpy).not.toHaveBeenCalled();

      // 2. 缺設定下未帶 JWT：皆應 Fail-Closed 回傳 503，且絕不呼叫 ASSETS.fetch
      for (const path of malformedApiPaths) {
        const method = path.toLowerCase().includes('parse-invoice') ? 'POST' : 'GET';
        const res = await worker.fetch(
          new Request(`${SYNTHETIC_APP_ORIGIN}${path}`, { method }),
          unconfiguredEnv
        );
        expect(res.status).toBe(503);
        expect(res.headers.get('Cache-Control')).toContain('no-store');
      }
      expect(assetsFetchSpy).not.toHaveBeenCalled();

      // 3. 攜帶有效 RS256 JWT：//api/auth?check=1 應正規化並通過回 200；/API/parse-invoice 與裸 /api 應回傳 404 JSON
      const multiSlashAuthRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}//api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        fullEnv
      );
      expect(multiSlashAuthRes.status).toBe(200);
      expect(await multiSlashAuthRes.json()).toEqual({ authenticated: true });

      for (const notFoundRequest of [
        new Request(`${SYNTHETIC_APP_ORIGIN}/API/parse-invoice`, {
          method: 'POST',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        new Request(`${SYNTHETIC_APP_ORIGIN}/api`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
      ]) {
        const res = await worker.fetch(notFoundRequest, fullEnv);
        expect(res.status).toBe(404);
        const body = (await res.json()) as { error?: string };
        expect(typeof body.error).toBe('string');
        expect(body.error!.length).toBeGreaterThan(0);
      }
      expect(assetsFetchSpy).not.toHaveBeenCalled();
    });

    it('Worker JSON 回應（200 與 401 / 404 / 503 錯誤）皆應包含 X-Content-Type-Options: nosniff 安全標頭', async () => {
      const keyMaterial = await generateSyntheticRs256Key('kid-worker-nosniff');
      const { fetcher } = createMockCertsFetcher(() => [keyMaterial.publicJwk]);
      vi.stubGlobal('fetch', fetcher);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const validJwt = await signSyntheticAccessJwt({
        key: keyMaterial,
        nowSeconds,
      });

      const fullEnv = createWorkerEnv({
        CF_ACCESS_AUD: SYNTHETIC_AUD,
        CF_ACCESS_TEAM_DOMAIN: SYNTHETIC_TEAM_DOMAIN,
      });
      const incompleteEnv = createWorkerEnv();

      // 200 成功回應
      const okRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        fullEnv
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

      // 401 未授權回應
      const unauthRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, { method: 'GET' }),
        fullEnv
      );
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

      // 404 未知路由回應
      const notFoundRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/unknown-endpoint`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        fullEnv
      );
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

      // 503 錯誤回應（Fail-Closed 設定缺失 & 後端依賴未設定）
      const failClosedRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/auth?check=1`, { method: 'GET' }),
        incompleteEnv
      );
      expect(failClosedRes.status).toBe(503);
      expect(failClosedRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

      const serviceUnavailableRes = await worker.fetch(
        new Request(`${SYNTHETIC_APP_ORIGIN}/api/market/tracked`, {
          method: 'GET',
          headers: { 'Cf-Access-Jwt-Assertion': validJwt },
        }),
        fullEnv
      );
      expect(serviceUnavailableRes.status).toBe(503);
      expect(serviceUnavailableRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });
  });
});
