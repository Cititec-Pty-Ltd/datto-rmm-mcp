/**
 * DATTO_QUICKJOB_ALLOWED_COMPONENTS: the optional allow-list of components
 * datto_run_quickjob may run.
 *
 * - Not set (or blank): unchanged, any catalogue component runs.
 * - Set: a component not on the list is refused before any request goes to
 *   Datto, with an error that names the setting but not the allowed UIDs.
 *
 * Real tools/call round-trips through the in-process test harness, only the
 * Datto host stubbed. All UIDs and values are made up.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import harness from "./mcp-harness.js";
import {
  quickJobAllowedComponents,
  requireAllowedQuickJobComponent,
  WriteValidationError,
} from "../writes.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const ENV = { DATTO_API_KEY: "allowlist-test-key", DATTO_API_SECRET: "allowlist-test-secret" };
const VAR = "DATTO_QUICKJOB_ALLOWED_COMPONENTS";

const ALLOWED_UID = "0a1b2c3d-1111-4222-8333-444455556666";
const OTHER_UID = "0a1b2c3d-9999-4888-8777-666655554444";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
});

interface ToolResult {
  isError?: boolean;
  content?: { text?: string }[];
}

async function runQuickJob(componentUid: string): Promise<ToolResult> {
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
          arguments: { deviceUid: "device-1", siteUid: "site-a", jobName: "Flush DNS", componentUid },
        },
      }),
    }),
    ENV
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: ToolResult }).result;
}

function text(result: ToolResult): string {
  return result.content?.[0]?.text ?? "";
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Stubs the Datto host: token, a two-component catalogue and device-1. Counts every request. */
function stubDatto(): { requests: () => number; writes: string[] } {
  const writes: string[] = [];
  const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
      return json({ access_token: "fake-token", expires_in: 3600 });
    }
    if (method === "GET") {
      if (url === `${DATTO_HOST}/api/v2/account/components`) {
        return json({
          pageDetails: { nextPageUrl: null },
          components: [
            { uid: ALLOWED_UID, name: "Flush DNS", variables: [] },
            { uid: OTHER_UID, name: "Restart Service", variables: [] },
          ],
        });
      }
      if (url === `${DATTO_HOST}/api/v2/device/device-1`) {
        return json({ uid: "device-1", hostname: "WS-01", siteUid: "site-a", siteName: "Site A" });
      }
      return json({ message: "not found" }, 404);
    }
    writes.push(`${method} ${url}`);
    return json({ job: { uid: "job-1", status: "active" } });
  });
  globalThis.fetch = mock as typeof fetch;
  return { requests: () => mock.mock.calls.length, writes };
}

describe("datto_run_quickjob component allow-list", () => {
  it("runs any catalogue component when the allow-list is not set", async () => {
    const datto = stubDatto();
    const result = await runQuickJob(OTHER_UID);
    expect(result.isError).toBeFalsy();
    expect(datto.writes).toEqual([`PUT ${DATTO_HOST}/api/v2/device/device-1/quickjob`]);
  });

  it("treats a blank value as not set", async () => {
    vi.stubEnv(VAR, "   ");
    const datto = stubDatto();
    const result = await runQuickJob(OTHER_UID);
    expect(result.isError).toBeFalsy();
    expect(datto.writes).toHaveLength(1);
  });

  it("runs a component that is on the list", async () => {
    vi.stubEnv(VAR, `0a1b2c3d-0000-4000-8000-000000000000, ${ALLOWED_UID}`);
    const datto = stubDatto();
    const result = await runQuickJob(ALLOWED_UID);
    expect(result.isError).toBeFalsy();
    expect(datto.writes).toHaveLength(1);
  });

  it("refuses a component that is not on the list before any request is sent", async () => {
    vi.stubEnv(VAR, ALLOWED_UID);
    const datto = stubDatto();
    const result = await runQuickJob(OTHER_UID);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(VAR);
    expect(text(result)).toContain(OTHER_UID);
    expect(text(result)).toMatch(/Nothing was run/);
    // Not even a token or catalogue request.
    expect(datto.requests()).toBe(0);
  });

  it("does not list the allowed UIDs in the refusal", async () => {
    vi.stubEnv(VAR, ALLOWED_UID);
    stubDatto();
    const result = await runQuickJob(OTHER_UID);
    expect(text(result)).not.toContain(ALLOWED_UID);
  });

  it("refuses every component when the list has no usable UID", async () => {
    vi.stubEnv(VAR, "none");
    const datto = stubDatto();
    const result = await runQuickJob(ALLOWED_UID);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(VAR);
    expect(datto.requests()).toBe(0);
  });
});

describe("quickJobAllowedComponents", () => {
  it("is undefined when the variable is unset or blank", () => {
    expect(quickJobAllowedComponents({})).toBeUndefined();
    expect(quickJobAllowedComponents({ [VAR]: "" })).toBeUndefined();
    expect(quickJobAllowedComponents({ [VAR]: " \t" })).toBeUndefined();
  });

  it("reads a comma-separated list, ignoring spaces, empty items and case", () => {
    const allowed = quickJobAllowedComponents({ [VAR]: ` ${ALLOWED_UID.toUpperCase()} ,, ${OTHER_UID},` });
    expect(allowed).toEqual(new Set([ALLOWED_UID, OTHER_UID]));
  });

  it("drops items that are not UID-shaped, leaving a list that still applies", () => {
    const allowed = quickJobAllowedComponents({ [VAR]: "../etc, a/b" });
    expect(allowed).toEqual(new Set());
  });
});

describe("requireAllowedQuickJobComponent", () => {
  it("passes everything without a list and matches case-insensitively with one", () => {
    expect(() => requireAllowedQuickJobComponent(OTHER_UID, {})).not.toThrow();
    expect(() =>
      requireAllowedQuickJobComponent(ALLOWED_UID.toUpperCase(), { [VAR]: ALLOWED_UID })
    ).not.toThrow();
  });

  it("throws a WriteValidationError for a component that is not listed", () => {
    expect(() => requireAllowedQuickJobComponent(OTHER_UID, { [VAR]: ALLOWED_UID })).toThrow(
      WriteValidationError
    );
  });
});
