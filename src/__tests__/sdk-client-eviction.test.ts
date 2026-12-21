/**
 * A timed-out call through the SDK client drops that client from the cache.
 *
 * The SDK shares one token request between every call on a client. When that
 * request never answers, each later call on the same client waits on it and
 * times out as well. So a timeout retires the client (sdk-timeout.ts,
 * createClient in mcp-server.ts):
 * - the call that timed out still fails with the same error, and is not sent again;
 * - the next tool call builds a new client, with its own token request, and works;
 * - an ordinary API error (404, 429, a refused sign-in) retires nothing;
 * - calls that time out together cause one new client and one new token
 *   request, and a late timeout on the old client leaves the new one alone.
 *
 * The Datto host is stubbed; nothing leaves the process. All values are made up.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import harness from "./mcp-harness.js";
import {
  cachedClientCountForTests,
  clearCredentialCachesForTests,
} from "../component-catalogue.js";
import { DattoRequestTimeoutError } from "../request-timeout.js";
import { withSdkTimeouts } from "../sdk-timeout.js";
import { DattoWriteOutcomeUnknownError } from "../writes.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const TOKEN_URL = `${DATTO_HOST}/auth/oauth/token`;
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

/** Makes every request timeout fire after `ms` instead of 30 s. */
function shortTimeouts(ms: number) {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(ms));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A request that never answers. The SDK passes no signal, so nothing can end it. */
const never = () => new Promise<Response>(() => {});

const DEVICE = { uid: "device-1", hostname: "WS-01", siteUid: "site-a", siteName: "Site A" };

interface Stub {
  /** How many token requests reached the stubbed host. */
  tokenRequests: () => number;
  /** How many other requests did. */
  apiRequests: () => number;
}

/**
 * Stubs the Datto host. `token(n)` answers the n-th token request (1-based);
 * `api(url)` answers everything else. Either may return undefined for the
 * usual good answer.
 */
function stubDatto(options: {
  token?: (n: number) => Response | Promise<Response> | undefined;
  api?: (url: string) => Response | Promise<Response> | undefined;
}): Stub {
  let tokens = 0;
  let others = 0;
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith(TOKEN_URL)) {
      tokens += 1;
      return (
        (await options.token?.(tokens)) ??
        json({ access_token: `fake-token-${tokens}`, token_type: "bearer", expires_in: 3600 })
      );
    }
    others += 1;
    return (await options.api?.(url)) ?? json(DEVICE);
  }) as typeof fetch;
  return { tokenRequests: () => tokens, apiRequests: () => others };
}

/** The first token request never answers; every later one does. */
const firstTokenHangs = (n: number) => (n === 1 ? never() : undefined);

interface ToolResult {
  isError?: boolean;
  content?: { text?: string }[];
}

let envCounter = 0;

/** A credential set no other test has used, so each test starts with no cached client. */
function freshEnv(): Record<string, string> {
  envCounter += 1;
  return { DATTO_API_KEY: `evict-key-${envCounter}`, DATTO_API_SECRET: "evict-secret" };
}

async function callTool(
  env: Record<string, string>,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string }> {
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
    env
  );
  expect(res.status).toBe(200);
  const result = ((await res.json()) as { result: ToolResult }).result;
  return { isError: Boolean(result.isError), text: result.content?.[0]?.text ?? "" };
}

const getDevice = (env: Record<string, string>) =>
  callTool(env, "datto_get_device", { deviceUid: "device-1" });

const TIMED_OUT = /Datto RMM SDK call devices\.get timed out after 30 s\. Not retried\./;

