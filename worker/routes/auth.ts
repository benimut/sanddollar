import { resolveConfiguredTeamDomain } from "../auth/accessJwt";
import { jsonResponse, type Env, type WorkerRoute } from "./types";

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

/**
 * 解析並驗證站內安全重新導向目標 URL，嚴格防範 Open Redirect 與反斜線／控制字元繞過
 */
function resolveSafeInternalRedirectUrl(rawReturnTo: string | null, origin: string): string {
  const fallbackUrl = new URL('/', origin).toString();
  if (!rawReturnTo) {
    return fallbackUrl;
  }

  if (
    !rawReturnTo.startsWith('/') ||
    rawReturnTo.startsWith('//') ||
    rawReturnTo.includes('\\') ||
    CONTROL_CHAR_REGEX.test(rawReturnTo)
  ) {
    return fallbackUrl;
  }

  let decodedReturnTo: string;
  try {
    decodedReturnTo = decodeURIComponent(rawReturnTo);
  } catch {
    return fallbackUrl;
  }

  if (
    decodedReturnTo.startsWith('//') ||
    decodedReturnTo.includes('\\') ||
    CONTROL_CHAR_REGEX.test(decodedReturnTo)
  ) {
    return fallbackUrl;
  }

  try {
    const target = new URL(rawReturnTo, origin);
    if (target.origin !== origin) {
      return fallbackUrl;
    }
    return target.toString();
  } catch {
    return fallbackUrl;
  }
}

function isValidHttpsUrl(raw?: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function detectWorkerEgressTrace(request: Request): Promise<{ colo?: string; loc?: string }> {
  const cf = (request as Request & { cf?: { colo?: string; country?: string } }).cf;
  const fallbackColo = typeof cf?.colo === 'string' ? cf.colo.trim() : '';
  const fallbackLoc = typeof cf?.country === 'string' ? cf.country.trim() : '';

  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(1500)
        : undefined;
    const response = await fetch(
      'https://www.cloudflare.com/cdn-cgi/trace',
      signal ? { signal } : undefined
    );
    if (response.ok) {
      const text = await response.text();
      let colo = '';
      let loc = '';
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('colo=')) {
          colo = line.slice(5).trim();
        } else if (line.startsWith('loc=')) {
          loc = line.slice(4).trim();
        }
      }
      if (colo) {
        const resolvedLoc = loc || fallbackLoc;
        return {
          colo,
          ...(resolvedLoc ? { loc: resolvedLoc } : {}),
        };
      }
    }
  } catch {
    return {
      ...(fallbackColo ? { colo: fallbackColo } : {}),
      ...(fallbackLoc ? { loc: fallbackLoc } : {}),
    };
  }

  return {
    ...(fallbackColo ? { colo: fallbackColo } : {}),
    ...(fallbackLoc ? { loc: fallbackLoc } : {}),
  };
}

/**
 * 處理 AI 認證檢查、動態登出與登入導回端點 (GET /api/auth)
 * 由於位於受 Cloudflare Access 保護之 /api/* 路徑下：
 * - ?check=1：能到達 Worker 即代表已通過 Access 認證，回傳 200 JSON。
 * - ?logout=1：僅依受信任環境變數 `CF_ACCESS_TEAM_DOMAIN` 清除本站 Cookie，302 導向全域登出後返回站內。
 * - 一般瀏覽器導向：完成 Cloudflare Access 驗證後安全導回站內頁面（預設首頁 /）。
 */
async function handleAuthEndpoint(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  if (url.searchParams.get('check') === '1') {
    const aiGatewayEnabled = isValidHttpsUrl(env.GEMINI_API_BASE_URL);
    if (url.searchParams.get('trace') === '1') {
      const trace = await detectWorkerEgressTrace(request);
      return jsonResponse(
        {
          authenticated: true,
          aiGatewayEnabled,
          ...(trace.colo ? { colo: trace.colo } : {}),
          ...(trace.loc ? { loc: trace.loc } : {}),
        },
        200
      );
    }
    return jsonResponse({ authenticated: true, aiGatewayEnabled }, 200);
  }

  const redirectTarget = resolveSafeInternalRedirectUrl(url.searchParams.get('returnTo'), url.origin);

  if (url.searchParams.get('logout') === '1') {
    const teamDomain = resolveConfiguredTeamDomain(env);
    const logoutTarget = teamDomain
      ? `${teamDomain}/cdn-cgi/access/logout?returnTo=${encodeURIComponent(redirectTarget)}`
      : redirectTarget;

    const response = new Response(null, {
      status: 302,
      headers: {
        Location: logoutTarget,
        'Cache-Control': 'no-store',
      },
    });
    // 立即刪除本站之 Access App Cookie（不影響瀏覽器 IndexedDB 本機記帳資料）
    // 於 Response 建立後附加 Set-Cookie，確保跨執行期（Workers / happy-dom）皆保留多筆標頭
    response.headers.append(
      'Set-Cookie',
      'CF_Authorization=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=Lax'
    );
    response.headers.append(
      'Set-Cookie',
      'CF_AppSession=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=Lax'
    );

    return response;
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectTarget,
      'Cache-Control': 'no-store',
    },
  });
}

export const authRoute: WorkerRoute = {
  name: "auth",
  match: (pathname) => pathname === "/api/auth",
  handle: (request, url, _pathname, env) => handleAuthEndpoint(request, url, env),
};
