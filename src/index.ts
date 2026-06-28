/**
 * BirdWeather single-station proxy for Cloudflare Workers.
 *
 * Goals:
 *   - Expose exactly ONE BirdWeather station. The station token is a secret held
 *     by the Worker and injected server-side; clients never see or choose it.
 *   - Read-only. Only safe GET endpoints are whitelisted; writes are rejected.
 *   - Cheap. Responses are served from Cloudflare's edge cache (the free Cache
 *     API) so the Worker rarely has to call BirdWeather, keeping it well within
 *     the free plan.
 */

export interface Env {
  /** Secret. The station token that selects the single exposed station. */
  BIRDWEATHER_STATION_TOKEN: string;

  UPSTREAM_BASE: string;
  CORS_ALLOW_ORIGIN: string;
  CACHE_TTL_DEFAULT: string;
  CACHE_TTL_STATS: string;
  CACHE_TTL_SPECIES: string;
  CACHE_TTL_DETECTIONS: string;
  CACHE_TTL_SOUNDSCAPES: string;
}

/**
 * Whitelist of client-facing routes. Each maps a clean public path onto the
 * upstream `/stations/{token}/...` path. Anything not matched here is a 404, so
 * write endpoints (post detection, upload soundscape, update config) are simply
 * unreachable.
 *
 * `match` returns the upstream sub-path (after `/stations/{token}/`) when the
 * incoming pathname matches, or null otherwise. `ttlKey` selects the cache TTL.
 */
type Route = {
  match: (path: string) => string | null;
  ttlKey: keyof Env;
};

const exact = (publicPath: string, upstreamPath: string): Route["match"] => {
  return (path) => (path === publicPath ? upstreamPath : null);
};

// Matches "/prefix/{id}" where id is a URL-safe segment, mapping to
// "upstreamPrefix/{id}". Used for /detections/:id and /soundscapes/:id.
const withId = (
  publicPrefix: string,
  upstreamPrefix: string,
): Route["match"] => {
  return (path) => {
    if (!path.startsWith(publicPrefix + "/")) return null;
    const id = path.slice(publicPrefix.length + 1);
    if (!id || id.includes("/") || !/^[\w.-]+$/.test(id)) return null;
    return `${upstreamPrefix}/${encodeURIComponent(id)}`;
  };
};

const ROUTES: Route[] = [
  { match: exact("/stats", "stats"), ttlKey: "CACHE_TTL_STATS" },
  { match: exact("/species", "species"), ttlKey: "CACHE_TTL_SPECIES" },
  { match: exact("/detections", "detections"), ttlKey: "CACHE_TTL_DETECTIONS" },
  { match: withId("/detections", "detections"), ttlKey: "CACHE_TTL_DETECTIONS" },
  { match: exact("/soundscapes", "soundscapes"), ttlKey: "CACHE_TTL_SOUNDSCAPES" },
  { match: withId("/soundscapes", "soundscapes"), ttlKey: "CACHE_TTL_SOUNDSCAPES" },
];

