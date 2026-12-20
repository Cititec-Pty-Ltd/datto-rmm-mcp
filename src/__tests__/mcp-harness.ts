/**
 * In-process test harness for the MCP server. TEST ONLY: nothing in the
 * shipped server imports this file and it is not an entry point.
 *
 * It answers one Web Standard `Request` to `/mcp` with the real
 * `createMcpServer()` factory over the SDK's stateless Streamable HTTP
 * transport, so a test can do a full `tools/list` or `tools/call` round trip
 * with only the Datto host stubbed. It does no caller authentication at all
 * (no X-Gateway-S2S check); the served HTTP transport and its guard live in
 * `index.ts` and are tested in http-fail-closed.test.ts and
 * s2s-guard-ordering.test.ts.
 *
 * Credentials come from `env` (DATTO_API_KEY / DATTO_API_SECRET), or from the
 * X-Datto-* request headers when `env.AUTH_MODE` is "gateway", in which case
 * X-Mcp-User-Upn is also passed on as the caller identity.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createMcpServer,
  resolveGatewayCredentials,
  resolvePlatform,
  type DattoCredentials,
} from "../mcp-server.js";
import { runWithServerRef } from "../utils/server-ref.js";

export interface Env {
  DATTO_API_KEY?: string;
  X_API_KEY?: string;
  DATTO_API_SECRET?: string;
  X_API_SECRET?: string;
  DATTO_PLATFORM?: string;
  AUTH_MODE?: string;
  LOG_LEVEL?: string;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Credentials from `env`, or undefined when absent (tools/list still works). */
function credentialsFromEnv(env: Env): DattoCredentials | undefined {
  const apiKey = env.DATTO_API_KEY || env.X_API_KEY;
  const apiSecretKey = env.DATTO_API_SECRET || env.X_API_SECRET;
  if (!apiKey || !apiSecretKey) {
    return undefined;
  }
  return {
    apiKey,
    apiSecretKey,
    platform: resolvePlatform(env.DATTO_PLATFORM),
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== "/mcp") {
      return json({ error: "Not found" }, 404);
    }

    const isGatewayMode = (env.AUTH_MODE ?? "env") === "gateway";

    let credOverrides: DattoCredentials | undefined;
    if (isGatewayMode) {
      const { creds, error } = resolveGatewayCredentials(
        (name) => request.headers.get(name) ?? undefined
      );
      if (error) {
        return json({ error: "Missing credentials", message: error }, 401);
      }
      credOverrides = creds;
    } else {
      credOverrides = credentialsFromEnv(env);
    }

    const callerUpn = isGatewayMode
      ? request.headers.get("X-Mcp-User-Upn") ?? undefined
      : undefined;

    // Fresh server + transport per request, bound to the per-request async
    // context exactly as index.ts does (see utils/server-ref.ts).
    const server = createMcpServer(credOverrides, { callerUpn });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    return runWithServerRef(server, async () => {
      await server.connect(transport);
      try {
        return await transport.handleRequest(request);
      } finally {
        await transport.close();
        await server.close();
      }
    });
  },
};
