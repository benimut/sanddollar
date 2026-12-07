/**
 * @file worker/auth/accessJwt.ts
 * @description Cloudflare Access JWT 縱深防禦驗證模組
 *
 * 職責：
 * 1. 於 Worker `/api/*` 入口執行應用程式層級之 Cloudflare Access JWT（`Cf-Access-Jwt-Assertion`）Fail-Closed 驗證。
 * 2. 提供 `normalizeTeamDomain` 與 `resolveConfiguredTeamDomain` 嚴格檢核與正規化 `https://<team>.cloudflareaccess.com` 網域格式。
 * 3. 要求完整設定 `CF_ACCESS_AUD`（支援逗號分隔多組 AUD）與 `CF_ACCESS_TEAM_DOMAIN` 後，執行完整 RS256 JWKS 驗簽、`iss`、`aud`、`exp`／`nbf` 驗證。
 * 4. 維護記憶體內 JWKS 公鑰快取，遇未知 `kid` 時自動刷新一次並支援測試清除快取。
 */

/** Cloudflare Access JWT 驗證所需環境設定 */
export interface AccessJwtEnv {
  /** Cloudflare Access Application AUD（支援逗號分隔多組；雲端環境必填） */
  CF_ACCESS_AUD?: string;
  /** Cloudflare Access Team Domain（雲端環境必填；強制要求 JWT `iss` 與之一致） */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** 是否於本機開發 Host（localhost / 127.0.0.1 / [::1]）強制啟用 JWT 驗證 */
  ENFORCE_ACCESS_JWT?: string;
}

/** 外部依賴注入介面（主要用於單元測試模擬 fetch 與目前時間） */
export interface AccessJwtDeps {
  /** 自訂 fetch 實作（預設使用全域 fetch） */
  fetcher?: typeof fetch;
  /** 取得目前 Unix 時間戳記（秒）的函式 */
  nowSeconds?: () => number;
}

/** Cloudflare Access 驗證結果聯合型別 */
export type AccessVerifyResult =
  | { ok: true; teamDomain?: string }
  | { ok: false; status: 401 | 503; error: string };

/** 解析後之 JWT Header 與 Payload 結構 */
interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signatureBytes: Uint8Array<ArrayBuffer>;
}

/** JWKS 公鑰項目結構（擴充可選識別欄位，沿用 JsonWebKey 之 kty 定義以相容 Workers 與 DOM 型別） */
interface AccessJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

/** JWKS 記憶體快取項目 */
interface JwksCacheEntry {
  keys: AccessJwk[];
  fetchedAtSeconds: number;
}

/** 本機開發允許略過 Access JWT 之 Hostname 集合 */
const LOCAL_DEV_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** 合法 Cloudflare Access Team Domain 正規表示式 */
const TEAM_DOMAIN_REGEX = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;

/** 不含協定前綴之 Team Domain 格式正規表示式（供 env.CF_ACCESS_TEAM_DOMAIN 前處理） */
const BARE_TEAM_DOMAIN_REGEX = /^[a-z0-9-]+\.cloudflareaccess\.com$/i;

/** Base64URL 合法字元正規表示式 */
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

/** `nbf` 允許之時鐘偏移容忍秒數 */
const CLOCK_SKEW_SECONDS = 60;

/** JWKS 記憶體快取有效期間（秒） */
const JWKS_CACHE_TTL_SECONDS = 600;

/** 依正規化 Team Domain 索引之 JWKS 記憶體快取 */
const jwksCache = new Map<string, JwksCacheEntry>();

/**
 * 清除記憶體中之 Cloudflare Access JWKS 公鑰快取
 */
export function clearAccessJwksCache(): void {
  jwksCache.clear();
}

/**
 * 嚴格檢核並正規化 Cloudflare Access Team Domain
 * 僅接受 `https://<team>.cloudflareaccess.com`（自動去除尾斜線並轉小寫），不合法則回傳 `null`。
 */
export function normalizeTeamDomain(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/\/+$/, '').toLowerCase();
  return TEAM_DOMAIN_REGEX.test(normalized) ? normalized : null;
}