// Query params we forward upstream. Keeps cache keys tidy and strips junk like
// an attacker-supplied `token` (the proxy injects its own).
const ALLOWED_PARAMS = new Set([
  "period", "since", "from", "to", "mode", "classification",
  "limit", "page", "cursor", "sort", "order", "speciesId",
  "query", "locale", "behavior", "shortlist", "detections",
]);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = request.headers.get("Origin");
    const corsHeaders = buildCorsHeaders(env, origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = stripTrailingSlash(url.pathname);

    if (path === "" || path === "/") {
      return json(
        {
          service: "birdweather-worker",
          description: "Cached, read-only proxy for a single BirdWeather station.",
          endpoints: [
            "/stats", "/species",
            "/detections", "/detections/{id}",
            "/soundscapes", "/soundscapes/{id}",
            "/health",
          ],
        },
        200,
        corsHeaders,
      );
    }

    if (path === "/health") {
      return json({ ok: true }, 200, corsHeaders);
    }

    // Read-only proxy: reject anything that isn't a plain GET/HEAD.
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "method_not_allowed" }, 405, {
        ...corsHeaders,
        Allow: "GET, HEAD, OPTIONS",
      });
    }

    const route = resolveRoute(path);
    if (!route) {
      return json({ error: "not_found" }, 404, corsHeaders);
    }

    if (!env.BIRDWEATHER_STATION_TOKEN) {
      return json({ error: "station_token_not_configured" }, 500, corsHeaders);
    }

    // Cache key is derived from the client-facing URL (which contains no token),
    // so the secret never lands in the cache key and identical client requests
    // share one cached entry.
    const cacheKey = buildCacheKey(url, route.upstreamSubPath);
    const cache = caches.default;

    const cached = await cache.match(cacheKey);
    if (cached) {
      return withCors(cached, corsHeaders, "HIT");
    }

    const upstreamUrl = buildUpstreamUrl(env, route.upstreamSubPath, url.searchParams);
    const ttl = parseTtl(env, route.ttlKey);

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetch(upstreamUrl, {
        method: "GET",
        headers: {
          // Token injected here, server-side only.
          "X-Auth-Token": env.BIRDWEATHER_STATION_TOKEN,
          Accept: "application/json",
          "User-Agent": "birdweather-worker (Cloudflare Worker proxy)",
        },
        // Let Cloudflare also cache at the fetch layer as a backstop.
        cf: { cacheTtl: ttl, cacheEverything: true },
      });
    } catch {
      return json({ error: "upstream_unreachable" }, 502, corsHeaders);
    }

    // Build a cacheable response. Only cache successful, non-empty bodies.
    const body = await upstreamResponse.arrayBuffer();
    const response = new Response(body, {
      status: upstreamResponse.status,
      headers: {
        "Content-Type":
          upstreamResponse.headers.get("Content-Type") ?? "application/json",
      },
    });

    if (upstreamResponse.ok) {
      response.headers.set("Cache-Control", `public, max-age=${ttl}`);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    } else {
      response.headers.set("Cache-Control", "no-store");
    }

    return withCors(response, corsHeaders, "MISS");
  },
};

/** Resolve a public path to its route + upstream sub-path. */
function resolveRoute(
  path: string,
): { upstreamSubPath: string; ttlKey: keyof Env } | null {
  for (const route of ROUTES) {
    const upstreamSubPath = route.match(path);
    if (upstreamSubPath) return { upstreamSubPath, ttlKey: route.ttlKey };
  }
  return null;
}

function buildUpstreamUrl(
  env: Env,
  upstreamSubPath: string,
  params: URLSearchParams,
): string {
  const base = env.UPSTREAM_BASE.replace(/\/$/, "");
  const token = encodeURIComponent(env.BIRDWEATHER_STATION_TOKEN);
  const upstream = new URL(`${base}/stations/${token}/${upstreamSubPath}`);

  for (const [key, value] of sortedAllowedParams(params)) {
    upstream.searchParams.append(key, value);
  }
  return upstream.toString();
}

/**
 * Cache key from the public URL: path + the whitelisted query params, sorted so
 * that param order doesn't fragment the cache. The token is never included.
 */
function buildCacheKey(url: URL, upstreamSubPath: string): Request {
  const key = new URL(url.origin);
  key.pathname = `/__bw/${upstreamSubPath}`;
  for (const [k, v] of sortedAllowedParams(url.searchParams)) {
    key.searchParams.append(k, v);
  }
  return new Request(key.toString(), { method: "GET" });
}

function sortedAllowedParams(params: URLSearchParams): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [key, value] of params) {
    if (ALLOWED_PARAMS.has(key)) pairs.push([key, value]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return pairs;
}

function parseTtl(env: Env, key: keyof Env): number {
  const raw = env[key] ?? env.CACHE_TTL_DEFAULT;
  const ttl = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(ttl) || ttl <= 0) {
    return Number.parseInt(env.CACHE_TTL_DEFAULT, 10) || 300;
  }
  return ttl;
}

function buildCorsHeaders(env: Env, origin: string | null): Record<string, string> {
  const allow = env.CORS_ALLOW_ORIGIN ?? "*";
  let allowOrigin = "*";
  if (allow !== "*") {
    const allowed = allow.split(",").map((o) => o.trim()).filter(Boolean);
    allowOrigin = origin && allowed.includes(origin) ? origin : allowed[0] ?? "*";
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function withCors(
  response: Response,
  corsHeaders: Record<string, string>,
  cacheStatus: "HIT" | "MISS",
): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(corsHeaders)) out.headers.set(k, v);
  out.headers.set("X-Proxy-Cache", cacheStatus);
  return out;
}

function json(
  data: unknown,
  status: number,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}
