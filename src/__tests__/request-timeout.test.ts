/**
 * Request timeouts on this server's direct (non-SDK) Datto RMM calls.
 *
 * - Every direct fetch carries a 30 s AbortSignal.timeout.
 * - A timed-out read fails with a clear error and is not sent again.
 * - A timed-out write is never sent again and is reported as "outcome
 *   unknown": for a quick job, check the job in Datto RMM before retrying.
 *
 * The Datto host is stubbed; nothing leaves the process. All values are made up.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import harness from "./mcp-harness.js";
import { dattoApiGet, getAccessToken } from "../patches.js";
import { dattoApiWrite, DattoWriteOutcomeUnknownError } from "../writes.js";
import { DATTO_REQUEST_TIMEOUT_MS, DattoRequestTimeoutError } from "../request-timeout.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout.bind(AbortSignal);

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function timeoutError(): DOMException {
  return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

/** A fetch that never answers; it rejects only when its signal aborts, as real fetch does. */
function never(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return; // no timeout: the test itself would hang and fail
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Makes every request timeout fire after 20 ms instead of 30 s; returns the spy. */
function shortTimeouts() {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
}

interface Seen {
  method: string;
  url: string;
  signal?: AbortSignal | null;
}

/**
 * Stubs the Datto host. The token request and reads answer normally unless
 * `hang` says otherwise for that request; `hang` returning true means "never
 * answer".
 */
function stubDatto(hang: (method: string, url: string) => boolean = () => false): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    seen.push({ method, url, signal: init?.signal });
    if (hang(method, url)) return never(init);
    if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
      return json({ access_token: "fake-token", expires_in: 3600 });
    }
    if (url === `${DATTO_HOST}/api/v2/account/components`) {
      return json({
        pageDetails: { nextPageUrl: null },
        components: [{ uid: "comp-novars", name: "Flush DNS", variables: [] }],
      });
    }
    if (url === `${DATTO_HOST}/api/v2/device/device-1`) {
      return json({ uid: "device-1", hostname: "WS-01", siteUid: "site-a", siteName: "Site A" });
    }
    return json({ ok: true });
  }) as typeof fetch;
  return seen;
}

const isToken = (url: string) => url.startsWith(`${DATTO_HOST}/auth/oauth/token`);