/**
 * 對環境變數 `CF_ACCESS_TEAM_DOMAIN` 進行前處理與正規化
 * 相容不含 `https://` 之 `<team>.cloudflareaccess.com` 寫法，其餘皆交由 `normalizeTeamDomain` 嚴格檢核。
 */
function normalizeConfiguredTeamDomain(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const candidate = BARE_TEAM_DOMAIN_REGEX.test(trimmed) ? `https://${trimmed}` : trimmed;
  return normalizeTeamDomain(candidate);
}

/**
 * 解析並嚴格正規化環境設定中的 `CF_ACCESS_TEAM_DOMAIN`
 * 相容裸網域 `<team>.cloudflareaccess.com` 與 `https://<team>.cloudflareaccess.com`，不合法或空白回傳 `null`。
 */
export function resolveConfiguredTeamDomain(env: AccessJwtEnv): string | null {
  if (typeof env.CF_ACCESS_TEAM_DOMAIN !== 'string') {
    return null;
  }
  return normalizeConfiguredTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
}

/**
 * 解析逗號分隔的 `CF_ACCESS_AUD` 設定，逐項去除空白並過濾空字串
 * 支援同時設定正式環境與 Preview 環境多組 Application AUD。
 */
function parseConfiguredAudList(rawAud: unknown): string[] {
  if (typeof rawAud !== 'string') {
    return [];
  }
  return rawAud
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * 判斷請求目標 Hostname 是否屬於本機開發環境
 */
function isLocalDevelopmentRequest(request: Request): boolean {
  try {
    const hostname = new URL(request.url).hostname.toLowerCase();
    return LOCAL_DEV_HOSTNAMES.has(hostname);
  } catch {
    return false;
  }
}

/**
 * 將無填充 Base64URL 字串解碼為位元組陣列，格式錯誤時回傳 `null`
 */
function decodeBase64UrlToBytes(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!segment || !BASE64URL_REGEX.test(segment) || segment.length % 4 === 1) {
    return null;
  }

  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');

  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * 將 Base64URL 區段解碼為 UTF-8 JSON 物件，若非純物件或解析失敗則回傳 `null`
 */
function decodeBase64UrlJsonObject(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlToBytes(segment);
  if (!bytes) return null;

  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 解析三段式 JWT 字串並驗證各區段格式
 */
function parseJwtToken(rawToken: string): DecodedJwt | null {
  const segments = rawToken.split('.');
  if (segments.length !== 3) return null;

  const [headerSeg, payloadSeg, sigSeg] = segments;
  if (!headerSeg || !payloadSeg || !sigSeg) return null;

  const header = decodeBase64UrlJsonObject(headerSeg);
  const payload = decodeBase64UrlJsonObject(payloadSeg);
  const signatureBytes = decodeBase64UrlToBytes(sigSeg);

  if (!header || !payload || !signatureBytes) {
    return null;
  }

  return {
    header,
    payload,
    signingInput: `${headerSeg}.${payloadSeg}`,
    signatureBytes,
  };
}

/**
 * 自 HTTP 請求之 `Cf-Access-Jwt-Assertion` 標頭安全萃取並驗證正規化後之 Team Domain
 * 僅於登出導向等情境使用，不依賴未驗簽聲明作為授權依據。
 */
export function extractAccessTeamDomainFromRequest(request: Request): string | null {
  const rawToken = request.headers.get('cf-access-jwt-assertion')?.trim() ?? '';
  if (!rawToken) return null;

  const decoded = parseJwtToken(rawToken);
  if (!decoded) return null;

  const iss = decoded.payload.iss;
  return typeof iss === 'string' ? normalizeTeamDomain(iss) : null;
}

/**
 * 檢查 JWT `aud` 宣告是否包含任一預期之 Access Application AUD
 */
function hasMatchingAudience(audClaim: unknown, expectedAudList: readonly string[]): boolean {
  if (typeof audClaim === 'string') {
    return expectedAudList.includes(audClaim);
  }
  if (Array.isArray(audClaim)) {
    return audClaim.some((entry) => typeof entry === 'string' && expectedAudList.includes(entry));
  }
  return false;
}

/**
 * 判斷 JWK 是否為可用於 RS256 簽章驗證之 RSA 公鑰
 */
function isUsableRsaVerifyJwk(jwk: unknown): jwk is AccessJwk {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return false;
  const candidate = jwk as Partial<AccessJwk> & { kty?: unknown };
  if (candidate.kty !== 'RSA') return false;
  if (typeof candidate.n !== 'string' || typeof candidate.e !== 'string') return false;
  if (candidate.use !== undefined && candidate.use !== 'sig') return false;
  if (candidate.alg !== undefined && candidate.alg !== 'RS256') return false;
  return true;
}

/**
 * 從 Cloudflare Access `/cdn-cgi/access/certs` 端點取得 JWKS 並更新記憶體快取
 */
async function fetchAndCacheJwks(
  teamDomain: string,
  fetcher: typeof fetch,
  nowSeconds: number
): Promise<AccessJwk[] | null> {
  const certsUrl = `${teamDomain}/cdn-cgi/access/certs`;
  let response: Response;
  try {
    response = await fetcher(certsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
  } catch {
    return null;
  }

  if (!response.ok) {
    return null;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }

  if (!body || typeof body !== 'object' || !Array.isArray((body as { keys?: unknown }).keys)) {
    return null;
  }

  const keys = (body as { keys: unknown[] }).keys.filter(isUsableRsaVerifyJwk);
  jwksCache.set(teamDomain, { keys, fetchedAtSeconds: nowSeconds });
  return keys;
}

/**
 * 依 `kid` 篩選候選 RSA 公鑰列表
 */
function selectCandidateJwks(keys: AccessJwk[], kid: string | undefined): AccessJwk[] {
  if (kid) {
    return keys.filter((key) => key.kid === kid);
  }
  return keys;
}

/**
 * 使用指定 JWK 清單驗證 RS256 JWT 簽章
 */
async function verifySignatureWithKeys(
  keys: AccessJwk[],
  signingInputBytes: Uint8Array<ArrayBuffer>,
  signatureBytes: Uint8Array<ArrayBuffer>
): Promise<boolean> {
  for (const jwk of keys) {
    try {
      const cryptoKey = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
      const isValid = await crypto.subtle.verify(
        { name: 'RSASSA-PKCS1-v1_5' },
        cryptoKey,
        signatureBytes,
        signingInputBytes
      );
      if (isValid) {
        return true;
      }
    } catch {
      // 單一金鑰格式不相容時繼續嘗試下一把候選金鑰
    }
  }
  return false;
}

/**
 * 執行完整的 RS256 JWKS 簽章驗證（含記憶體快取與未知 `kid` 自動重抓一次）
 */
async function verifyRs256JwtSignature(
  decoded: DecodedJwt,
  teamDomain: string,
  fetcher: typeof fetch,
  nowSeconds: number
): Promise<boolean> {
  const kid =
    typeof decoded.header.kid === 'string' && decoded.header.kid.trim()
      ? decoded.header.kid.trim()
      : undefined;

  const signingInputBytes = new TextEncoder().encode(decoded.signingInput) as Uint8Array<ArrayBuffer>;
  const cached = jwksCache.get(teamDomain);
  const hasFreshCache =
    cached !== undefined && nowSeconds - cached.fetchedAtSeconds < JWKS_CACHE_TTL_SECONDS;

  let keys: AccessJwk[] | null = hasFreshCache ? cached.keys : null;
  let fetchedInThisCall = false;

  if (!keys) {
    keys = await fetchAndCacheJwks(teamDomain, fetcher, nowSeconds);
    fetchedInThisCall = true;
    if (!keys) return false;
  }

  let candidates = selectCandidateJwks(keys, kid);

  // 若使用快取卻查無對應 kid，強制向 certs 端點刷新一次以支援金鑰輪替
  if (candidates.length === 0 && !fetchedInThisCall) {
    const refreshedKeys = await fetchAndCacheJwks(teamDomain, fetcher, nowSeconds);
    fetchedInThisCall = true;
    if (!refreshedKeys) return false;
    candidates = selectCandidateJwks(refreshedKeys, kid);
  }

  if (candidates.length > 0) {
    const verified = await verifySignatureWithKeys(
      candidates,
      signingInputBytes,
      decoded.signatureBytes
    );
    if (verified) return true;
  }

  // 若無 kid 標記且快取公鑰皆未通過，亦允許刷新快取重試一次
  if (!kid && !fetchedInThisCall) {
    const refreshedKeys = await fetchAndCacheJwks(teamDomain, fetcher, nowSeconds);
    if (!refreshedKeys) return false;
    const retryCandidates = selectCandidateJwks(refreshedKeys, undefined);
    if (retryCandidates.length > 0) {
      return verifySignatureWithKeys(retryCandidates, signingInputBytes, decoded.signatureBytes);
    }
  }

  return false;
}

/**
 * 建構標準 401 驗證失敗結果
 */
function unauthorized(error: string): AccessVerifyResult {
  return { ok: false, status: 401, error };
}

/**
 * 建構標準 503 伺服器設定不完整結果（Fail-Closed）
 */
function serviceUnavailable(error: string): AccessVerifyResult {
  return { ok: false, status: 503, error };
}

/**
 * 驗證進入 Worker 的請求是否攜帶合法有效的 Cloudflare Access JWT
 */
export async function verifyCloudflareAccessRequest(
  request: Request,
  env: AccessJwtEnv,
  deps?: AccessJwtDeps
): Promise<AccessVerifyResult> {
  // 只要任一雲端 Access 設定存在，即使為本機 Host 亦停用開發豁免，避免環境設定混用造成繞過
  const hasAnyCloudAccessConfig = Boolean(
    (typeof env.CF_ACCESS_AUD === 'string' && env.CF_ACCESS_AUD.trim()) ||
      (typeof env.CF_ACCESS_TEAM_DOMAIN === 'string' && env.CF_ACCESS_TEAM_DOMAIN.trim())
  );

  if (
    isLocalDevelopmentRequest(request) &&
    !hasAnyCloudAccessConfig &&
    env.ENFORCE_ACCESS_JWT !== 'true'
  ) {
    return { ok: true };
  }

  const expectedAudList = parseConfiguredAudList(env.CF_ACCESS_AUD);
  const expectedTeamDomain = resolveConfiguredTeamDomain(env);
  if (expectedAudList.length === 0 || !expectedTeamDomain) {
    return serviceUnavailable(
      '伺服器尚未完成 Cloudflare Access 驗證設定（CF_ACCESS_AUD / CF_ACCESS_TEAM_DOMAIN），已拒絕存取。'
    );
  }

  const rawToken = request.headers.get('cf-access-jwt-assertion')?.trim() ?? '';
  if (!rawToken) {
    return unauthorized('缺少 Cloudflare Access 驗證憑證');
  }

  const decoded = parseJwtToken(rawToken);
  if (!decoded) {
    return unauthorized('Cloudflare Access 憑證格式無效');
  }

  const { header, payload } = decoded;
  if (header.alg !== 'RS256') {
    return unauthorized('Cloudflare Access 憑證簽章演算法不支援');
  }

  const issTeamDomain = typeof payload.iss === 'string' ? normalizeTeamDomain(payload.iss) : null;
  if (!issTeamDomain) {
    return unauthorized('Cloudflare Access 簽發網域無效');
  }
  if (issTeamDomain !== expectedTeamDomain) {
    return unauthorized('Cloudflare Access Team Domain 不符');
  }

  const nowSeconds = deps?.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSeconds) {
    return unauthorized('Cloudflare Access 憑證已過期或缺少到期時間');
  }

  if (payload.nbf !== undefined) {
    if (
      typeof payload.nbf !== 'number' ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf > nowSeconds + CLOCK_SKEW_SECONDS
    ) {
      return unauthorized('Cloudflare Access 憑證尚未生效');
    }
  }

  if (!hasMatchingAudience(payload.aud, expectedAudList)) {
    return unauthorized('Cloudflare Access 應用程式 AUD 驗證失敗');
  }

  const fetcher = deps?.fetcher ?? fetch;
  // 一律以伺服器端驗證通過之 expectedTeamDomain 抓取 JWKS，根絕跨租戶 JWKS SSRF
  const signatureValid = await verifyRs256JwtSignature(
    decoded,
    expectedTeamDomain,
    fetcher,
    nowSeconds
  );
  if (!signatureValid) {
    return unauthorized('Cloudflare Access 憑證簽章驗證失敗');
  }

  return { ok: true, teamDomain: expectedTeamDomain };
}
