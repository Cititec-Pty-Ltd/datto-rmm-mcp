/**
 * Basic MCP round trips against the server factory: initialize, tools/list
 * without credentials, and a tool call without credentials. Driven through
 * the in-process test harness.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import harness, { type Env } from "./mcp-harness.js";

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

async function mcp(body: unknown, env: Env = {}): Promise<Response> {
  return harness.fetch(
    new Request("http://harness.local/mcp", {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(body),
    }),
    env
  );
}

describe("MCP server basics", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("handles MCP initialize", async () => {
    const res = await mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest", version: "0" },
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { serverInfo?: { name?: string } };
    };
    expect(body.result?.serverInfo?.name).toBe("datto-rmm-mcp");
  });

  it("lists all tools without credentials", async () => {
    const res = await mcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { tools?: { name: string }[] };
    };
    const names = (body.result?.tools ?? []).map((t) => t.name);
    expect(names).toContain("datto_list_devices");
    expect(names).toContain("datto_list_sites");
    expect(names.length).toBeGreaterThan(5);
  });

  it("marks read-only tools with readOnlyHint and leaves mutating tools unannotated", async () => {
    const res = await mcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const body = (await res.json()) as {
      result?: {
        tools?: {
          name: string;
          annotations?: { readOnlyHint?: boolean };
        }[];
      };
    };
    const tools = body.result?.tools ?? [];

    // Representative read-only tool: annotated true.
    const listDevices = tools.find((t) => t.name === "datto_list_devices");
    expect(listDevices?.annotations?.readOnlyHint).toBe(true);

    // Known mutating tool: must NOT carry readOnlyHint. This is the
    // assertion that guards against a careless future sweep annotating
    // every tool indiscriminately.
    const runQuickjob = tools.find((t) => t.name === "datto_run_quickjob");
    expect(runQuickjob?.annotations?.readOnlyHint).not.toBe(true);
  });

  it("returns a graceful error for a credential-requiring tool when unconfigured", async () => {
    // Ensure no ambient credentials leak in from the test environment.
    vi.stubEnv("DATTO_API_KEY", "");
    vi.stubEnv("DATTO_API_SECRET", "");
    vi.stubEnv("X_API_KEY", "");
    vi.stubEnv("X_API_SECRET", "");
    const res = await mcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "datto_get_device", arguments: { deviceUid: "x" } },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    };
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toMatch(/credentials/i);
  });
});
