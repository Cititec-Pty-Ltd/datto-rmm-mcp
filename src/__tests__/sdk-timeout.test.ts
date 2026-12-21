/**
 * Request timeouts on calls made through the Datto RMM SDK client.
 *
 * The SDK's fetch carries no AbortSignal, so the server wraps the client
 * (sdk-timeout.ts):
 * - a read that never answers fails with the timeout error and is not sent again;
 * - a read that answers is unchanged;
 * - a paginated read is timed per page, so a long one whose pages each answer
 *   is not cut off, and a page that never answers still fails;
 * - a write that never answers is never sent again and is reported as
 *   "outcome unknown".
 *
 * The Datto host is stubbed; nothing leaves the process. All values are made up.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { DattoRmmClient } from "@wyre-ai/node-datto-rmm";
import harness from "./mcp-harness.js";
import { clearCredentialCachesForTests } from "../component-catalogue.js";
import { DattoRequestTimeoutError } from "../request-timeout.js";
import { withSdkTimeouts } from "../sdk-timeout.js";
import { DattoWriteOutcomeUnknownError } from "../writes.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout.bind(AbortSignal);

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  clearCredentialCachesForTests();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Makes every request timeout fire after `ms` instead of 30 s; returns the spy. */
function shortTimeouts(ms = 20) {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(ms));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A request that never answers. The SDK passes no signal, so nothing can end it. */
const never = () => new Promise<Response>(() => {});

interface Seen {
  method: string;
  url: string;
  signal?: AbortSignal | null;
}

type Answer = (
  method: string,
  url: string
) => Response | undefined | Promise<Response | undefined>;

/** Stubs the Datto host: the token request answers; `answer` decides the rest. */
function stubDatto(answer: Answer): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    seen.push({ method, url, signal: init?.signal });
    if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
      return json({ access_token: "fake-token", expires_in: 3600 });
    }
    return (await answer(method, url)) ?? json({ ok: true });
  }) as typeof fetch;
  return seen;
}

const isToken = (seen: Seen) => seen.url.startsWith(`${DATTO_HOST}/auth/oauth/token`);

interface ToolResult {
  isError?: boolean;
  content?: { text?: string }[];
  structuredContent?: Record<string, unknown>;
}

let keyCounter = 0;

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  keyCounter += 1;
  const res = await harness.fetch(
    new Request("http://harness.local/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    { DATTO_API_KEY: `sdk-timeout-key-${keyCounter}`, DATTO_API_SECRET: "sdk-timeout-secret" }
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: ToolResult }).result;
}

/** A real SDK client, wrapped as the server wraps it. */
function sdkClient(): DattoRmmClient {
  keyCounter += 1;
  return withSdkTimeouts(
    new DattoRmmClient({
      apiKey: `sdk-timeout-key-${keyCounter}`,
      apiSecretKey: "sdk-timeout-secret",
      platform: "concord",
      rateLimit: { maxRetries: 0 },
    })
  );
}

const DEVICE_URL = `${DATTO_HOST}/api/v2/device/device-1`;
const SITES_URL = `${DATTO_HOST}/api/v2/account/sites`;
const page = (n: number) => `${SITES_URL}?page=${n}`;

describe("a read through the SDK", () => {
  it("fails with the timeout error when Datto never answers, and is sent once", async () => {
    shortTimeouts();
    const seen = stubDatto((_method, url) => (url === DEVICE_URL ? never() : undefined));

    const started = Date.now();
    const result = await callTool("datto_get_device", { deviceUid: "device-1" });
    const elapsed = Date.now() - started;
    const message = result.content?.[0]?.text ?? "";

    expect(result.isError).toBe(true);
    expect(message).toMatch(/Datto RMM SDK call devices\.get timed out after 30 s\. Not retried\./);
    expect(message).not.toMatch(/Outcome unknown/);
    // Not a rate limit: nothing tells the caller to try again in N seconds.
    expect(result.structuredContent?.error_type).toBeUndefined();
    // The 20 ms test timeout ended it, not the test runner's own limit.
    expect(elapsed).toBeLessThan(3_000);
    // The SDK's request really had no signal of its own: only the wrapper ended the wait.
    const device = seen.filter((s) => s.url === DEVICE_URL);
    expect(device).toHaveLength(1);
    expect(device[0].signal).toBeUndefined();
    await sleep(60);
    expect(seen.filter((s) => s.url === DEVICE_URL)).toHaveLength(1);
  });

  it("uses the same 30 s limit as the direct calls", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    stubDatto((_method, url) =>
      url === DEVICE_URL ? json({ uid: "device-1", hostname: "WS-01" }) : undefined
    );

    await sdkClient().devices.get("device-1");

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe(30_000);
  });

  it("still returns a normal answer", async () => {
    shortTimeouts(2_000);
    stubDatto((_method, url) =>
      url === DEVICE_URL
        ? json({ uid: "device-1", hostname: "WS-01", siteUid: "site-a", siteName: "Site A" })
        : undefined
    );

    const result = await callTool("datto_get_device", { deviceUid: "device-1" });
    const message = result.content?.[0]?.text ?? "";

    expect(result.isError).toBeFalsy();
    expect(message).toContain("WS-01");
    expect(message).toContain("site-a");
  });

  it("passes the SDK's own errors through unchanged", async () => {
    shortTimeouts(2_000);
    stubDatto((_method, url) => (url === DEVICE_URL ? json({ message: "nope" }, 404) : undefined));

    const error = await sdkClient()
      .devices.get("device-1")
      .catch((e: unknown) => e);

    expect((error as Error).name).toBe("DattoRmmNotFoundError");
  });

  it("times out when the token request never answers", async () => {
    shortTimeouts();
    const seen: Seen[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ method: init?.method ?? "GET", url: String(input) });
      return never();
    }) as typeof fetch;

    await expect(sdkClient().devices.get("device-1")).rejects.toBeInstanceOf(
      DattoRequestTimeoutError
    );
    expect(seen).toHaveLength(1);
    expect(isToken(seen[0])).toBe(true);
  });
});