describe("a token request that never answers", () => {
  it("fails the first tool call, and the next one works on a new client", async () => {
    const TIMEOUT_MS = 300;
    shortTimeouts(TIMEOUT_MS);
    const stub = stubDatto({ token: firstTokenHangs });
    const env = freshEnv();

    const first = await getDevice(env);
    expect(first.isError).toBe(true);
    expect(first.text).toMatch(TIMED_OUT);
    // The hung token request was not sent again, and the device was never asked for.
    expect(stub.tokenRequests()).toBe(1);
    expect(stub.apiRequests()).toBe(0);

    const started = Date.now();
    const second = await getDevice(env);
    const elapsed = Date.now() - started;

    // Without the eviction this call waits on the first client's hung token
    // request and times out as well.
    expect(second.isError).toBe(false);
    expect(second.text).toContain("WS-01");
    expect(elapsed).toBeLessThan(TIMEOUT_MS);
    expect(stub.tokenRequests()).toBe(2);
    expect(stub.apiRequests()).toBe(1);

    // The new client is cached like the first was: no third token request.
    expect((await getDevice(env)).isError).toBe(false);
    expect(stub.tokenRequests()).toBe(2);
  });

  it("gives calls that time out together one new client and one new token request", async () => {
    shortTimeouts(200);
    const stub = stubDatto({ token: firstTokenHangs });
    const env = freshEnv();

    const timedOut = await Promise.all([1, 2, 3, 4, 5].map(() => getDevice(env)));
    for (const result of timedOut) {
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(TIMED_OUT);
    }
    // All five shared the one hung token request; none asked again.
    expect(stub.tokenRequests()).toBe(1);
    expect(cachedClientCountForTests()).toBe(0);

    const next = await Promise.all([1, 2, 3, 4, 5].map(() => getDevice(env)));
    for (const result of next) expect(result.isError).toBe(false);
    // Five calls, one new client, one new token request.
    expect(stub.tokenRequests()).toBe(2);
    expect(cachedClientCountForTests()).toBe(1);
  });

  it("does not drop the new client when a late call on the old one times out", async () => {
    shortTimeouts(300);
    const stub = stubDatto({ token: firstTokenHangs });
    const env = freshEnv();

    const early = getDevice(env);
    await sleep(150);
    // Starts on the same (first) client, so it times out about 150 ms after `early`.
    const late = getDevice(env);

    expect((await early).isError).toBe(true);
    // `early` dropped the first client; this call builds the second.
    expect((await getDevice(env)).isError).toBe(false);
    expect(stub.tokenRequests()).toBe(2);

    expect((await late).text).toMatch(TIMED_OUT);
    // The second client is still the cached one: no new token request.
    expect(cachedClientCountForTests()).toBe(1);
    expect((await getDevice(env)).isError).toBe(false);
    expect(stub.tokenRequests()).toBe(2);
  });
});

describe("an ordinary API error", () => {
  it.each([
    ["404", () => json({ message: "nope" }, 404), /404/],
    ["429", () => json({ message: "slow down" }, 429), /429/],
    ["403", () => json({ message: "no access" }, 403), /403/],
  ])("%s keeps the cached client and its token", async (_name, answer, expected) => {
    shortTimeouts(2_000);
    let fail = true;
    const stub = stubDatto({ api: () => (fail ? answer() : undefined) });
    const env = freshEnv();

    const failed = await getDevice(env);
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(expected);
    expect(failed.text).not.toMatch(/timed out/);
    expect(cachedClientCountForTests()).toBe(1);

    fail = false;
    expect((await getDevice(env)).isError).toBe(false);
    // Same client, same token.
    expect(stub.tokenRequests()).toBe(1);
  });

  it("a refused sign-in does not count as a timeout", async () => {
    shortTimeouts(2_000);
    const onTimeout = vi.fn();
    stubDatto({ token: () => json({ error: "invalid_grant" }, 400) });
    const { DattoRmmClient } = await import("@wyre-ai/node-datto-rmm");
    const client = withSdkTimeouts(
      new DattoRmmClient({
        apiKey: "evict-refused-key",
        apiSecretKey: "evict-secret",
        platform: "concord",
        rateLimit: { maxRetries: 0 },
      }),
      onTimeout
    );

    const error = await client.devices.get("device-1").catch((e: unknown) => e);

    expect((error as Error).name).toBe("DattoRmmAuthenticationError");
    expect(onTimeout).not.toHaveBeenCalled();
  });
});

