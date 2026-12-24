const GEMINI_INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';

const COLO_TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace';

const COLO_TRACE_TIMEOUT_MS = 2000;

async function lookupEgressColo(): Promise<string> {
  try {
    const res = await fetch(COLO_TRACE_URL, { signal: AbortSignal.timeout(COLO_TRACE_TIMEOUT_MS) });
    const text = await res.text();
    const match = /^colo=(\w+)$/m.exec(text);
    return match ? match[1] : 'unknown';
  } catch {
    return 'unknown';
  }
}

function proxyErrorResponse(message: string, status: number): Response {
  return Response.json({ error: { message } }, { status });
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return proxyErrorResponse('僅接受 POST', 405);
    }

    const apiKey = request.headers.get('x-goog-api-key')?.trim();
    if (!apiKey) {
      return proxyErrorResponse('缺少 x-goog-api-key 標頭', 401);
    }

    const upstream = await fetch(GEMINI_INTERACTIONS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
        'Api-Revision': request.headers.get('Api-Revision') ?? '',
      },
      body: request.body,
    });

    const headers = new Headers(upstream.headers);
    if (!upstream.ok) {
      headers.set('X-Proxy-Colo', await lookupEgressColo());
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
} satisfies ExportedHandler;
