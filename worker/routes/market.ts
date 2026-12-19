import { handleMarketRequest } from "../market/handlers";
import { withNoSniffHeader, type WorkerRoute } from "./types";

export const marketRoute: WorkerRoute = {
  name: "market",
  match: (pathname) => pathname.startsWith("/api/market/"),
  handle: async (request, url, normalizedPathname, env) => {
    const marketUrl =
      normalizedPathname === url.pathname
        ? url
        : (() => {
            const normalizedUrl = new URL(url.toString());
            normalizedUrl.pathname = normalizedPathname;
            return normalizedUrl;
          })();
    const marketResponse = await handleMarketRequest(request, env, marketUrl);
    return withNoSniffHeader(marketResponse);
  },
};
