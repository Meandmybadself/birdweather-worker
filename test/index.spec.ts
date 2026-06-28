import {
  createExecutionContext,
  waitOnExecutionContext,
  env,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const ctx = () => createExecutionContext();

function mockUpstream(status = 200, body = { ok: true }) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("birdweather-worker", () => {
  it("serves service info at root", async () => {
    const c = ctx();
    const res = await worker.fetch(new Request("https://x/"), env, c);
    await waitOnExecutionContext(c);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { service: string };
    expect(data.service).toBe("birdweather-worker");
  });

  it("proxies /stats and injects the station token in a header", async () => {
    const spy = mockUpstream();
    const c = ctx();
    const res = await worker.fetch(new Request("https://x/stats?period=day"), env, c);
    await waitOnExecutionContext(c);

    expect(res.status).toBe(200);
    const [calledUrl, init] = spy.mock.calls[0];
    expect(String(calledUrl)).toContain("/stations/test-token/stats");
    expect(String(calledUrl)).toContain("period=day");
    expect((init?.headers as Record<string, string>)["X-Auth-Token"]).toBe("test-token");
  });

  it("never lets a client-supplied token reach upstream", async () => {
    const spy = mockUpstream();
    const c = ctx();
    await worker.fetch(new Request("https://x/species?token=evil&period=week"), env, c);
    await waitOnExecutionContext(c);

    const calledUrl = String(spy.mock.calls[0][0]);
    expect(calledUrl).not.toContain("evil");
    expect(calledUrl).toContain("/stations/test-token/species");
  });

  it("rejects write methods", async () => {
    const c = ctx();
    const res = await worker.fetch(
      new Request("https://x/detections", { method: "POST" }),
      env,
      c,
    );
    await waitOnExecutionContext(c);
    expect(res.status).toBe(405);
  });

  it("404s unknown / non-whitelisted paths (e.g. config)", async () => {
    const c = ctx();
    const res = await worker.fetch(new Request("https://x/config"), env, c);
    await waitOnExecutionContext(c);
    expect(res.status).toBe(404);
  });

  it("supports /detections/{id}", async () => {
    const spy = mockUpstream();
    const c = ctx();
    await worker.fetch(new Request("https://x/detections/12345"), env, c);
    await waitOnExecutionContext(c);
    expect(String(spy.mock.calls[0][0])).toContain("/stations/test-token/detections/12345");
  });

  it("caches a successful response (second hit is a cache HIT)", async () => {
    const spy = mockUpstream();
    const url = "https://x/stats?period=month";

    const c1 = ctx();
    const r1 = await worker.fetch(new Request(url), env, c1);
    await waitOnExecutionContext(c1);
    expect(r1.headers.get("X-Proxy-Cache")).toBe("MISS");

    const c2 = ctx();
    const r2 = await worker.fetch(new Request(url), env, c2);
    await waitOnExecutionContext(c2);
    expect(r2.headers.get("X-Proxy-Cache")).toBe("HIT");

    // Upstream only hit once despite two client requests.
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("sets CORS headers", async () => {
    mockUpstream();
    const c = ctx();
    const res = await worker.fetch(
      new Request("https://x/stats", { headers: { Origin: "https://app.example" } }),
      env,
      c,
    );
    await waitOnExecutionContext(c);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeTruthy();
  });
});
