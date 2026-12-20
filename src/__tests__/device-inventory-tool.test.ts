/**
 * datto_list_device_software, datto_list_device_filters and
 * datto_list_devices with filterId: the documented v2 endpoints, paging by
 * nextPageUrl, client-side name matching and input checks. Driven through the
 * in-process test harness with only the Datto RMM host stubbed. All names and ids
 * are made up.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import harness from "./mcp-harness.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const API = `${DATTO_HOST}/api`;
const ENV = { DATTO_API_KEY: "test-key", DATTO_API_SECRET: "test-secret" };

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function call(name: string, args: Record<string, unknown>) {
  return harness.fetch(
    new Request("http://harness.local/mcp", {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    ENV
  );
}

async function body(res: Response) {
  return (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
}

/** Parses a result, unwrapping the <datto-data> boundary when present. */
async function result(res: Response, wrapped: boolean) {
  const b = await body(res);
  expect(b.result?.isError).toBeFalsy();
  const text = b.result?.content?.[0]?.text ?? "";
  if (!wrapped) {
    expect(text.startsWith("<datto-data>")).toBe(false);
    return JSON.parse(text);
  }
  expect(text.startsWith("<datto-data>\n")).toBe(true);
  return JSON.parse(text.slice("<datto-data>\n".length, text.indexOf("\n</datto-data>")));
}

async function errorText(res: Response): Promise<string> {
  const b = await body(res);
  expect(b.result?.isError).toBe(true);
  return b.result?.content?.[0]?.text ?? "";
}

function stubFetch(handler: (url: string) => Response | undefined) {
  const seen: string[] = [];
  globalThis.fetch = vi.fn(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
      return json({ access_token: "fake-token", token_type: "bearer", expires_in: 3600 });
    }
    seen.push(url);
    const stubbed = handler(url);
    if (stubbed) return stubbed;
    throw new Error(`Unstubbed fetch in test: GET ${url}`);
  }) as typeof fetch;
  return seen;
}

function json(b: unknown, status = 200): Response {
  return new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
}

function page(key: string, rows: unknown[], totalCount: number, nextPageUrl: string | null = null) {
  return json({ pageDetails: { count: rows.length, totalCount, prevPageUrl: null, nextPageUrl }, [key]: rows });
}

const DEVICE = "dev-uid-1";
const SW_PATH = `${API}/v2/audit/device/${DEVICE}/software?max=250`;
const SW_PAGE2 = `${API}/v2/audit/device/${DEVICE}/software?max=250&page=1`;

describe("datto_list_device_software", () => {
  const page1 = [
    { name: "Google Chrome", version: "131.0" },
    { name: "7-Zip", version: "24.08" },
  ];
  const page2 = [
    { name: "Microsoft Visual C++ 2022 X64", version: "14.40", extra: "dropped" },
    { name: "Google Update Helper", version: "1.3" },
  ];

  function stubSoftware() {
    return stubFetch((url) => {
      if (url === SW_PATH) return page("software", page1, 4, SW_PAGE2);
      if (url === SW_PAGE2) return page("software", page2, 4);
      return undefined;
    });
  }

  it("follows nextPageUrl, matches the name across every page, and wraps the result", async () => {
    const seen = stubSoftware();
    const out = await result(await call("datto_list_device_software", { deviceUid: DEVICE, name: "google" }), true);
    expect(seen).toEqual([SW_PATH, SW_PAGE2]);
    expect(out).toMatchObject({ deviceUid: DEVICE, totalCount: 4, matched: 2, returned: 2, offset: 0 });
    expect(out.software).toEqual([
      { name: "Google Chrome", version: "131.0" },
      { name: "Google Update Helper", version: "1.3" },
    ]);
    expect(out.nextOffset).toBeUndefined();
  });

  it("without a name, reads only the pages it needs and offers nextOffset", async () => {
    const seen = stubSoftware();
    const out = await result(await call("datto_list_device_software", { deviceUid: DEVICE, max: 1 }), true);
    expect(seen).toEqual([SW_PATH]);
    expect(out.software).toEqual([{ name: "Google Chrome", version: "131.0" }]);
    expect(out.nextOffset).toBe(1);

    const next = await result(await call("datto_list_device_software", { deviceUid: DEVICE, offset: 3, max: 5 }), true);
    expect(next.software).toEqual([{ name: "Google Update Helper", version: "1.3" }]);
    expect(next.nextOffset).toBeUndefined();
  });

  it("encodes the device UID in the path", async () => {
    const seen = stubFetch((url) => (url.includes("/software") ? page("software", [], 0) : undefined));
    await result(await call("datto_list_device_software", { deviceUid: "a/b?c" }), true);
    expect(seen[0]).toBe(`${API}/v2/audit/device/a%2Fb%3Fc/software?max=250`);
  });

  it("refuses a missing deviceUid or a bad max without calling Datto", async () => {
    const seen = stubFetch(() => undefined);
    expect(await errorText(await call("datto_list_device_software", {}))).toContain("deviceUid is required");
    expect(await errorText(await call("datto_list_device_software", { deviceUid: DEVICE, max: 0 }))).toContain("max");
    expect(seen).toEqual([]);
  });

  it("never sends the token to a paging URL on another host", async () => {
    stubFetch((url) => (url === SW_PATH ? page("software", page1, 4, "https://evil.example/api/v2/x") : undefined));
    expect(await errorText(await call("datto_list_device_software", { deviceUid: DEVICE, name: "zzz" }))).toContain(
      "outside the configured platform API"
    );
  });
});

