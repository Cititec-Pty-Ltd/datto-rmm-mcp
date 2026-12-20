/**
 * datto_list_alerts with status "resolved" (alert history) and a deviceUid scope: the documented
 * v2 /alerts/resolved endpoints for the account, a site and a device, the max cap and input checks.
 * Driven through the in-process test harness with only the Datto RMM host stubbed. All ids are made up.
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
  return (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message?: string } };
}

function json(b: unknown, status = 200): Response {
  return new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
}

const alerts = (n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => ({ alertUid: `a-${from + i}`, resolved: true, alertMonitorInfo: { sendsEmails: false } }));

/** Stubs Datto; every /alerts/... path answers `rows` alerts. Returns the paths requested. */
function stub(rows: number) {
  const seen: string[] = [];
  globalThis.fetch = vi.fn(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
      return json({ access_token: "fake-token", token_type: "bearer", expires_in: 3600 });
    }
    seen.push(url.replace(API, "").split("?")[0]);
    if (/\/alerts\/(open|resolved)/.test(url)) {
      return json({ pageDetails: { count: rows, totalCount: rows, prevPageUrl: null, nextPageUrl: null }, alerts: alerts(rows) });
    }
    throw new Error(`Unstubbed fetch in test: GET ${url}`);
  }) as typeof fetch;
  return seen;
}

async function rows(res: Response) {
  const b = await body(res);
  expect(b.result?.isError).toBeFalsy();
  const text = b.result?.content?.[0]?.text ?? "";
  const start = text.indexOf("[");
  return JSON.parse(text.slice(start, text.lastIndexOf("]") + 1));
}

describe("datto_list_alerts: resolved history and device scope", () => {
  it("status resolved for one site uses the site's resolved endpoint", async () => {
    const seen = stub(3);
    const out = await rows(await call("datto_list_alerts", { status: "resolved", siteUid: "site-1" }));
    expect(seen).toEqual(["/v2/site/site-1/alerts/resolved"]);
    expect(out).toHaveLength(3);
  });

  it("status resolved for one device uses the device's resolved endpoint", async () => {
    const seen = stub(2);
    await rows(await call("datto_list_alerts", { status: "resolved", deviceUid: "dev-9" }));
    expect(seen).toEqual(["/v2/device/dev-9/alerts/resolved"]);
  });

  it("a device without status lists its open alerts", async () => {
    const seen = stub(1);
    await rows(await call("datto_list_alerts", { deviceUid: "dev-9" }));
    expect(seen).toEqual(["/v2/device/dev-9/alerts/open"]);
  });

  it("a site without status still lists open alerts, as before", async () => {
    const seen = stub(1);
    await rows(await call("datto_list_alerts", { siteUid: "site-1" }));
    expect(seen).toEqual(["/v2/site/site-1/alerts/open"]);
  });

  it("max is capped at 1000", async () => {
    stub(1500);
    const out = await rows(await call("datto_list_alerts", { status: "resolved", siteUid: "site-1", max: 50000 }));
    expect(out).toHaveLength(1000);
  });

  it("siteUid and deviceUid together, or an unknown status, are refused before any request", async () => {
    const seen = stub(1);
    for (const args of [{ siteUid: "s", deviceUid: "d" }, { siteUid: "s", status: "closed" }]) {
      const b = await body(await call("datto_list_alerts", args));
      const text = b.result?.content?.[0]?.text ?? b.error?.message ?? "";
      expect(b.result?.isError || b.error).toBeTruthy();
      expect(text).toMatch(/not both|status must be/);
    }
    expect(seen).toEqual([]);
  });

  it("the tool advertises status and deviceUid", async () => {
    stub(0);
    const res = await harness.fetch(
      new Request("http://harness.local/mcp", {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      ENV
    );
    type Schema = { properties: Record<string, { type?: string; enum?: string[] }> };
    const list = (await res.json()) as { result: { tools: { name: string; inputSchema: Schema }[] } };
    const tool = list.result.tools.find((t) => t.name === "datto_list_alerts")!;
    expect(tool.inputSchema.properties.status.enum).toEqual(["open", "resolved"]);
    expect(tool.inputSchema.properties.deviceUid.type).toBe("string");
  });
});