describe("every direct Datto request has a timeout", () => {
  it("uses 30 s", () => {
    expect(DATTO_REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  it("passes a 30 s timeout signal on the token request, a read and a write", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    const seen = stubDatto();
    const creds = { apiKey: "timeout-key-1", apiSecretKey: "s", platform: "concord" as const };

    await dattoApiGet(creds, "/v2/x");
    await dattoApiWrite(creds, "POST", "/v2/alert/alert-1/resolve");

    expect(seen.map((s) => s.method)).toEqual(["POST", "GET", "POST"]);
    for (const request of seen) {
      expect(request.signal, `${request.method} ${request.url}`).toBeInstanceOf(AbortSignal);
    }
    expect(spy).toHaveBeenCalledTimes(3);
    for (const call of spy.mock.calls) expect(call[0]).toBe(30_000);
  });

  it("also times the retry after a 401", async () => {
    const seen: Seen[] = [];
    let gets = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ method: init?.method ?? "GET", url, signal: init?.signal });
      if (isToken(url)) return json({ access_token: `token-${seen.length}`, expires_in: 3600 });
      return ++gets === 1 ? json({}, 401) : json({ ok: true });
    }) as typeof fetch;

    await dattoApiGet({ apiKey: "timeout-key-2", apiSecretKey: "s", platform: "concord" }, "/v2/x");

    expect(seen).toHaveLength(4); // token, GET (401), token, GET
    for (const request of seen) expect(request.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("a timed-out read", () => {
  it("fails with DattoRequestTimeoutError and is not sent again", async () => {
    shortTimeouts();
    const seen = stubDatto((method, url) => method === "GET" && !isToken(url));
    const creds = { apiKey: "timeout-key-3", apiSecretKey: "s", platform: "concord" as const };

    const error = await dattoApiGet(creds, "/v2/device/device-1/patches").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DattoRequestTimeoutError);
    expect((error as Error).message).toBe(
      "Datto RMM GET /api/v2/device/device-1/patches timed out after 30 s. Not retried."
    );
    expect(seen.filter((s) => s.method === "GET")).toHaveLength(1);
  });

  it("reports a token request that times out as such", async () => {
    shortTimeouts();
    const seen = stubDatto((_method, url) => isToken(url));
    const creds = { apiKey: "timeout-key-4", apiSecretKey: "s", platform: "concord" as const };

    const error = await getAccessToken(creds).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DattoRequestTimeoutError);
    expect((error as Error).message).toContain("/auth/oauth/token");
    expect(seen).toHaveLength(1);
  });

  it("covers a response whose body never finishes", async () => {
    shortTimeouts();
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (isToken(url)) return json({ access_token: "fake-token", expires_in: 3600 });
      const signal = init?.signal as AbortSignal;
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      });
      return new Response(stalled, { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    await expect(
      dattoApiGet({ apiKey: "timeout-key-5", apiSecretKey: "s", platform: "concord" }, "/v2/x")
    ).rejects.toBeInstanceOf(DattoRequestTimeoutError);
  });
});

describe("a timed-out write", () => {
  it("is not sent again and says the outcome is unknown", async () => {
    shortTimeouts();
    const seen = stubDatto((method, url) => method === "PUT" && url.endsWith("/site/site-b"));
    const creds = { apiKey: "timeout-key-6", apiSecretKey: "s", platform: "concord" as const };

    const error = await dattoApiWrite(creds, "PUT", "/v2/device/device-1/site/site-b").catch(
      (e: unknown) => e
    );

    expect(error).toBeInstanceOf(DattoWriteOutcomeUnknownError);
    expect((error as Error).message).toMatch(/timed out after 30 s/);
    expect((error as Error).message).toMatch(/Outcome unknown/);
    expect((error as Error).message).toMatch(/Not retried/);
    expect((error as Error).message).toMatch(/Check the result in Datto RMM before retrying/);
    expect(seen.filter((s) => s.method === "PUT")).toHaveLength(1);
  });

  it("does not claim an unknown outcome when only the token request timed out", async () => {
    shortTimeouts();
    const seen = stubDatto((_method, url) => isToken(url));
    const creds = { apiKey: "timeout-key-7", apiSecretKey: "s", platform: "concord" as const };

    const error = await dattoApiWrite(creds, "PUT", "/v2/device/device-1/quickjob", {}).catch(
      (e: unknown) => e
    );

    expect(error).toBeInstanceOf(DattoRequestTimeoutError);
    expect(seen.filter((s) => s.method === "PUT")).toHaveLength(0);
  });

  it("leaves other network errors as they were", async () => {
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (isToken(url)) return json({ access_token: "fake-token", expires_in: 3600 });
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    await expect(
      dattoApiWrite({ apiKey: "timeout-key-8", apiSecretKey: "s", platform: "concord" }, "POST", "/v2/x")
    ).rejects.toThrow(TypeError);
  });
});

describe("datto_run_quickjob when the quick-job request times out", () => {
  interface ToolResult {
    isError?: boolean;
    content?: { text?: string }[];
    structuredContent?: Record<string, unknown>;
  }

  async function runQuickJob(): Promise<ToolResult> {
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
          params: {
            name: "datto_run_quickjob",
            arguments: {
              deviceUid: "device-1",
              siteUid: "site-a",
              jobName: "Flush DNS",
              componentUid: "comp-novars",
            },
          },
        }),
      }),
      { DATTO_API_KEY: "timeout-tool-key", DATTO_API_SECRET: "timeout-tool-secret" }
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: ToolResult }).result;
  }

  it("reports outcome unknown, says to check the job first, and sends the job once", async () => {
    const seen: Seen[] = [];
    const answer = stubDatto();
    const stubbed = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if ((init?.method ?? "GET") === "PUT") {
        seen.push({ method: "PUT", url, signal: init?.signal });
        throw timeoutError();
      }
      return stubbed(input, init);
    }) as typeof fetch;

    const result = await runQuickJob();
    const message = result.content?.[0]?.text ?? "";

    expect(result.isError).toBe(true);
    expect(message).toMatch(/Outcome unknown/);
    expect(message).toMatch(/Check the job in Datto RMM/);
    expect(message).toMatch(/before retrying/);
    expect(message).toMatch(/Not retried/);
    // Not a rate limit: nothing tells the caller to try again in N seconds.
    expect(result.structuredContent?.error_type).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`${DATTO_HOST}/api/v2/device/device-1/quickjob`);
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
    expect(answer.length).toBeGreaterThan(0);
  });
});
