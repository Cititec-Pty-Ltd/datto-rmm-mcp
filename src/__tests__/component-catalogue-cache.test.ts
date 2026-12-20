/**
 * The component catalogue is read once per credential set and reused for an
 * hour (component-catalogue.ts), instead of on every datto_run_quickjob and
 * every filtered datto_list_components. The SDK client, and so its OAuth
 * token, is reused per credential set too.
 *
 * Same technique as quickjob-payload-shape.test.ts: real tools/call
 * round-trips through the in-process test harness, with only the Datto RMM host
 * stubbed, counting the requests that reach it.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import harness from "./mcp-harness.js";
import {
  COMPONENT_CATALOGUE_TTL_MS,
  MAX_CACHED_CATALOGUES,
  MAX_CATALOGUE_COMPONENTS,
  cachedCatalogueCountForTests,
  credentialCacheKey,
} from "../component-catalogue.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const ENV_A = { DATTO_API_KEY: "key-a", DATTO_API_SECRET: "secret-a" };
const ENV_B = { DATTO_API_KEY: "key-b", DATTO_API_SECRET: "secret-b" };

const PAGE_1_URL = `${DATTO_HOST}/api/v2/account/components`;
const PAGE_2_URL = `${DATTO_HOST}/api/v2/account/components?page=2`;

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

async function call(name: string, args: Record<string, unknown>, env: Record<string, string> = ENV_A) {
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
  const body = (await res.json()) as {
    result?: { content?: { text?: string }[]; isError?: boolean };
  };
  return { isError: Boolean(body.result?.isError), text: body.result?.content?.[0]?.text ?? "" };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface Component {
  uid: string;
  name: string;
  variables?: { name: string; type: string }[];
}

const RESTART: Component = {
  uid: "component-restart",
  name: "Restart Service",
  variables: [{ name: "ServiceName", type: "string" }],
};
const CLEANUP: Component = { uid: "component-cleanup", name: "Disk Cleanup", variables: [] };

/**
 * A stub Datto host serving a two-page catalogue (`pages`, changeable
 * mid-test), one device and the quick job endpoint, and counting requests.
 * `failPage2` makes the second catalogue page fail with a 500 (twice, since
 * the SDK retries a 5xx once).
 */
