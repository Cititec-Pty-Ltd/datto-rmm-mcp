/**
 * Shared MCP server factory for Datto RMM.
 *
 * This module is **side-effect free** (importing it never starts a transport),
 * so it can be reused by the entrypoint (`index.ts`: stdio + Node HTTP
 * transport) and driven directly by the tests.
 *
 * All tools are exposed upfront for universal MCP client compatibility. A fresh
 * server is created per request (for credential isolation in HTTP mode).
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  DattoRmmClient,
  type Component,
  type Device,
  type Platform,
} from "@wyre-ai/node-datto-rmm";
import { elicitSelection } from "./utils/elicitation.js";
import {
  ALERT_CARD_META,
  ALERT_CARD_RESOURCE_URI,
  MCP_APP_RESOURCE_MIME,
  applyBrandInjection,
  brandFromEnv,
  buildAlertCard,
} from "./alert-card.js";
import { ALERT_CARD_HTML } from "./generated/alert-card-html.js";
import { PLATFORM_URLS, dattoApiGet, getDevicePatches, getSitePatches } from "./patches.js";
import {
  cachedClient,
  credentialCacheKey,
  evictCachedClient,
  getComponentCatalogue,
  type CatalogueRead,
} from "./component-catalogue.js";
import { listDeviceJobs } from "./device-jobs.js";
import {
  DEFAULT_MAX_SOFTWARE,
  FILTER_SCOPES,
  MAX_MAX_SOFTWARE,
  listDeviceFilters,
  listDeviceSoftware,
  listDevicesByFilter,
  requireFilterId,
} from "./device-inventory.js";
import {
  ACTIVITY_RETENTION_DAYS,
  DEFAULT_ACTIVITY_LOOKBACK_DAYS,
  DEFAULT_MAX_ACTIVITIES,
  MAX_MAX_ACTIVITIES,
  listActivityLogs,
  type ListActivityLogsOptions,
} from "./activity-logs.js";
import { rateLimitDetails } from "./rate-limit.js";
import { withSdkTimeouts } from "./sdk-timeout.js";
import {
  siteHardware,
  siteHardwareConfig,
  DEFAULT_MAX_DEVICES,
  SITE_DEVICE_LIST_LIMIT,
  type BeforeSend,
} from "./site-hardware.js";
import { dropEmptyUdfs, hiddenUdfKeys, redactToolResult } from "./udf-redact.js";
import {
  WriteValidationError,
  dattoApiWrite,
  onlyKeys,
  requireJobName,
  requireUid,
  requireAllowedQuickJobComponent,
  requireDeviceInSite,
  requireQuickJobSiteUid,
  validateQuickJobVariables,
  validateUdfUpdate,
} from "./writes.js";
import {
  applyUntrustedContentMarkers,
  markersEnabled,
  wrapUntrustedContent,
  type ToolResultLike,
} from "./untrusted-content.js";

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface DattoCredentials {
  apiKey: string;
  apiSecretKey: string;
  platform: Platform;
}

const VALID_PLATFORMS: Platform[] = [
  "pinotage",
  "merlot",
  "concord",
  "vidal",
  "zinfandel",
  "syrah",
];

/**
 * Resolve a platform string to a valid Platform, defaulting to "concord".
 */
export function resolvePlatform(platform: string | undefined): Platform {
  return platform && VALID_PLATFORMS.includes(platform as Platform)
    ? (platform as Platform)
    : "concord";
}

/**
 * Read credentials from environment variables (stdio / env HTTP mode).
 */
export function getCredentials(): DattoCredentials | null {
  const apiKey = process.env.DATTO_API_KEY || process.env.X_API_KEY;
  const apiSecretKey = process.env.DATTO_API_SECRET || process.env.X_API_SECRET;
  const platformEnv = process.env.DATTO_PLATFORM || "concord";

  if (!apiKey || !apiSecretKey) {
    return null;
  }

  return { apiKey, apiSecretKey, platform: resolvePlatform(platformEnv) };
}

/**
 * Resolve per-request gateway credentials from a header accessor.
 *
 * Works with any transport: pass a getter that returns a (lowercased) header
 * value. Returns `{ creds }` when the required headers are present, or
 * `{ error }` otherwise.
 *
 * Gateway header mapping:
 *   X-Datto-API-Key    -> apiKey
 *   X-Datto-API-Secret -> apiSecretKey
 *   X-Datto-Platform   -> platform (optional, defaults to concord)
 */
export function resolveGatewayCredentials(
  getHeader: (lowerName: string) => string | undefined
): { creds?: DattoCredentials; error?: string } {
  const apiKey = getHeader("x-datto-api-key");
  const apiSecret = getHeader("x-datto-api-secret");
  const platform = getHeader("x-datto-platform");

  if (!apiKey || !apiSecret) {
    return {
      error:
        "Gateway mode requires X-Datto-API-Key and X-Datto-API-Secret headers",
    };
  }

  return {
    creds: {
      apiKey,
      apiSecretKey: apiSecret,
      platform: resolvePlatform(platform),
    },
  };
}

/** The cache key for this credential set (a hash; see component-catalogue.ts). */
function cacheKeyFor(creds: DattoCredentials): string {
  return credentialCacheKey(creds, PLATFORM_URLS[creds.platform]);
}

/**
 * The SDK client for this credential set, reused across tool calls so its
 * OAuth token is fetched once and refreshed near expiry, not on every call.
 * Every call made through it has the request timeout (see sdk-timeout.ts).
 *
 * A call that times out drops the client from the cache: if the request that
 * hung was the SDK's token request, every later call on that client would
 * wait on it and time out too. The next createClient() then builds a new
 * client, which requests its own token. The timed-out call is not retried,
 * and whoever already holds the old client keeps it for the rest of that
 * tool call.
 */
function createClient(creds: DattoCredentials): DattoRmmClient {
  const key = cacheKeyFor(creds);
  return cachedClient(key, () => {
    const client: DattoRmmClient = withSdkTimeouts(
      new DattoRmmClient({
        apiKey: creds.apiKey,
        apiSecretKey: creds.apiSecretKey,
        platform: creds.platform,
        // Never retry a 429: Datto blocks the source IP (403, about 5 minutes)
        // when requests continue after one. Older SDKs retry 3 times by default.
        rateLimit: { maxRetries: 0 },
      }),
      () => evictCachedClient(key, client)
    );
    return client;
  });
}

/** Environment warnings already logged, so each is reported once per process. */
const loggedConfigWarnings = new Set<string>();

/** Logs invalid DATTO_SITE_HARDWARE_* values to stderr (stdout carries the stdio transport). */
function warnSiteHardwareConfig(warnings: string[]): void {
  for (const warning of warnings) {
    if (loggedConfigWarnings.has(warning)) continue;
    loggedConfigWarnings.add(warning);
    console.error(`[datto-rmm-mcp] ${warning}`);
  }
}

// ---------------------------------------------------------------------------
// Helper to collect items from async iterator
// ---------------------------------------------------------------------------

/** The most alerts datto_list_alerts returns in one call (resolved history can be large). */
const MAX_ALERTS = 1000;

async function collectItems<T>(
  iterable: AsyncIterable<T>,
  max: number
): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
    if (items.length >= max) break;
  }
  return items;
}