describe("withSdkTimeouts onTimeout", () => {
  const hang = () => new Promise<never>(() => {});

  it("is called once for a timed-out read, which fails as before", async () => {
    shortTimeouts(20);
    const onTimeout = vi.fn();
    const client = withSdkTimeouts({ devices: { get: hang } }, onTimeout);

    const error = await client.devices.get().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DattoRequestTimeoutError);
    expect((error as Error).message).toMatch(TIMED_OUT);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("is called once for a timed-out write, which still reports an unknown outcome", async () => {
    shortTimeouts(20);
    const onTimeout = vi.fn();
    const resolve = vi.fn(hang);
    const client = withSdkTimeouts({ alerts: { resolve } }, onTimeout);

    const error = await client.alerts.resolve().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DattoWriteOutcomeUnknownError);
    expect((error as Error).message).toMatch(/Outcome unknown/);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    await sleep(40);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("is called for a page that never answers", async () => {
    shortTimeouts(20);
    const onTimeout = vi.fn();
    const pages = {
      [Symbol.asyncIterator]: () => ({ next: hang }),
    };
    const client = withSdkTimeouts({ account: { sitesAll: () => pages } }, onTimeout);

    const iterator = client.account.sitesAll()[Symbol.asyncIterator]();
    const error = await iterator.next().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DattoRequestTimeoutError);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("is not called for an answer or for an error the call itself throws", async () => {
    shortTimeouts(2_000);
    const onTimeout = vi.fn();
    const failure = new Error("Resource not found (404)");
    const client = withSdkTimeouts(
      { devices: { get: async () => DEVICE, missing: async () => Promise.reject(failure) } },
      onTimeout
    );

    expect(await client.devices.get()).toBe(DEVICE);
    await expect(client.devices.missing()).rejects.toBe(failure);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("still reports the timeout when the callback throws", async () => {
    shortTimeouts(20);
    const client = withSdkTimeouts({ devices: { get: hang } }, () => {
      throw new Error("callback failed");
    });

    await expect(client.devices.get()).rejects.toBeInstanceOf(DattoRequestTimeoutError);
  });
});

describe("datto_list_device_jobs after a result lookup times out", () => {
  const DEVICE_UID = "76a3ba3b-0000-4000-8000-000000000001";
  const JOB_A = "dd3c5669-0000-4000-8000-00000000000a";
  const JOB_B = "2e1101e5-0000-4000-8000-00000000000b";
  const RUN_S = 1794174300;

  function activity(jobUid: string, jobName: string, dateS: number) {
    return {
      id: `${dateS}`,
      entity: "DEVICE",
      category: "job",
      action: "deployment",
      date: dateS + 0.24,
      hostname: "CWS0001",
      user: null,
      details: JSON.stringify({
        "device.hostname": "CWS0001",
        "device.uid": DEVICE_UID,
        entity: "device",
        "event.action": "deployment",
        "event.category": "job",
        "job.name": jobName,
        "job.status": "scheduled",
        "job.uid": jobUid,
      }),
      hasStdOut: false,
      hasStdErr: false,
    };
  }

  it("reads the next job's result through the new client", async () => {
    shortTimeouts(300);
    const resultCalls: string[] = [];
    // Token request 1 is the direct activity-log read's own (patches.ts), 2 is
    // the SDK client's first, which never answers, 3 is the new SDK client's.
    const stub = stubDatto({
      token: (n) => (n === 2 ? never() : undefined),
      api: (url) => {
        if (url.startsWith(`${DATTO_HOST}/api/v2/activity-logs?`)) {
          return json({
            pageDetails: { nextPageUrl: null },
            activities: [
              activity(JOB_A, "Job A", RUN_S),
              activity(JOB_B, "Job B", RUN_S - 3600),
            ],
          });
        }
        const match = /\/job\/([^/]+)\/results\//.exec(url);
        if (!match) return undefined;
        resultCalls.push(match[1]);
        return json({
          jobUid: match[1],
          deviceUid: DEVICE_UID,
          ranOn: (match[1] === JOB_A ? RUN_S : RUN_S - 3600) * 1000,
          jobDeploymentStatus: "Success",
          componentResults: [],
        });
      },
    });

    const res = await callTool(freshEnv(), "datto_list_device_jobs", { deviceUid: DEVICE_UID });

    expect(res.isError).toBe(false);
    // One lookup timed out and is reported as failed; the other was answered,
    // so it did not wait on the first client's hung token request.
    expect(res.text.match(/timed out after 30 s/g)).toHaveLength(1);
    expect(resultCalls).toHaveLength(1);
    expect(stub.tokenRequests()).toBe(3);
  });
});
