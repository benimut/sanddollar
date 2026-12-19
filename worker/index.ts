import { runMarketCronSync } from "./market/handlers";
import { verifyCloudflareAccessRequest } from "./auth/accessJwt";
import { jsonResponse, type Env, type WorkerRoute } from "./routes/types";
import { authRoute } from "./routes/auth";
import { invoiceRoute } from "./routes/invoice";
import { bugReportRoute } from "./routes/bugReport";
import { marketRoute } from "./routes/market";

export {
  DEFAULT_DAILY_PARSE_INVOICE_LIMIT,
  PARSE_INVOICE_QUOTA_KV_PREFIX,
} from "./routes/invoice";

const API_ROUTES: readonly WorkerRoute[] = [
  authRoute,
  invoiceRoute,
  bugReportRoute,
  marketRoute,
];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // 折疊連續斜線，避免 //api/* 或 /API/* 等變形路徑繞過閘門並穿透至靜態資源
    const normalizedPathname = url.pathname.replace(/\/{2,}/g, "/");
    const isApiNamespace = /^\/api(?:\/|$)/i.test(normalizedPathname);

    // 所有 /api 命名空間請求皆須先通過 Cloudflare Access JWT 縱深防禦（GET /api/auth?logout=1 例外以確保能清除 Cookie）
    if (isApiNamespace) {
      const isAuthLogout =
        request.method === "GET" &&
        normalizedPathname === "/api/auth" &&
        url.searchParams.get("logout") === "1";

      if (!isAuthLogout) {
        const authResult = await verifyCloudflareAccessRequest(request, env);
        if (!authResult.ok) {
          return jsonResponse({ error: authResult.error }, authResult.status);
        }
      }
    }

    for (const route of API_ROUTES) {
      if (route.match(normalizedPathname)) {
        return route.handle(request, url, normalizedPathname, env);
      }
    }

    if (isApiNamespace) {
      return jsonResponse({ error: "找不到對應的 API 路徑" }, 404);
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(runMarketCronSync(controller.cron, env));
  },
};