/** Largest page the Datto RMM API returns for a device list. */
const SITE_DEVICE_PAGE_MAX = 250;

/** The audit route segment for a Datto device class: printers and ESXi hosts have their own. */
function auditRouteFor(deviceClass?: string): "printer" | "esxihost" | "device" {
  const cls = deviceClass?.toLowerCase();
  return cls === "printer" ? "printer" : cls === "esxihost" ? "esxihost" : "device";
}

/**
 * Lists a site's devices page by page (at most `max`), awaiting `beforeSend` right before
 * every page request (after authentication) so the pages share the hardware scans' pacing,
 * and stopping as soon as `signal` is aborted. The first request asks for the largest page
 * (SITE_DEVICE_PAGE_MAX); each next page is the `nextPageUrl` Datto returns. A
 * `nextPageUrl` already read means Datto did not reach the last page, so the listing
 * fails as incomplete instead of being returned as the whole site.
 *
 * Pages are read with dattoApiGet, one attempt each: the SDK re-sends a read once after a
 * 5xx, and that retry would not check the shared backoff.
 */
async function listSiteDevicesPaced(
  creds: DattoCredentials,
  siteUid: string,
  max: number,
  signal: AbortSignal,
  beforeSend: BeforeSend
): Promise<unknown[]> {
  const items: unknown[] = [];
  let next: string | null = `/v2/site/${encodeURIComponent(siteUid)}/devices?max=${SITE_DEVICE_PAGE_MAX}`;
  const read = new Set<string>();
  while (next && items.length < max) {
    read.add(next);
    if (signal.aborted) break;
    const response: { devices?: unknown[]; pageDetails?: { nextPageUrl?: string | null } } = await dattoApiGet(
      creds,
      next,
      beforeSend
    );
    items.push(...(response.devices ?? []));
    if (signal.aborted) break;
    const following: string | null = response.pageDetails?.nextPageUrl ?? null;
    if (following && read.has(following)) {
      throw new Error(
        `Datto RMM returned a device page link for site ${siteUid} that had already been read, so the device list ` +
          "is incomplete. Nothing was audited and there is no offset to continue from. Try again later."
      );
    }
    next = following;
  }
  return items.slice(0, max);
}

// ---------------------------------------------------------------------------
// Hostname lookup helper
// ---------------------------------------------------------------------------

/**
 * Query params for device list endpoints. The Datto RMM API supports
 * server-side hostname filtering (substring match) on both
 * `GET /v2/account/devices` and `GET /v2/site/{siteUid}/devices`. The SDK's
 * typed params only cover pagination, but it forwards extra query params
 * verbatim, so we pass `hostname` through and refine the (already narrowed)
 * result client-side for exact matching.
 */
interface DeviceSearchQuery {
  hostname?: string;
  page?: number;
  max?: number;
}

/**
 * The SDK returns raw Datto RMM API payloads; these runtime field names are
 * not part of the SDK's typed `Device` interface yet.
 */
type RawDevice = Device & {
  online?: boolean;
  lastSeen?: number | string;
  intIpAddress?: string;
  portalUrl?: string;
};

/** Lightweight device summary returned by datto_find_device. */
export interface DeviceMatch {
  uid: string;
  hostname: string;
  siteUid?: string;
  siteName?: string;
  online?: boolean;
  intIpAddress?: string;
  operatingSystem?: string;
  lastSeen?: number | string;
  portalUrl?: string;
}

export async function findDevicesByHostname(
  client: DattoRmmClient,
  hostname: string,
  options: { siteUid?: string; exactMatch?: boolean; max?: number } = {}
): Promise<DeviceMatch[]> {
  const needle = hostname.trim().toLowerCase();
  const { siteUid, exactMatch = true, max = 25 } = options;

  // One server-filtered page (API page cap: 250) is plenty for a hostname
  // lookup; the API's hostname filter does the heavy lifting server-side.
  const query: DeviceSearchQuery = { hostname: needle, max: 250 };
  const response = siteUid
    ? await client.sites.devices(siteUid, query)
    : await client.account.devices(query);

  return (response.devices ?? [])
    .filter((device) => {
      const candidate = device.hostname?.trim().toLowerCase();
      if (!candidate) return false;
      return exactMatch ? candidate === needle : candidate.includes(needle);
    })
    .slice(0, Math.max(1, max))
    .map((device) => {
      const raw = device as RawDevice;
      return {
        uid: device.uid,
        hostname: device.hostname,
        siteUid: device.siteUid,
        siteName: device.siteName,
        online: raw.online ?? raw.isOnline,
        intIpAddress: raw.intIpAddress,
        operatingSystem: device.operatingSystem,
        lastSeen: raw.lastSeen ?? raw.lastSeenAt,
        portalUrl: raw.portalUrl,
      };
    });
}

// ---------------------------------------------------------------------------
// Component catalogue
// ---------------------------------------------------------------------------

/**
 * The published `@wyre-ai/node-datto-rmm@1.1.0` `Component` type is a
 * good-faith guess at the `GET /v2/account/components` response shape, not
 * a verified spec. Confirmed live against a real account (2026-09-26,
 * `GET /account/components?max=250`, 250+ components inspected): every
 * component has exactly `id`, `credentialsRequired`, `uid`, `name`,
 * `description`, `categoryCode`, `variables` — there is no `level` or
 * `category` field at all. Datto does not expose a component's security
 * Level over this endpoint (see the tool description for what that means
 * for diagnosing datto_run_quickjob failures). `category` is kept as a
 * defensive fallback in case a differently-configured account or API
 * version ever sends it instead (see `RawDevice` above for the same
 * pattern), but `categoryCode` is what the live API actually returns.
 *
 * The SDK doesn't declare `variables` on `Component` at all, and its shape
 * isn't documented anywhere in the SDK's types, so each entry is read
 * defensively field-by-field in toComponentVariableSummary below.
 */
type RawComponent = Component & {
  categoryCode?: string;
  credentialsRequired?: boolean;
  variables?: unknown[];
};

/**
 * Compact summary of one of a component's expected input variables — what
 * datto_run_quickjob's `variables` map needs to be filled in with to run
 * this component. The SDK doesn't type this shape, so every field is read
 * defensively and only included when present.
 */
export interface ComponentVariableSummary {
  name?: string;
  type?: string;
  defaultValue?: string;
  description?: string;
}

function toComponentVariableSummary(raw: unknown): ComponentVariableSummary {
  const v = (raw ?? {}) as Record<string, unknown>;
  const summary: ComponentVariableSummary = {};
  if (typeof v.name === "string") summary.name = v.name;
  if (typeof v.type === "string") summary.type = v.type;
  const defaultValue = v.defaultValue ?? v.default ?? v.value;
  if (typeof defaultValue === "string") summary.defaultValue = defaultValue;
  if (typeof v.description === "string") summary.description = v.description;
  return summary;
}

/** Component summary returned by datto_list_components. */
export interface ComponentMatch {
  uid: string;
  name: string;
  description?: string;
  categoryCode?: string;
  credentialsRequired?: boolean;
  variables?: ComponentVariableSummary[];
}

