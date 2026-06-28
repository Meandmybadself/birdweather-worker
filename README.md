# birdweather-worker

A free, cached, **read-only** [Cloudflare Workers](https://workers.cloudflare.com/)
proxy that exposes exactly **one** [BirdWeather](https://www.birdweather.com/)
station.

## Why

The BirdWeather API requires a station token, and that token can post detections,
upload audio, and change station config. You don't want to hand that token to a
website or app. This Worker keeps the token server-side and exposes only the safe,
read-only endpoints for a single station — with edge caching so it comfortably
fits inside Cloudflare's free plan.

- **One station, no leakage.** The station token is a Worker secret, injected
  server-side. Clients never see it and can't substitute their own.
- **Read-only.** Only safe `GET` endpoints are whitelisted. Posting detections,
  uploading soundscapes, and changing config are unreachable.
- **Cheap.** Responses are served from Cloudflare's free Cache API, so BirdWeather
  is hit rarely. The Workers free plan covers 100k requests/day.

## Endpoints

The proxy presents clean, token-free paths. Each maps to the corresponding
BirdWeather `/stations/{token}/…` endpoint with the token injected.

| Proxy path           | Upstream                              | Cache TTL (default) |
| -------------------- | ------------------------------------- | ------------------- |
| `GET /stats`         | `/stations/{token}/stats`             | 300s                |
| `GET /species`       | `/stations/{token}/species`           | 600s                |
| `GET /detections`    | `/stations/{token}/detections`        | 60s                 |
| `GET /detections/{id}` | `/stations/{token}/detections/{id}` | 60s                 |
| `GET /soundscapes`   | `/stations/{token}/soundscapes`       | 300s                |
| `GET /soundscapes/{id}` | `/stations/{token}/soundscapes/{id}` | 300s              |
| `GET /health`        | —                                     | —                   |
| `GET /`              | service info                          | —                   |

Whitelisted query params are forwarded upstream: `period`, `since`, `from`, `to`,
`mode`, `classification`, `limit`, `page`, `cursor`, `sort`, `order`, `speciesId`,
`query`, `locale`, `behavior`, `shortlist`, `detections`. Anything else (including
a client-supplied `token`) is dropped.

Each response includes `X-Proxy-Cache: HIT|MISS` so you can confirm caching.

## Setup

```bash
npm install
```

### 1. Set the station token (the one station this proxy serves)

Production secret:

```bash
npx wrangler secret put BIRDWEATHER_STATION_TOKEN
```

Local dev:

```bash
cp .dev.vars.example .dev.vars
# edit .dev.vars and paste your station token
```

### 2. Run locally

```bash
npm run dev
# then: curl http://localhost:8787/stats?period=day
```

### 3. Deploy

```bash
npm run deploy
```

The proxy is served at its custom domain, **https://birdweather.benwaldencab.in**
(configured via the `routes` entry in `wrangler.jsonc`). On deploy, Wrangler
creates the proxied DNS record and routes the hostname to the Worker.

> Requires `benwaldencab.in` to be a zone on the same Cloudflare account you
> deploy with. To use a different hostname, edit the `routes` pattern in
> `wrangler.jsonc`. The Worker also remains reachable at its
> `*.workers.dev` URL.

Example: `curl https://birdweather.benwaldencab.in/stats?period=day`

## Configuration

Non-secret settings live in `wrangler.jsonc` under `vars` and can be overridden
without code changes:

- `UPSTREAM_BASE` — BirdWeather API base (default `https://app.birdweather.com/api/v1`).
- `CORS_ALLOW_ORIGIN` — `*`, or a comma-separated allowlist of origins.
- `CACHE_TTL_DEFAULT` and `CACHE_TTL_{STATS,SPECIES,DETECTIONS,SOUNDSCAPES}` —
  per-endpoint edge-cache lifetimes in seconds. Lower = fresher, higher = cheaper.

The only secret is `BIRDWEATHER_STATION_TOKEN`.

## Tests

```bash
npm test          # vitest on the Workers runtime
npm run typecheck
```

Built on Wrangler 4 and the Vitest 4 Workers pool.

## How caching works

On a cache miss the Worker fetches BirdWeather, stores the response in
`caches.default` keyed by the **public** URL (which contains no token), and serves
it. Subsequent identical requests are answered from the edge until the TTL
expires — no upstream call, no token exposure. Query-param order is normalized so
it doesn't fragment the cache.