describe("a paginated read through the SDK", () => {
  /** Three pages of sites; each page answers after `delayMs` unless `hang` names it. */
  function stubSites(delayMs: number, hang?: number): Seen[] {
    return stubDatto(async (_method, url) => {
      const n = url === SITES_URL ? 1 : Number(new URL(url).searchParams.get("page"));
      if (!url.startsWith(SITES_URL)) return undefined;
      if (n === hang) return never();
      await sleep(delayMs);
      return json({
        pageDetails: { nextPageUrl: n < 3 ? page(n + 1) : null },
        sites: [{ uid: `site-${n}`, name: `Site ${n}` }],
      });
    });
  }

  it("is not cut off when every page answers in time, though the whole read takes longer", async () => {
    // Each page takes 200 ms against a 400 ms timeout; the three together take 600 ms.
    shortTimeouts(400);
    const seen = stubSites(200);

    const started = Date.now();
    const result = await callTool("datto_list_sites", {});
    const elapsed = Date.now() - started;
    const message = result.content?.[0]?.text ?? "";

    expect(result.isError).toBeFalsy();
    expect(message).toContain("site-1");
    expect(message).toContain("site-2");
    expect(message).toContain("site-3");
    expect(elapsed).toBeGreaterThanOrEqual(550);
    expect(seen.filter((s) => !isToken(s)).map((s) => s.url)).toEqual([SITES_URL, page(2), page(3)]);
  });

  it("fails with the timeout error when one page never answers, without asking again", async () => {
    shortTimeouts(100);
    const seen = stubSites(0, 2);

    const result = await callTool("datto_list_sites", {});
    const message = result.content?.[0]?.text ?? "";

    expect(result.isError).toBe(true);
    expect(message).toMatch(
      /Datto RMM SDK call account\.sitesAll \(one page\) timed out after 30 s\. Not retried\./
    );
    await sleep(150);
    expect(seen.filter((s) => !isToken(s)).map((s) => s.url)).toEqual([SITES_URL, page(2)]);
  });

  it("times toArray() the same way", async () => {
    shortTimeouts(100);
    stubSites(0);
    expect(await sdkClient().account.sitesAll().toArray()).toHaveLength(3);

    stubSites(0, 3);
    await expect(sdkClient().account.sitesAll().toArray()).rejects.toBeInstanceOf(
      DattoRequestTimeoutError
    );
  });

  it("stops cleanly when the caller has enough items", async () => {
    shortTimeouts(2_000);
    const seen = stubSites(0);

    const result = await callTool("datto_list_sites", { max: 1 });

    expect(result.isError).toBeFalsy();
    expect(seen.filter((s) => !isToken(s)).map((s) => s.url)).toEqual([SITES_URL]);
  });
});

describe("a write through the SDK that times out", () => {
  const RESOLVE_URL = `${DATTO_HOST}/api/v2/alert/alert-1/resolve`;

  it("is not sent again and says the outcome is unknown", async () => {
    shortTimeouts();
    const seen = stubDatto((method) => (method === "POST" ? never() : undefined));

    const error = await sdkClient()
      .alerts.resolve("alert-1")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DattoWriteOutcomeUnknownError);
    const message = (error as Error).message;
    expect(message).toMatch(/Datto RMM SDK call alerts\.resolve timed out after 30 s/);
    expect(message).toMatch(/Outcome unknown/);
    expect(message).toMatch(/Not retried/);
    expect(message).toMatch(/Check the result in Datto RMM before retrying/);
    await sleep(60);
    const writes = seen.filter((s) => !isToken(s));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "POST", url: RESOLVE_URL });
  });

  it("treats a method it does not know as a write", async () => {
    shortTimeouts();
    const calls = vi.fn(() => new Promise<never>(() => {}));
    const client = withSdkTimeouts({ things: { frobnicate: calls } });

    await expect(client.things.frobnicate()).rejects.toBeInstanceOf(DattoWriteOutcomeUnknownError);
    expect(calls).toHaveBeenCalledTimes(1);
  });
});

describe("withSdkTimeouts", () => {
  it("leaves the client's own methods and non-promise results alone", () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    const config = { apiUrl: "https://example.invalid" };
    const client = withSdkTimeouts({
      config,
      getConfig() {
        return this.config;
      },
      things: { count: () => 3 },
    });

    expect(client.getConfig()).toBe(config);
    expect(client.things.count()).toBe(3);
    expect(spy).not.toHaveBeenCalled();
  });

  it("calls each method on its own resource with the caller's arguments", async () => {
    const resource = {
      prefix: "device:",
      async get(uid: string) {
        return `${this.prefix}${uid}`;
      },
    };
    const client = withSdkTimeouts({ devices: resource });

    expect(await client.devices.get("d1")).toBe("device:d1");
    expect(client.devices.get).toBe(client.devices.get);
  });
});