function toComponentMatch(component: Component): ComponentMatch {
  const raw = component as RawComponent;
  return {
    uid: component.uid,
    name: component.name,
    description: component.description,
    categoryCode: raw.categoryCode ?? raw.category,
    credentialsRequired: raw.credentialsRequired,
    variables: Array.isArray(raw.variables)
      ? raw.variables.map(toComponentVariableSummary)
      : undefined,
  };
}

// ---------------------------------------------------------------------------
// Lookups that run before a write
// ---------------------------------------------------------------------------

/** True for a 404 from the SDK, whichever error class it used. */
function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { statusCode?: unknown }).statusCode === 404 ||
      (error as { name?: unknown }).name === "DattoRmmNotFoundError")
  );
}

/**
 * The component with this UID from the account catalogue, with the quick
 * job's variables checked against what it declares. A quick job can only run
 * a component found here, so no free-form script can be sent.
 *
 * The catalogue is cached for an hour (component-catalogue.ts). When the
 * cached copy lacks the component, or its variables do not match it, the
 * catalogue is read once more, fresh, so a component added or changed within
 * the hour is still found; a real miss still fails as before.
 */
async function resolveQuickJobComponent(
  client: DattoRmmClient,
  creds: DattoCredentials,
  componentUid: string,
  variables: unknown
): Promise<{ component: Component; variables: { name: string; value: string }[] }> {
  const key = cacheKeyFor(creds);
  const attempt = (catalogue: CatalogueRead) => {
    const component = catalogue.components.find((c) => c.uid === componentUid);
    if (!component) {
      throw new WriteValidationError(
        `No component with UID ${componentUid} in this account. Find one with datto_list_components. Nothing was run.`
      );
    }
    return { component, variables: validateQuickJobVariables(variables, component as RawComponent) };
  };
  const catalogue = await getComponentCatalogue(client, key);
  try {
    return attempt(catalogue);
  } catch (error) {
    if (!(error instanceof WriteValidationError) || !catalogue.cached) throw error;
  }
  return attempt(await getComponentCatalogue(client, key, { fresh: true }));
}

/** The device, or a clear "no such device" error (nothing is written). */
async function getDeviceForWrite(client: DattoRmmClient, deviceUid: string): Promise<Device> {
  try {
    const device = await client.devices.get(deviceUid);
    if (!device || typeof device !== "object") throw new Error("empty response");
    return device;
  } catch (error) {
    if (isNotFound(error) || (error instanceof Error && error.message === "empty response")) {
      throw new WriteValidationError(`No device with UID ${deviceUid}. Nothing was changed.`);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Quick job payload shape
// ---------------------------------------------------------------------------

/**
 * The correct `POST/PUT .../device/{uid}/quickjob` request body, verified
 * empirically against the live Datto RMM API (2026-09-14). The API rejects
 * the flat shape the published `@wyre-ai/node-datto-rmm@1.1.0` types declare
 * (`{ jobName, componentUid, variables }`) with HTTP 400
 * `{"errorMessage":"Failed to read request"}` — it never parses and no job
 * is created. It requires `componentUid` and `variables` nested under
 * `jobComponent`, with `variables` as an ARRAY of `{name, value}` pairs
 * rather than a key/value map:
 *
 *   { jobName, jobComponent: { componentUid, variables: [{name, value}] } }
 *
 * The library's exported `QuickJobRequest` type is still the wrong flat one,
 * and quick jobs are now sent with `dattoApiWrite` (writes.ts) rather than
 * the SDK's `createQuickJob`, so the SDK never retries one. Do NOT
 * "simplify" the payload back to the flat shape, it will start failing
 * against the real API again.
 */
interface QuickJobRequestBody {
  jobName: string;
  jobComponent: {
    componentUid: string;
    variables: { name: string; value: string }[];
  };
}

// ---------------------------------------------------------------------------
// Server factory — creates a fresh server per request (stateless HTTP mode)
// ---------------------------------------------------------------------------

/**
 * The returned server is NOT registered as "the" server anywhere here —
 * callers are responsible for binding it into the per-request `server-ref`
 * AsyncLocalStorage context (via `runWithServerRef` / `bindServerRef`) so
 * elicitation helpers (`utils/elicitation.ts`) resolve the right server
 * even after await gaps. See `utils/server-ref.ts` for why this matters.
 */
/**
 * Who is calling, when the server is fronted by a gateway that authenticates
 * end users itself.
 *
 * The Datto RMM API has no impersonation: every job records the API account
 * that created it, never the person who asked for it. On a shared service
 * account that makes the job history useless for answering "who ran this?" —
 * every entry names the integration. Carrying the caller's identity into the
 * job NAME is the only attribution the API allows.
 *
 * ADVISORY, not enforced. It affects labelling only, never authorization, and
 * a deployment without a gateway simply leaves it unset.
 */
export interface RequestContext {
  /** UPN/email of the end user, from the gateway. */
  callerUpn?: string;
}

/** Longest UPN carried into a job name. Real ones are far shorter; this only
 *  stops a malformed value from dominating the console's activity list. */
const MAX_CALLER_UPN_LENGTH = 64;

/**
 * Makes a gateway-supplied UPN safe to embed in a job name.
 *
 * Square brackets are removed, and that is the part that matters. The
 * attribution suffix is bracket-delimited, so a UPN containing `]` could
 * close it early and open a second one - `x] [admin@corp` would render as
 * `Job [x] [admin@corp]` and read as though the admin had run the job. It
 * would also defeat the idempotency check below. Real UPNs never contain
 * brackets, so removing them costs nothing.
 *
 * Control characters go too (they corrupt the console's rendering and this
 * log line), and the result is capped.
 *
 * @param raw - UPN as received from the gateway, if any.
 * @returns A UPN safe to embed, or undefined if nothing usable remains.
 */
function sanitizeCallerUpn(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f[\\\]]/g, "").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_CALLER_UPN_LENGTH);
}

/**
 * Appends ` [upn]` so a job in the Datto console names the human behind it.
 *
 * The suffix is always the gateway's own attribution and always last. A
 * caller-supplied name that already ends in some other bracketed text keeps
 * it and gains the attribution after it (`Job [ticket-12] [someone@corp]`) -
 * that text is part of the name the caller chose, not a competing claim about
 * who ran the job.
 *
 * @param jobName - Name as supplied by the caller.
 * @param callerUpn - Sanitized caller identity, if the gateway supplied one.
 * @returns The job name, attributed when a caller is known.
 */
function attributeJobName(jobName: string, callerUpn?: string): string {
  const upn = sanitizeCallerUpn(callerUpn);
  if (!upn) return jobName;
  // Idempotent: a retry, or a caller that already attributed the name, must
  // not accumulate duplicate suffixes.
  if (jobName.endsWith(`[${upn}]`)) return jobName;
  return `${jobName} [${upn}]`;
}

/**
 * Creates an MCP server instance for a single request.
 *
 * @param credentialOverrides - Datto credentials for this request. Supplied
 * per request in gateway mode; falls back to the process environment
 * otherwise.
 * @param requestContext - Caller identity from the gateway, used to attribute
 * created quick jobs. Labelling only - never authorization.
 * @returns A configured server, to be connected to a transport and closed
 * when the request completes.
 */