describe("datto_list_device_filters", () => {
  const DEFAULTS = `${API}/v2/filter/default-filters?max=250`;
  const CUSTOM = `${API}/v2/filter/custom-filters?max=250`;
  const SITE = `${API}/v2/site/site-1/filters?max=250`;

  function stubFilters() {
    return stubFetch((url) => {
      if (url === DEFAULTS)
        return page("filters", [{ id: 1, name: "All Windows Servers", type: "rmm_default", dateCreate: "x", description: "" }], 1);
      if (url === CUSTOM)
        return page("filters", [{ id: 50, name: "Low disk servers", type: "custom", description: "C: under 10%", lastUpdated: "2026-11-01T00:00:00Z" }], 1);
      if (url === SITE) return page("filters", [{ id: 900, name: "Head office PCs", type: "site" }], 1);
      return undefined;
    });
  }

  it("lists default and custom filters compactly, unwrapped, and says site filters need siteUid", async () => {
    const seen = stubFilters();
    const out = await result(await call("datto_list_device_filters", {}), false);
    expect(seen).toEqual([DEFAULTS, CUSTOM]);
    expect(out.filters).toEqual([
      { id: 1, name: "All Windows Servers", type: "rmm_default" },
      { id: 50, name: "Low disk servers", description: "C: under 10%", type: "custom", lastUpdated: "2026-11-01T00:00:00Z" },
    ]);
    expect(out.notes).toEqual(["Site filters are listed only when siteUid is given."]);
  });

  it("adds site filters with siteUid and narrows by name", async () => {
    const seen = stubFilters();
    const out = await result(await call("datto_list_device_filters", { siteUid: "site-1", name: "SERVERS" }), false);
    expect(seen).toEqual([DEFAULTS, CUSTOM, SITE]);
    expect(out.filters.map((f: { id: number }) => f.id)).toEqual([1, 50]);
  });

  it("reads only the requested scope", async () => {
    const seen = stubFilters();
    const out = await result(await call("datto_list_device_filters", { scope: "site", siteUid: "site-1" }), false);
    expect(seen).toEqual([SITE]);
    expect(out.filters).toEqual([{ id: 900, name: "Head office PCs", type: "site" }]);
  });

  it("refuses scope site without siteUid, and an unknown scope", async () => {
    const seen = stubFilters();
    expect(await errorText(await call("datto_list_device_filters", { scope: "site" }))).toContain("siteUid is required");
    expect(await errorText(await call("datto_list_device_filters", { scope: "nope" }))).toContain("scope must be one of");
    expect(seen).toEqual([]);
  });
});

describe("datto_list_devices with filterId", () => {
  it("sends filterId to the account device list and stops at max", async () => {
    const first = `${API}/v2/account/devices?filterId=50&max=2`;
    const seen = stubFetch((url) =>
      url === first
        ? page("devices", [{ uid: "d1", hostname: "SRV1" }, { uid: "d2", hostname: "SRV2" }], 3, `${API}/v2/account/devices?filterId=50&max=2&page=1`)
        : undefined
    );
    const out = await result(await call("datto_list_devices", { filterId: 50, max: 2 }), true);
    expect(seen).toEqual([first]);
    expect(out.map((d: { uid: string }) => d.uid)).toEqual(["d1", "d2"]);
  });

  it("uses the site device list when siteUid is given", async () => {
    const first = `${API}/v2/site/site-1/devices?filterId=900&max=50`;
    const seen = stubFetch((url) => (url === first ? page("devices", [{ uid: "d9" }], 1) : undefined));
    const out = await result(await call("datto_list_devices", { filterId: 900, siteUid: "site-1" }), true);
    expect(seen).toEqual([first]);
    expect(out).toEqual([{ uid: "d9" }]);
  });

  it("says so when the page cap stops the read before max", async () => {
    // Every page points at another: the read stops at the 20-page cap.
    stubFetch((url) =>
      url.startsWith(`${API}/v2/account/devices?filterId=7`)
        ? page("devices", Array.from({ length: 250 }, (_, i) => ({ uid: `d${i}` })), 6000, `${API}/v2/account/devices?filterId=7&max=250&n=${Math.random()}`)
        : undefined
    );
    const out = await result(await call("datto_list_devices", { filterId: 7, max: 6000 }), true);
    expect(out.devices).toHaveLength(5000);
    expect(out.notes[0]).toContain("Stopped after 5000 of 6000 matching devices");
  });

  it("refuses a filterId that is not a positive whole number", async () => {
    const seen = stubFetch(() => undefined);
    expect(await errorText(await call("datto_list_devices", { filterId: -1 }))).toContain("filterId must be a positive");
    expect(await errorText(await call("datto_list_devices", { filterId: "50" }))).toContain("filterId must be a positive");
    expect(seen).toEqual([]);
  });
});

describe("tools/list", () => {
  it("lists the new tools as read-only", async () => {
    const res = await harness.fetch(
      new Request("http://harness.local/mcp", {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      ENV
    );
    const b = (await res.json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } };
    for (const name of ["datto_list_device_software", "datto_list_device_filters"]) {
      expect(b.result.tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
  });
});
