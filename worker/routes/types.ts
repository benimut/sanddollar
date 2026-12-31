import type { D1DatabaseLike } from "../market/d1Store";
import type { KVNamespaceLike } from "../market/kvDirectory";

export interface Env {
  ASSETS: Fetcher;
  /** Cloudflare D1 市場行情資料庫綁定 */
  MARKET_DB?: D1DatabaseLike;
  /** Cloudflare KV 公開代號名稱對照表綁定 */
  MARKET_KV?: KVNamespaceLike;
  /** Cloudflare Access Application AUD（設定後於 /api/* 啟用完整 RS256 JWKS 驗簽） */
  CF_ACCESS_AUD?: string;
  /** Cloudflare Access Team Domain（選填；設定後強制核對 JWT iss） */
  CF_ACCESS_TEAM_DOMAIN?: string;
  ENFORCE_ACCESS_JWT?: string;
  /** 透過 Cloudflare Worker Secret 注入之 Gemini API 金鑰 */
  GEMINI_API_KEY?: string;
  GEMINI_API_BASE_URL?: string;
  CF_AIG_TOKEN?: string;
  DAILY_PARSE_INVOICE_LIMIT?: string;
  /** 透過 Cloudflare Worker Secret 注入之 GitHub Fine-grained PAT（僅需 Issues 讀寫權限） */
  GITHUB_TOKEN?: string;
  /** 目標 GitHub 倉庫擁有者（預設為 benimut） */
  GITHUB_OWNER?: string;
  /** 目標 GitHub 倉庫名稱（預設為 sanddollar） */
  GITHUB_REPO?: string;
}

export interface WorkerRoute {
  name: string;
  match: (normalizedPathname: string) => boolean;
  handle: (request: Request, url: URL, normalizedPathname: string, env: Env) => Response | Promise<Response>;
}

export function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  return new Response(JSON.stringify(payload), {
    status,
    headers,
  });
}

export function withNoSniffHeader(response: Response): Response {
  if (response.headers.get('X-Content-Type-Options') === 'nosniff') {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