function stubDatto(state: { pages: [Component[], Component[]]; failPage2?: boolean }) {
  const counts = { token: 0, catalogue: 0, catalogueReads: 0, quickjobs: 0, tokenUsers: [] as string[] };
  globalThis.fetch = vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
      counts.token++;
      counts.tokenUsers.push(new URLSearchParams(String(init?.body)).get("username") ?? "");
      return jsonResponse({ access_token: "fake-token", token_type: "bearer", expires_in: 3600 });
    }
    if (url === PAGE_1_URL) {
      counts.catalogue++;
      counts.catalogueReads++;
      return jsonResponse({
        pageDetails: { nextPageUrl: PAGE_2_URL },
        components: state.pages[0],
      });
    }
    if (url === PAGE_2_URL) {
      counts.catalogue++;
      if (state.failPage2) return jsonResponse({ message: "boom" }, 500);
      return jsonResponse({ pageDetails: { nextPageUrl: null }, components: state.pages[1] });
    }
    if (url === `${DATTO_HOST}/api/v2/device/device-1`) {
      return jsonResponse({ uid: "device-1", siteUid: "site-1" });
    }
    if (url === `${DATTO_HOST}/api/v2/device/device-1/quickjob` && init?.method === "PUT") {
      counts.quickjobs++;
      return jsonResponse({ job: { uid: `job-${counts.quickjobs}`, status: "queued" } });
    }
    throw new Error(`Unstubbed fetch in test: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  return counts;
}

function quickjob(componentUid: string, env?: Record<string, string>, variables?: Record<string, string>) {
  return call(
    "datto_run_quickjob",
    { deviceUid: "device-1", siteUid: "site-1", jobName: "Test job", componentUid, ...(variables ? { variables } : {}) },
    env
  );
}

describe("component catalogue cache", () => {
  it("reads the catalogue once for two quick jobs within the hour; each job still runs", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    const first = await quickjob("component-cleanup");
    const second = await quickjob("component-restart", undefined, { ServiceName: "Spooler" });

    expect(first.isError).toBe(false);
    expect(second.isError).toBe(false);
    expect(counts.catalogueReads).toBe(1);
    expect(counts.catalogue).toBe(2); // the two pages of that one read
    expect(counts.quickjobs).toBe(2); // the run itself is never cached
  });

  it("shares the cache between datto_run_quickjob and a filtered datto_list_components", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    await quickjob("component-cleanup");
    const listed = await call("datto_list_components", { name: "disk" });

    expect(JSON.parse(listed.text).components.map((c: Component) => c.uid)).toEqual(["component-cleanup"]);
    expect(counts.catalogueReads).toBe(1);
  });

  it("reads the catalogue again after the hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    await quickjob("component-cleanup");
    vi.setSystemTime(Date.now() + COMPONENT_CATALOGUE_TTL_MS + 1000);
    await quickjob("component-cleanup");

    expect(counts.catalogueReads).toBe(2);
  });

  it("re-reads once, fresh, when a component was added after the catalogue was cached", async () => {
    const state: { pages: [Component[], Component[]] } = { pages: [[RESTART], []] };
    const counts = stubDatto(state);

    await quickjob("component-restart", undefined, { ServiceName: "Spooler" });
    state.pages = [[RESTART], [CLEANUP]];
    const added = await quickjob("component-cleanup");

    expect(added.isError).toBe(false);
    expect(counts.catalogueReads).toBe(2);
    expect(counts.quickjobs).toBe(2);

    // The fresh read replaced the cache: no further read.
    await quickjob("component-cleanup");
    expect(counts.catalogueReads).toBe(2);
  });

  it("re-reads exactly once on a real miss, then fails as before and runs nothing", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    await quickjob("component-cleanup");
    const missing = await quickjob("component-nope");

    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("No component with UID component-nope");
    expect(counts.catalogueReads).toBe(2);
    expect(counts.quickjobs).toBe(1);
  });

  it("does not re-read on a miss when the catalogue was just read for this call", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    const missing = await quickjob("component-nope");

    expect(missing.isError).toBe(true);
    expect(counts.catalogueReads).toBe(1);
    expect(counts.quickjobs).toBe(0);
  });

  it("re-reads once when a cached component's variables no longer match", async () => {
    const state: { pages: [Component[], Component[]] } = { pages: [[RESTART], [CLEANUP]] };
    const counts = stubDatto(state);

    await quickjob("component-cleanup");
    state.pages = [[RESTART], [{ ...CLEANUP, variables: [{ name: "Drive", type: "string" }] }]];
    const run = await quickjob("component-cleanup", undefined, { Drive: "C" });

    expect(run.isError).toBe(false);
    expect(counts.catalogueReads).toBe(2);
    expect(counts.quickjobs).toBe(2);
  });

  it("re-reads once for a filtered list with no match in the cached copy", async () => {
    const state: { pages: [Component[], Component[]] } = { pages: [[RESTART], []] };
    const counts = stubDatto(state);

    await call("datto_list_components", { name: "restart" });
    state.pages = [[RESTART], [CLEANUP]];
    const listed = await call("datto_list_components", { name: "disk" });

    expect(JSON.parse(listed.text).totalMatched).toBe(1);
    expect(counts.catalogueReads).toBe(2);
  });

  it("never caches a failed read", async () => {
    const state: { pages: [Component[], Component[]]; failPage2?: boolean } = {
      pages: [[RESTART], [CLEANUP]],
      failPage2: true,
    };
    const counts = stubDatto(state);

    const failed = await quickjob("component-cleanup");
    expect(failed.isError).toBe(true);
    expect(counts.quickjobs).toBe(0);

    state.failPage2 = false;
    const ok = await quickjob("component-cleanup");
    expect(ok.isError).toBe(false);
    expect(counts.catalogueReads).toBe(2);

    // Now complete, so the next call is served from the cache.
    await quickjob("component-cleanup");
    expect(counts.catalogueReads).toBe(2);
  });

  it("reads a catalogue over the cap in full, finds components past it, but never caches it", async () => {
    const many: Component[] = Array.from({ length: MAX_CATALOGUE_COMPONENTS }, (_, i) => ({
      uid: `bulk-${i}`,
      name: `Bulk ${i}`,
    }));
    const counts = stubDatto({ pages: [many, [CLEANUP]] });

    const first = await quickjob("component-cleanup");
    const listed = await call("datto_list_components", { name: "disk" });

    expect(first.isError).toBe(false);
    expect(JSON.parse(listed.text).totalMatched).toBe(1);
    expect(counts.catalogueReads).toBe(2);
    expect(cachedCatalogueCountForTests()).toBe(0);
  });

  it("drops expired catalogues and keeps at most MAX_CACHED_CATALOGUES", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    stubDatto({ pages: [[RESTART], [CLEANUP]] });

    for (let i = 0; i < MAX_CACHED_CATALOGUES + 5; i++) {
      await call("datto_list_components", { name: "disk" }, { DATTO_API_KEY: `key-${i}`, DATTO_API_SECRET: "s" });
    }
    expect(cachedCatalogueCountForTests()).toBe(MAX_CACHED_CATALOGUES);

    vi.setSystemTime(Date.now() + COMPONENT_CATALOGUE_TTL_MS + 1000);
    await call("datto_list_components", { name: "disk" }, ENV_A);
    expect(cachedCatalogueCountForTests()).toBe(1);
  });

  it("does not share the catalogue between different credentials", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    await quickjob("component-cleanup", ENV_A);
    await quickjob("component-cleanup", ENV_B);
    await quickjob("component-cleanup", { ...ENV_A, DATTO_API_SECRET: "other-secret" });

    expect(counts.catalogueReads).toBe(3);
  });

  it("shares one read in flight between concurrent calls", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    const [a, b] = await Promise.all([
      call("datto_list_components", { name: "disk" }),
      call("datto_list_components", { name: "restart" }),
    ]);

    expect(a.isError).toBe(false);
    expect(b.isError).toBe(false);
    expect(counts.catalogueReads).toBe(1);
  });
});

describe("SDK client and token reuse", () => {
  it("fetches the OAuth token once across tool calls with the same credentials", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    await call("datto_list_components", {});
    await call("datto_list_components", {});
    await call("datto_list_components", { name: "disk" });

    expect(counts.token).toBe(1);
  });

  it("fetches a separate token for different credentials", async () => {
    const counts = stubDatto({ pages: [[RESTART], [CLEANUP]] });

    await call("datto_list_components", {}, ENV_A);
    await call("datto_list_components", {}, ENV_B);
    await call("datto_list_components", {}, ENV_A);

    expect(counts.tokenUsers).toEqual(["key-a", "key-b"]);
  });
});

describe("credentialCacheKey", () => {
  it("is a hash that never contains the key or secret in clear", () => {
    const key = credentialCacheKey(
      { apiKey: "my-api-key", apiSecretKey: "my-secret", platform: "concord" },
      DATTO_HOST
    );
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain("my-api-key");
    expect(key).not.toContain("my-secret");
  });

  it("differs by key, secret and URL", () => {
    const base = { apiKey: "k", apiSecretKey: "s", platform: "concord" as const };
    const keys = new Set([
      credentialCacheKey(base, DATTO_HOST),
      credentialCacheKey({ ...base, apiKey: "k2" }, DATTO_HOST),
      credentialCacheKey({ ...base, apiSecretKey: "s2" }, DATTO_HOST),
      credentialCacheKey(base, "https://merlot-api.centrastage.net"),
    ]);
    expect(keys.size).toBe(4);
  });
});

describe("direct-call token cache (patches.ts)", () => {
  it("never serves a cached token to a caller with the right key but a wrong secret", async () => {
    const tokenSecrets: string[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
        const form = new URLSearchParams(String(init?.body));
        tokenSecrets.push(form.get("password") ?? "");
        if (form.get("password") !== "token-cache-secret") {
          return jsonResponse({ error: "invalid_grant" }, 401);
        }
        return jsonResponse({ access_token: "real-token", token_type: "bearer", expires_in: 3600 });
      }
      if (url === `${DATTO_HOST}/api/v2/device/device-1/patches`) {
        return jsonResponse({ pageDetails: { nextPageUrl: null }, patches: [] });
      }
      throw new Error(`Unstubbed fetch in test: ${init?.method ?? "GET"} ${url}`);
    }) as typeof fetch;
    // A key no other test uses: this cache is not cleared between tests.
    const env = { DATTO_API_KEY: "token-cache-key", DATTO_API_SECRET: "token-cache-secret" };

    const ok = await call("datto_get_device_patches", { deviceUid: "device-1" }, env);
    const wrong = await call(
      "datto_get_device_patches",
      { deviceUid: "device-1" },
      { ...env, DATTO_API_SECRET: "wrong-secret" }
    );

    expect(ok.isError).toBe(false);
    expect(wrong.isError).toBe(true);
    expect(tokenSecrets).toEqual(["token-cache-secret", "wrong-secret"]);
  });
});