export function createMcpServer(
  credentialOverrides?: DattoCredentials,
  requestContext?: RequestContext
): Server {
  const server = new Server(
    {
      name: "datto-rmm-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          "io.modelcontextprotocol/ui": {},
        },
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // DATTO_SITE_HARDWARE_PAGE_SIZE sets the per-call device cap shown below.
    const siteHardwarePageSize = siteHardwareConfig().pageSize;
    const siteHardwareDefaultMax = Math.min(DEFAULT_MAX_DEVICES, siteHardwarePageSize);
    return {
      tools: [
        {
          name: "datto_list_devices",
          description:
            "List all devices in Datto RMM. Can filter by site, and by a device filter (filterId from datto_list_device_filters). To look up a single device by hostname, use datto_find_device instead. Empty UDFs are left out of each device's udf object; datto_get_device returns every UDF slot.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description:
                  "Filter devices by site UID (optional - if omitted, returns all devices)",
              },
              filterId: {
                type: "number",
                description:
                  "Optional. Only devices matching this device filter (the numeric id from datto_list_device_filters). With siteUid, only that site's matching devices. If more than 5000 devices match and max asks for more, the result is { devices, notes } saying it was cut short.",
              },
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_find_device",
          description:
            "Find a device by hostname and return its UID plus a lightweight summary. Use this before datto_get_device when the user provides a hostname instead of a UID.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              hostname: {
                type: "string",
                description: "Hostname to search for, for example APP-HV-HOST06",
              },
              siteUid: {
                type: "string",
                description:
                  "Optional site UID to narrow the hostname lookup to one site",
              },
              exactMatch: {
                type: "boolean",
                description:
                  "Require an exact (case-insensitive) hostname match. Set to false for partial/substring matching. Defaults to true.",
                default: true,
              },
              max: {
                type: "number",
                description:
                  "Maximum number of matching devices to return (default: 25)",
                default: 25,
              },
            },
            required: ["hostname"],
          },
        },
        {
          name: "datto_get_device",
          description:
            "Get full details for a specific device by its UID. If you only have a hostname, call datto_find_device first to resolve the UID.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_list_alerts",
          description: "List open alerts (default) or resolved alerts, for the account, one site or one device. Resolved alerts are the history: use them to find noisy, recurring or self-resolving alerts (timestamp, resolvedAt, alertMonitorInfo and the device). Newest data first is not guaranteed; set max high enough for the period you need.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              status: {
                type: "string",
                enum: ["open", "resolved"],
                description: "open (default) = current alerts; resolved = alert history",
                default: "open",
              },
              siteUid: {
                type: "string",
                description:
                  "Filter alerts by site UID (optional - if omitted, returns all account alerts)",
              },
              deviceUid: {
                type: "string",
                description: "Alerts of one device (its UID). Not together with siteUid.",
              },
              max: {
                type: "number",
                description: `Maximum number of results (default: 50, at most ${MAX_ALERTS})`,
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_get_alert",
          description: "Get details for a specific alert by its UID",
          annotations: { readOnlyHint: true },
          _meta: ALERT_CARD_META,
          inputSchema: {
            type: "object",
            properties: {
              alertUid: {
                type: "string",
                description: "The alert UID",
              },
            },
            required: ["alertUid"],
          },
        },
        {
          name: "datto_resolve_alert",
          description:
            "WRITE: resolve an open alert by its UID. Cannot be undone from the API. Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds.",
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
          _meta: ALERT_CARD_META,
          inputSchema: {
            type: "object",
            properties: {
              alertUid: {
                type: "string",
                description: "The alert UID to resolve",
              },
            },
            required: ["alertUid"],
            additionalProperties: false,
          },
        },
        {
          name: "datto_list_sites",
          description: "List all sites in the account",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_get_site",
          description: "Get details for a specific site by its UID",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "The site UID",
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_list_components",
          description:
            "List components (the scripts/monitors available to run as quick jobs) in the account, optionally filtered by a case-insensitive substring of the name. Use this to find a componentUid for datto_run_quickjob — otherwise there's no way to get one short of the Datto RMM web UI. Each result's `variables` lists what datto_run_quickjob's `variables` map needs to be filled in with to run that component. A quickjob HTTP 500 usually means the API user's security role is below the component's Level (Datto returns 500 where 403 belongs). The API does not expose component Level; check it in the RMM web UI under the component's settings before blaming the payload.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description:
                  'Case-insensitive substring filter on component name, e.g. "disk" or "cleanup". Applied across every page of the account\'s component catalogue before truncating to max, so a match on a later page isn\'t missed.',
              },
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_run_quickjob",
          description:
            "WRITE: run an existing Datto RMM component on one device as a quick job. componentUid must be a component in the account catalogue (find it with datto_list_components); there is no way to send a free-form script. variables may only use names the component declares, as strings (booleans \"true\"/\"false\"). Datto runs quick jobs per device, so pass the device and siteUid, the site that device is in (both are in datto_get_device and datto_find_device results). siteUid is required: the device is looked up first and the job is refused, with nothing run, when the device is not in that site or its site cannot be confirmed. This server may limit quick jobs to an allow-list of components; a component not on it is refused. Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds. If the request times out the outcome is unknown: check the device's jobs (datto_list_device_jobs) before running it again. Returns a job UID — pass it to datto_get_job, datto_get_job_components, datto_get_job_results, datto_get_job_stdout, and datto_get_job_stderr to follow the job, since this call itself is fire-and-forget.",
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID to run the job on",
              },
              siteUid: {
                type: "string",
                description:
                  "Required. The UID of the site the device is in. The job is refused if the device is not in this site, or if its site cannot be confirmed.",
              },
              jobName: {
                type: "string",
                description: "Name for the quick job (at most 100 characters)",
              },
              componentUid: {
                type: "string",
                description: "UID of an existing component (from datto_list_components)",
              },
              variables: {
                type: "object",
                description: "Component variables by name (only names the component declares), string values",
                additionalProperties: { type: "string" },
              },
            },
            required: ["deviceUid", "siteUid", "jobName", "componentUid"],
            additionalProperties: false,
          },
        },
        {
          name: "datto_set_device_udf",
          description:
            "WRITE: set one or more user-defined fields (UDFs) on a device, e.g. {\"udf5\": \"Asset 1234\"}; an empty string clears a UDF. Overwrites the current value. UDFs hidden on this server (DATTO_HIDDEN_UDFS, which hold secrets) are refused, and values are never echoed back. Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds.",
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              udfs: {
                type: "object",
                description: "UDF values by key, udf1 to udf300 (at most 255 characters each)",
                additionalProperties: { type: "string" },
              },
            },
            required: ["deviceUid", "udfs"],
            additionalProperties: false,
          },
        },
        {
          name: "datto_move_device",
          description:
            "WRITE: move a device to another site. The device then takes that site's policies, settings and variables. The device and the target site are checked first; moving a device to the site it is already in is refused. Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds.",
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID to move",
              },
              siteUid: {
                type: "string",
                description: "The UID of the site to move it to",
              },
            },
            required: ["deviceUid", "siteUid"],
            additionalProperties: false,
          },
        },
        {
          name: "datto_get_job",
          description:
            "Get status and details for a quick job by its UID (e.g. queued/running/completed, device count, timestamps). Use this after datto_run_quickjob to check whether the job finished and how it went.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID, returned by datto_run_quickjob",
              },
            },
            required: ["jobUid"],
          },
        },
        {
          name: "datto_get_job_components",
          description:
            "Get the components (scripts/actions and their variables) that make up a quick job",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
            },
            required: ["jobUid"],
          },
        },
        {
          name: "datto_get_job_results",
          description:
            "Get the result of a quick job on one specific device — status, exit code, timing, and error message if it failed. Use datto_get_job first if you need to find which devices the job ran on.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID to get the job result for",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_get_job_stdout",
          description:
            "Get the captured stdout output of a quick job on a specific device. Use this to diagnose what a script actually printed when a quick job's outcome is unclear.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_get_job_stderr",
          description:
            "Get the captured stderr output of a quick job on a specific device. Use this to diagnose why a quick job failed.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_list_device_jobs",
          description:
            "List the jobs (quick jobs and scheduled jobs) that ran on a device, newest first, from the Datto RMM activity log. Use this to find a jobUid when you don't already have one, e.g. \"the last Get-NitroPDFInfo run on device X\" - then pass the jobUid and deviceUid to datto_get_job_results, datto_get_job_stdout or datto_get_job_stderr. Defaults to the last 7 days. Each row has the jobUid, job name, component name(s), deployment time and, for the job's most recent run, its status and run time. Datto RMM keeps results and output only for a job's LATEST run on a device, so for a recurring job the older rows carry no status and the output tools return the latest run. The API exposes no job end time. Components run by a monitor as its response, or by Software Management, are not jobs: they are listed apart in `responses` with their result, and their output can only be read in the Datto RMM web UI. Requires the API user to have the Audit: View permission. If you only have a hostname, call datto_find_device first.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              since: {
                type: "string",
                description:
                  "Start of the window, ISO 8601 date or date-time (UTC if no offset), e.g. 2026-11-01. Defaults to 7 days before until.",
              },
              until: {
                type: "string",
                description:
                  "End of the window, ISO 8601 date or date-time. Defaults to now.",
              },
              name: {
                type: "string",
                description:
                  'Case-insensitive substring filter on the job name or its component name(s), e.g. "NitroPDF".',
              },
              max: {
                type: "number",
                description: "Maximum number of job runs to return (default: 25, max: 100)",
                default: 25,
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_list_activity_logs",
          description:
            "Search the Datto RMM Activity Log: who did what, and when. Use it for questions like \"when did user X last log in to Datto RMM\" or \"what did user X do this week\" - " +
            "logins, password/2FA resets, jobs and components run, devices moved or deleted, policies deployed, remote takeover and Web Remote sessions, filter changes and more. " +
            `Newest first. Defaults to the last ${DEFAULT_ACTIVITY_LOOKBACK_DAYS} days (until = now); Datto keeps ${ACTIVITY_RETENTION_DAYS} days. ` +
            "Filter by user (username or first/last name of the RMM user who did the action), userId, entity (\"user\" for account activity such as logins, \"device\" for activity on devices), " +
            "category, action, siteId (the numeric id from datto_list_sites) or hostname. For a user's logins, pass user and entity \"user\": each result includes a summary of category/action counts, " +
            "so the exact category and action names can be read from a first call and used to narrow the next. Each row has the time (UTC), entity, category, action, user, userId, site, hostname and compact details. " +
            "Pass the returned userId instead of user to filter server-side, which is faster on a busy account. When the result has nextCursor, call again with only cursor to continue. " +
            "User activity is only visible when the API user has the Administrator security level.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              from: {
                type: "string",
                description: `Start of the window, ISO 8601 date or date-time (UTC if no offset), e.g. 2026-11-01. Defaults to ${DEFAULT_ACTIVITY_LOOKBACK_DAYS} days before until.`,
              },
              until: {
                type: "string",
                description: "End of the window, ISO 8601 date or date-time. Defaults to now.",
              },
              user: {
                type: "string",
                description: "Case-insensitive part of the username or first/last name of the RMM user who did the action.",
              },
              userId: {
                type: "number",
                description: "Datto's numeric user id (the userId on a row from an earlier call). Filtered by Datto, so faster than user.",
              },
              entity: {
                type: "string",
                enum: ["user", "device"],
                description: "\"user\" for account activity (logins, user and settings changes), \"device\" for activity on devices (jobs, moves, remote sessions).",
              },
              category: {
                type: "string",
                description: "Category, or several comma-separated, as shown in a row's category (e.g. job, device).",
              },
              action: {
                type: "string",
                description: "Action, or several comma-separated, as shown in a row's action (e.g. deployment, note).",
              },
              siteId: {
                type: "number",
                description: "Numeric site id (the id field from datto_list_sites or datto_get_site, not the site UID).",
              },
              hostname: {
                type: "string",
                description: "Only activity on the device with this exact hostname.",
              },
              search: {
                type: "string",
                description: "Advanced: an Activity Log search query (Lucene syntax), e.g. site.name:\"Head Office\".",
              },
              order: {
                type: "string",
                enum: ["desc", "asc"],
                description: "desc (newest first, default) or asc.",
                default: "desc",
              },
              max: {
                type: "number",
                description: `Maximum rows to return (default ${DEFAULT_MAX_ACTIVITIES}, max ${MAX_MAX_ACTIVITIES}).`,
                default: DEFAULT_MAX_ACTIVITIES,
              },
              cursor: {
                type: "string",
                description: "nextCursor from an earlier call, to get the next rows. The other filters are then ignored (the cursor keeps them).",
              },
            },
          },
        },
        {
          name: "datto_get_device_audit",
          description:
            "Get audit data for a device (hardware, software, OS information)",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              auditType: {
                type: "string",
                enum: ["full", "software"],
                description:
                  "Type of audit: 'full' for complete audit or 'software' for software inventory only",
                default: "full",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_list_device_software",
          description:
            "List the software Datto RMM has audited on one device (name and version), optionally narrowed by a case-insensitive part of the name, e.g. \"chrome\" or \"Visual C++\". " +
            `Returns up to max entries (default ${DEFAULT_MAX_SOFTWARE}, max ${MAX_MAX_SOFTWARE}); when the result has nextOffset, call again with that offset to continue. ` +
            "Only for the \"device\" device class (Windows/macOS/Linux agents), not ESXi hosts, printers or network devices. If you only have a hostname, call datto_find_device first.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: { type: "string", description: "The device UID" },
              name: {
                type: "string",
                description: "Case-insensitive part of the software name. Matched across all of the device's software before max is applied.",
              },
              offset: { type: "number", description: "Skip this many matching entries (default 0)", default: 0 },
              max: {
                type: "number",
                description: `Maximum entries to return (default ${DEFAULT_MAX_SOFTWARE}, max ${MAX_MAX_SOFTWARE})`,
                default: DEFAULT_MAX_SOFTWARE,
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_list_device_filters",
          description:
            "List Datto RMM device filters: default (built-in) and custom filters, and a site's own filters when siteUid is given. " +
            "Each has an id, name, description, type (rmm_default, custom or site) and lastUpdated. " +
            "Pass an id as filterId to datto_list_devices to list the devices matching that filter.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              scope: {
                type: "string",
                enum: [...FILTER_SCOPES],
                description: "all (default; site filters only with siteUid), default, custom or site (needs siteUid).",
                default: "all",
              },
              siteUid: { type: "string", description: "Site UID, to include that site's filters." },
              name: { type: "string", description: "Case-insensitive part of the filter name." },
            },
          },
        },
        {
          name: "datto_get_device_patches",
          description:
            "Get Windows patch installation status for a device - per-patch installed/missing/pending status, severity, reboot requirement, and KB article",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_site_hardware",
          description:
            "Manufacturer, model and serial number of the devices in one site (with hostname, device type and online state). " +
            "The device list and device details do not include manufacturer or model; this reads each device's audit, " +
            `paced to stay inside Datto's rate limit, up to ${siteHardwarePageSize} devices per call (default ${siteHardwareDefaultMax}). ` +
            "Use it to find devices by manufacturer or model, or with none recorded. When the result has nextOffset, " +
            "call again with that offset and the result's listVersion to continue; if the site's devices changed in between, " +
            "the call is refused and you start again at offset 0. Devices are sorted by hostname.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: { type: "string", description: "The site UID (from datto_list_sites)" },
              offset: { type: "number", description: "Start at this position in the hostname-sorted list (default 0)", default: 0 },
              max: {
                type: "number",
                description: `Most devices to read in this call (default ${siteHardwareDefaultMax}, max ${siteHardwarePageSize})`,
                default: siteHardwareDefaultMax,
              },
              listVersion: {
                type: "string",
                description:
                  "The listVersion of the result you are continuing from (with its nextOffset). Refuses the call if the site's devices have changed since.",
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_get_site_patches",
          description:
            "Get Windows patch installation status across all devices in a site",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "The site UID",
              },
            },
            required: ["siteUid"],
          },
        },
      ],
    };
  });

  // MCP Apps (SEP-1865): the ui:// alert card is static HTML embedded at
  // build time (src/generated/alert-card-html.ts), so it serves identically
  // from stdio and Node HTTP alike.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: ALERT_CARD_RESOURCE_URI,
          name: "Datto RMM Alert Card",
          description: "Interactive MCP Apps card rendering a Datto RMM alert",
          mimeType: MCP_APP_RESOURCE_MIME,
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    if (uri !== ALERT_CARD_RESOURCE_URI) {
      throw new Error(`Unknown resource: ${uri}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: MCP_APP_RESOURCE_MIME,
          // The card ships neutral; operators brand it at serve time via
          // MCP_BRAND_* env vars (no vars = HTML served unchanged).
          text: applyBrandInjection(ALERT_CARD_HTML, brandFromEnv()),
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const creds = credentialOverrides ?? getCredentials();

    if (!creds) {
      return {
        content: [
          {
            type: "text",
            text: "Error: No API credentials provided. Please configure your Datto RMM API key and secret via DATTO_API_KEY and DATTO_API_SECRET environment variables.",
          },
        ],
        isError: true,
      };
    }

    // An invalid DATTO_HIDDEN_UDFS stops every tool before any request is sent.
    let hiddenUdfs: Set<string>;
    try {
      hiddenUdfs = hiddenUdfKeys();
    } catch (error) {
      return { content: [{ type: "text", text: `Error: ${(error as Error).message}` }], isError: true };
    }

    const client = createClient(creds);

    // Every branch below returns raw tool output. Hidden UDFs are removed and
    // the wrapping is added once, after this IIFE settles: see udf-redact.ts,
    // and untrusted-content.ts for why and for which tools.
    const result = await (async (): Promise<ToolResultLike> => {
      try {
      switch (name) {
        case "datto_list_devices": {
          const params = args as { siteUid?: string; filterId?: number; max?: number };
          const max = params.max || 50;
          let siteUid = params.siteUid;

          // The SDK's device lists drop filterId, so a filtered list is read
          // directly (see device-inventory.ts). The filter already narrows it,
          // so there is no site prompt.
          if (params.filterId !== undefined) {
            const filterId = requireFilterId(params.filterId);
            const { devices, truncated } = await listDevicesByFilter(creds, filterId, max, siteUid?.trim() || undefined);
            const listed = dropEmptyUdfs(devices);
            // Normally the same bare array as the unfiltered list. Past the
            // page cap (thousands of devices) the result says so rather than
            // silently returning fewer than were asked for.
            const payload = truncated
              ? {
                  devices: listed,
                  notes: [
                    `Stopped after ${truncated.read} of ${truncated.totalCount ?? "more"} matching devices (the per-call page limit). Narrow the filter or add siteUid to see the rest.`,
                  ],
                }
              : listed;
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
            };
          }

          // If no site filter, ask the user if they want to narrow by site
          if (!siteUid) {
            const siteFilter = await elicitSelection(
              "Listing all devices across all sites can return a large result set. Would you like to filter by a specific site?",
              "site",
              [
                { value: "__all__", label: "All sites (no filter)" },
                { value: "__enter__", label: "Enter a site UID manually" },
              ]
            );
            if (siteFilter === "__enter__") {
              const { elicitText } = await import("./utils/elicitation.js");
              const enteredUid = await elicitText(
                "Enter the site UID to filter devices by.",
                "siteUid",
                "The site UID from Datto RMM"
              );
              if (enteredUid) {
                siteUid = enteredUid;
              }
            }
          }

          let devices;
          if (siteUid) {
            devices = await collectItems(client.sites.devicesAll(siteUid), max);
          } else {
            devices = await collectItems(client.account.devicesAll(), max);
          }

          return {
            content: [
              { type: "text", text: JSON.stringify(dropEmptyUdfs(devices ?? [])) },
            ],
          };
        }

        case "datto_find_device": {
          const {
            hostname,
            siteUid,
            exactMatch = true,
            max = 25,
          } = args as {
            hostname: string;
            siteUid?: string;
            exactMatch?: boolean;
            max?: number;
          };

          if (!hostname?.trim()) {
            return {
              content: [
                { type: "text", text: "Error: hostname must not be empty" },
              ],
              isError: true,
            };
          }

          const devices = await findDevicesByHostname(client, hostname, {
            siteUid,
            exactMatch,
            max,
          });

          // Explicit not-found error instead of an empty success — empty
          // successes invite downstream LLM hallucination.
          if (devices.length === 0) {
            const scope = siteUid ? ` in site ${siteUid}` : "";
            const hint = exactMatch
              ? " Retry with exactMatch: false for partial matching, or verify the hostname with datto_list_devices."
              : " Verify the hostname with datto_list_devices.";
            return {
              content: [
                {
                  type: "text",
                  text: `No devices found matching hostname "${hostname}"${scope}.${hint}`,
                },
              ],
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { count: devices.length, devices: dropEmptyUdfs(devices) },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_get_device": {
          const { deviceUid } = args as { deviceUid: string };
          const device = await client.devices.get(deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(device ?? {}) },
            ],
          };
        }

        case "datto_list_alerts": {
          const params = args as { siteUid?: string; deviceUid?: string; status?: string; max?: number };
          const status = params.status ?? "open";
          if (status !== "open" && status !== "resolved") {
            throw new Error(`status must be "open" or "resolved", not ${JSON.stringify(params.status)}`);
          }
          if (params.siteUid && params.deviceUid) {
            throw new Error("Give siteUid or deviceUid, not both (a device belongs to one site).");
          }
          const requested = Math.floor(Number(params.max) || 50);
          const max = Math.max(1, Math.min(requested, MAX_ALERTS));
          let siteUid = params.siteUid;
          const deviceUid = params.deviceUid;

          // If no site or device filter, ask the user if they want to narrow by site
          if (!siteUid && !deviceUid) {
            const siteFilter = await elicitSelection(
              "Listing all open alerts can return many results. Would you like to filter by a specific site?",
              "site",
              [
                { value: "__all__", label: "All sites (no filter)" },
                { value: "__enter__", label: "Enter a site UID manually" },
              ]
            );
            if (siteFilter === "__enter__") {
              const { elicitText } = await import("./utils/elicitation.js");
              const enteredUid = await elicitText(
                "Enter the site UID to filter alerts by.",
                "siteUid",
                "The site UID from Datto RMM"
              );
              if (enteredUid) {
                siteUid = enteredUid;
              }
            }
          }

          const resolved = status === "resolved";
          let alerts;
          if (deviceUid) {
            alerts = await collectItems(
              resolved ? client.devices.alertsResolvedAll(deviceUid) : client.devices.alertsOpenAll(deviceUid), max);
          } else if (siteUid) {
            alerts = await collectItems(
              resolved ? client.sites.alertsResolvedAll(siteUid) : client.sites.alertsOpenAll(siteUid), max);
          } else {
            alerts = await collectItems(
              resolved ? client.account.alertsResolvedAll() : client.account.alertsOpenAll(), max);
          }

          return {
            content: [
              { type: "text", text: JSON.stringify(alerts ?? []) },
            ],
          };
        }

        case "datto_get_alert": {
          const { alertUid } = args as { alertUid: string };
          const alert = await client.alerts.get(alertUid);
          // MCP Apps: attach the normalized payload the ui:// alert card
          // renders from. Best-effort — a null card just means no UI surface.
          const card = buildAlertCard(alert);
          const structuredContent = card ? { ...alert, _card: card } : alert;
          const summary = card
            ? `Alert on ${card.device}: ${card.title} (${card.priority}, ${card.status})`
            : `Alert ${alertUid}: ${alert?.message ?? "no details available"}`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: structuredContent ?? {},
          };
        }

        case "datto_resolve_alert": {
          const input = onlyKeys(args, ["alertUid"]);
          const alertUid = requireUid(input.alertUid, "alertUid");
          const result = await dattoApiWrite(
            creds,
            "POST",
            `/v2/alert/${encodeURIComponent(alertUid)}/resolve`
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}) },
            ],
          };
        }

        case "datto_list_sites": {
          const params = args as { max?: number };
          const max = params.max || 50;
          const sites = await collectItems(client.account.sitesAll(), max);
          return {
            content: [
              { type: "text", text: JSON.stringify(sites ?? []) },
            ],
          };
        }

        case "datto_get_site": {
          const { siteUid } = args as { siteUid: string };
          const site = await client.sites.get(siteUid);
          return {
            content: [{ type: "text", text: JSON.stringify(site) }],
          };
        }

        case "datto_list_components": {
          const params = args as { name?: string; max?: number };
          const max = params.max || 50;
          const nameFilter = params.name?.trim().toLowerCase();

          let matches: Component[];
          let totalMatched: number;

          if (nameFilter) {
            // Filter the whole catalogue before truncating — otherwise a
            // match on (say) page 5 of the catalogue would be missed just
            // because non-matching components on earlier pages filled max.
            // The catalogue is cached for an hour; no match in a cached copy
            // reads it once more, fresh, in case the component is new.
            const key = cacheKeyFor(creds);
            const filter = (catalogue: CatalogueRead) =>
              catalogue.components.filter((c) => c.name?.toLowerCase().includes(nameFilter));
            let catalogue = await getComponentCatalogue(client, key);
            let allMatches = filter(catalogue);
            if (allMatches.length === 0 && catalogue.cached) {
              catalogue = await getComponentCatalogue(client, key, { fresh: true });
              allMatches = filter(catalogue);
            }
            totalMatched = allMatches.length;
            matches = allMatches.slice(0, max);
          } else {
            matches = await collectItems(client.account.componentsAll(), max);
            totalMatched = matches.length;
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    totalMatched,
                    returned: matches.length,
                    components: matches.map(toComponentMatch),
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_run_quickjob": {
          const input = onlyKeys(args, ["deviceUid", "siteUid", "jobName", "componentUid", "variables"]);
          const deviceUid = requireUid(input.deviceUid, "deviceUid");
          const componentUid = requireUid(input.componentUid, "componentUid");
          const jobName = requireJobName(input.jobName);
          // Required, and checked with the other arguments before any request
          // goes to Datto: the arguments then name the site as well as the device.
          const siteUid = requireQuickJobSiteUid(input.siteUid);

          // Optional allow-list (DATTO_QUICKJOB_ALLOWED_COMPONENTS), checked
          // before any request goes to Datto. Unset: every component passes.
          requireAllowedQuickJobComponent(componentUid);

          // Only a component from the account catalogue can run: no free-form
          // script, and every variable must be one it declares.
          const { variables } = await resolveQuickJobComponent(
            client,
            creds,
            componentUid,
            input.variables
          );
          // The device must be in the named site. A lookup that fails throws
          // here too, so the job never runs without this check.
          const device = await getDeviceForWrite(client, deviceUid);
          requireDeviceInSite(deviceUid, (device as { siteUid?: unknown }).siteUid, siteUid);

          // Public inputSchema keeps `variables` as a friendly key/value map
          // (a nicer calling convention for an LLM) — validateQuickJobVariables
          // converts it to the array of {name, value} pairs the live API
          // requires. See the QuickJobRequestBody comment above for why this
          // nesting exists.
          const jobRequest: QuickJobRequestBody = {
            // Datto records the API account as the job's creator and offers no
            // way to override it, so the caller's identity goes in the name -
            // the one field that reaches the console's activity list. No-op
            // when no gateway supplied one.
            jobName: attributeJobName(jobName, requestContext?.callerUpn),
            jobComponent: { componentUid, variables },
          };

          // Sent once with fetch, not through the SDK: the SDK retries a 5xx,
          // which for a quick job could start it twice (see writes.ts).
          const result = await dattoApiWrite(
            creds,
            "PUT",
            `/v2/device/${encodeURIComponent(deviceUid)}/quickjob`,
            jobRequest
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}) },
            ],
          };
        }

        case "datto_set_device_udf": {
          const input = onlyKeys(args, ["deviceUid", "udfs"]);
          const deviceUid = requireUid(input.deviceUid, "deviceUid");
          const body = validateUdfUpdate(input.udfs, hiddenUdfs);
          await getDeviceForWrite(client, deviceUid);
          await dattoApiWrite(
            creds,
            "POST",
            `/v2/device/${encodeURIComponent(deviceUid)}/udf`,
            body
          );
          // Values are not echoed: only which UDFs were set or cleared.
          const keys = Object.keys(body);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    deviceUid,
                    set: keys.filter((k) => body[k] !== ""),
                    cleared: keys.filter((k) => body[k] === ""),
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_move_device": {
          const input = onlyKeys(args, ["deviceUid", "siteUid"]);
          const deviceUid = requireUid(input.deviceUid, "deviceUid");
          const siteUid = requireUid(input.siteUid, "siteUid");
          const device = await getDeviceForWrite(client, deviceUid);
          if (device.siteUid === siteUid) {
            throw new WriteValidationError(
              `Device ${deviceUid} is already in site ${siteUid}. Nothing was changed.`
            );
          }
          let site: { uid?: string; name?: string };
          try {
            site = (await client.sites.get(siteUid)) as { uid?: string; name?: string };
          } catch (error) {
            if (isNotFound(error)) {
              throw new WriteValidationError(`No site with UID ${siteUid}. Nothing was changed.`);
            }
            throw error;
          }
          await dattoApiWrite(
            creds,
            "PUT",
            `/v2/device/${encodeURIComponent(deviceUid)}/site/${encodeURIComponent(siteUid)}`
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    deviceUid,
                    fromSiteUid: device.siteUid,
                    fromSiteName: device.siteName,
                    toSiteUid: siteUid,
                    toSiteName: site?.name,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_get_job": {
          const { jobUid } = args as { jobUid: string };
          const job = await client.jobs.get(jobUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(job ?? {}) },
            ],
          };
        }

        case "datto_get_job_components": {
          const { jobUid } = args as { jobUid: string };
          const components = await client.jobs.components(jobUid);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(components ?? []),
              },
            ],
          };
        }

        case "datto_get_job_results": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const result = await client.jobs.results(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}) },
            ],
          };
        }

        case "datto_get_job_stdout": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const stdout = await client.jobs.stdout(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(stdout ?? "") },
            ],
          };
        }

        case "datto_get_job_stderr": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const stderr = await client.jobs.stderr(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(stderr ?? "") },
            ],
          };
        }

        // The activity log is read directly (see device-jobs.ts for why the
        // SDK's activityLogs resource can't be used); per-job outcomes go
        // through the SDK's jobs resource like datto_get_job_results.
        case "datto_list_device_jobs": {
          const { deviceUid, since, until, name: jobName, max } = args as {
            deviceUid: string;
            since?: string;
            until?: string;
            name?: string;
            max?: number;
          };
          const result = await listDeviceJobs(
            creds,
            deviceUid,
            // The cached client is looked up for every job: a failed lookup does not
            // end the listing, so after a timeout the next one must not go on using
            // the client that timeout dropped.
            (jobUid) => createClient(creds).jobs.results(jobUid, deviceUid.trim()),
            { since, until, name: jobName, max }
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result) },
            ],
          };
        }

        // Read directly, like datto_list_device_jobs (see activity-logs.ts).
        case "datto_list_activity_logs": {
          const result = await listActivityLogs(creds, (args ?? {}) as ListActivityLogsOptions);
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
          };
        }

        case "datto_get_device_audit": {
          const { deviceUid, auditType = "full" } = args as {
            deviceUid: string;
            auditType?: "full" | "software";
          };

          let audit;
          if (auditType === "software") {
            audit = await client.audit.deviceSoftware(deviceUid);
          } else {
            audit = await client.audit.device(deviceUid);
          }

          return {
            content: [
              { type: "text", text: JSON.stringify(audit ?? {}) },
            ],
          };
        }

        // Read directly: the SDK reads only the first page (device-inventory.ts).
        case "datto_list_device_software": {
          const result = await listDeviceSoftware(creds, (args ?? {}) as Record<string, unknown>);
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }

        case "datto_list_device_filters": {
          const result = await listDeviceFilters(creds, (args ?? {}) as Record<string, unknown>);
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }

        // Not wrapped by the SDK yet (see src/patches.ts's header comment) -
        // these two call Datto RMM's v2 patch endpoints directly rather than
        // through `client`.
        case "datto_get_device_patches": {
          const { deviceUid } = args as { deviceUid: string };
          const result = await getDevicePatches(creds, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}) },
            ],
          };
        }

        case "datto_site_hardware": {
          const { siteUid, offset, max, listVersion } = args as {
            siteUid: string;
            offset?: number;
            max?: number;
            listVersion?: unknown;
          };
          if (!siteUid?.trim()) {
            return { content: [{ type: "text", text: "Error: siteUid must not be empty" }], isError: true };
          }
          // DATTO_SITE_HARDWARE_BUDGET_MS / DATTO_SITE_HARDWARE_PAGE_SIZE; a bad value is reported once.
          const config = siteHardwareConfig();
          warnSiteHardwareConfig(config.warnings);
          const result = await siteHardware(
            siteUid,
            {
              // One more than the limit, so a site larger than the limit is reported as truncated.
              listDevices: (signal, beforeSend) =>
                listSiteDevicesPaced(creds, siteUid, SITE_DEVICE_LIST_LIMIT + 1, signal, beforeSend),
              // One attempt per audit (dattoApiGet), not the SDK, whose 5xx retry would
              // ignore a backoff recorded by another call in the meantime. Printers and ESXi
              // hosts have their own audit routes; every other class uses the device audit.
              audit: (deviceUid, beforeSend, deviceClass) =>
                dattoApiGet(creds, `/v2/audit/${auditRouteFor(deviceClass)}/${encodeURIComponent(deviceUid)}`, beforeSend),
            },
            {
              offset,
              max,
              budgetMs: config.budgetMs,
              pageSize: config.pageSize,
              ...(typeof listVersion === "string" && listVersion.trim() ? { listVersion: listVersion.trim() } : {}),
            }
          );
          if (result.listChanged) {
            return {
              content: [{ type: "text", text: `Error: ${result.listChanged.message}

${JSON.stringify(result)}` }],
              isError: true,
            };
          }
          if (result.rateLimited) {
            // A rate limit is an error, so callers (and the host's shared limiter) back off before
            // continuing; the rows read so far are kept after the message.
            return {
              // Error results are not wrapped by applyUntrustedContentMarkers, so the partial rows
              // (device-reported hostnames and audit fields) are wrapped here.
              content: [
                {
                  type: "text",
                  text:
                    `Error: ${result.rateLimited.message}

Partial result:
` +
                    (markersEnabled()
                      ? wrapUntrustedContent("datto_site_hardware", JSON.stringify(result))
                      : JSON.stringify(result)),
                },
              ],
              isError: true,
              ...(result.rateLimited.retryAfterSeconds !== undefined
                ? { structuredContent: { error_type: "rate_limited", retry_after_seconds: result.rateLimited.retryAfterSeconds } }
                : {}),
            };
          }
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }

        case "datto_get_site_patches": {
          const { siteUid } = args as { siteUid: string };
          const result = await getSitePatches(creds, siteUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}) },
            ],
          };
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
      }
      } catch (error) {
        // rateLimitDetails makes a 429 / IP block say "HTTP 429" or "HTTP 403"
        // and "Try again in N s." whichever SDK version threw it, and gives
        // the same N as retry_after_seconds on the structured error.
        const { message, retryAfterSeconds } = rateLimitDetails(error);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
          ...(retryAfterSeconds !== undefined
            ? { structuredContent: { error_type: "rate_limited", retry_after_seconds: retryAfterSeconds } }
            : {}),
        };
      }
    })();

    return applyUntrustedContentMarkers(name, redactToolResult(result, hiddenUdfs));
  });

  return server;
}
