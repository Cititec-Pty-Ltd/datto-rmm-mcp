/**
 * Device software, device filters, and filter-scoped device lists.
 *
 *   GET /v2/audit/device/{deviceUid}/software?max=..   -> { pageDetails, software: [{ name, version }] }
 *   GET /v2/filter/default-filters?max=..              -> { pageDetails, filters: [Filter] }
 *   GET /v2/filter/custom-filters?max=..               -> { pageDetails, filters: [Filter] }
 *   GET /v2/site/{siteUid}/filters?max=..              -> { pageDetails, filters: [Filter] }
 *   GET /v2/account/devices?filterId=..&max=..         -> { pageDetails, devices: [Device] }
 *   GET /v2/site/{siteUid}/devices?filterId=..&max=..  -> { pageDetails, devices: [Device] }
 *
 * Paths, parameters and schemas as documented in Datto RMM's OpenAPI spec
 * (`/api/v3/api-docs`, checked 2026-11-29): `Filter` is { id, name,
 * description, type: rmm_default | custom | site, dateCreate, lastUpdated };
 * `Software` is { name, version }; every list is paged with
 * `pageDetails.nextPageUrl`. The software endpoint only serves the "device"
 * device class (not ESXi hosts, printers or network devices). `filterId`
 * exists only on the two device lists - the alert and activity-log endpoints
 * take no filter parameter.
 *
 * Called directly rather than through the SDK: its `audit.deviceSoftware`
 * and `filters.*` read only the first page, and its paginated device lists
 * drop every parameter except page/max, so `filterId` never reaches Datto.
 */

import type { DattoCredentials } from "./mcp-server.js";
import { dattoApiGet } from "./patches.js";

/** Rows per request (Datto's documented maximum page size). */
const PAGE_SIZE = 250;
/** Pages read per call at most, to stay well inside Datto's read limit. */
export const MAX_PAGES = 20;

export const DEFAULT_MAX_SOFTWARE = 100;
export const MAX_MAX_SOFTWARE = 500;
const MAX_NAME_CHARS = 100;

interface PageDetails {
  count?: number;
  totalCount?: number;
  nextPageUrl?: string | null;
}

/** Thrown for bad input; reported to the caller as-is. */
export class InventoryInputError extends Error {}

function requireText(value: unknown, field: string, maxChars = 200): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new InventoryInputError(`${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxChars) {
    throw new InventoryInputError(`${field} must be at most ${maxChars} characters`);
  }
  return trimmed;
}

function optionalName(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requireText(value, "name", MAX_NAME_CHARS).toLowerCase();
}

function boundedInt(value: unknown, field: string, def: number, min: number, maxValue: number): number {
  if (value === undefined || value === null) return def;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new InventoryInputError(`${field} must be a whole number of at least ${min}`);
  }
  return Math.min(value, maxValue);
}

/** A Datto filter id: a positive integer (int64 in the spec). */
export function requireFilterId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new InventoryInputError("filterId must be a positive whole number (the id from datto_list_device_filters)");
  }
  return value;
}

/**
 * Reads pages by following `nextPageUrl` until `enough` says stop, there are
 * no more pages, or MAX_PAGES is reached.
 */
async function readPages<T>(
  creds: DattoCredentials,
  firstPath: string,
  itemsKey: string,
  enough: (items: T[]) => boolean = () => false
): Promise<{ items: T[]; totalCount?: number; truncated: boolean }> {
  const items: T[] = [];
  let next: string | null | undefined = firstPath;
  let totalCount: number | undefined;
  let pages = 0;
  while (next && pages < MAX_PAGES) {
    const page: Record<string, unknown> & { pageDetails?: PageDetails } = await dattoApiGet(creds, next);
    pages++;
    if (totalCount === undefined && typeof page.pageDetails?.totalCount === "number") {
      totalCount = page.pageDetails.totalCount;
    }
    const rows = page[itemsKey];
    if (Array.isArray(rows)) items.push(...(rows as T[]));
    next = page.pageDetails?.nextPageUrl;
    if (enough(items)) return { items, totalCount, truncated: false };
  }
  return { items, totalCount, truncated: Boolean(next) };
}

// ---------------------------------------------------------------------------
// datto_list_device_software
// ---------------------------------------------------------------------------

export interface SoftwareRow {
  name?: string;
  version?: string;
}

export interface DeviceSoftwareResult {
  deviceUid: string;
  /** Software entries Datto holds for the device. */
  totalCount?: number;
  /** Entries matching `name` (all entries read, without it). */
  matched: number;
  returned: number;
  offset: number;
  software: SoftwareRow[];
  /** Pass as `offset` to get the next entries. */
  nextOffset?: number;
  notes?: string[];
}

export interface ListDeviceSoftwareOptions {
  deviceUid?: unknown;
  name?: unknown;
  offset?: unknown;
  max?: unknown;
}

/**
 * A device's audited software, optionally narrowed by a case-insensitive
 * substring of the name, `max` entries from `offset`.
 */
export async function listDeviceSoftware(
  creds: DattoCredentials,
  options: ListDeviceSoftwareOptions
): Promise<DeviceSoftwareResult> {
  const deviceUid = requireText(options.deviceUid, "deviceUid");
  const name = optionalName(options.name);
  const offset = boundedInt(options.offset, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const max = boundedInt(options.max, "max", DEFAULT_MAX_SOFTWARE, 1, MAX_MAX_SOFTWARE);

  // Without a name filter only the pages up to offset+max are needed; with
  // one, every page is read so a match on a later page is not missed.
  const { items, totalCount, truncated } = await readPages<SoftwareRow>(
    creds,
    `/v2/audit/device/${encodeURIComponent(deviceUid)}/software?max=${PAGE_SIZE}`,
    "software",
    name ? undefined : (rows) => rows.length > offset + max
  );

  const matches = (
    name ? items.filter((s) => typeof s.name === "string" && s.name.toLowerCase().includes(name)) : items
  ).map((s) => ({ name: s.name, version: s.version }));

  const software = matches.slice(offset, offset + max);
  const result: DeviceSoftwareResult = {
    deviceUid,
    totalCount,
    matched: matches.length,
    returned: software.length,
    offset,
    software,
  };
  const end = offset + software.length;
  if (end < matches.length) result.nextOffset = end;
  if (truncated) {
    // Only reachable on a device with more than MAX_PAGES * PAGE_SIZE entries.
    result.notes = [
      `Read only the first ${items.length} of ${totalCount ?? "more"} entries (${MAX_PAGES} pages); entries beyond them are not included.`,
    ];
  }
  return result;
}

// ---------------------------------------------------------------------------
// datto_list_device_filters
// ---------------------------------------------------------------------------

export interface FilterRow {
  id?: number;
  name?: string;
  description?: string;
  /** rmm_default, custom or site. */
  type?: string;
  lastUpdated?: string;
}

export interface DeviceFiltersResult {
  returned: number;
  filters: FilterRow[];
  notes?: string[];
}

export const FILTER_SCOPES = ["all", "default", "custom", "site"] as const;
export type FilterScope = (typeof FILTER_SCOPES)[number];

export interface ListDeviceFiltersOptions {
  scope?: unknown;
  siteUid?: unknown;
  name?: unknown;
}

function compactFilter(f: Record<string, unknown>): FilterRow {
  const row: FilterRow = {};
  if (typeof f.id === "number") row.id = f.id;
  if (typeof f.name === "string") row.name = f.name;
  if (typeof f.description === "string" && f.description.trim()) row.description = f.description.slice(0, 300);
  if (typeof f.type === "string") row.type = f.type;
  if (typeof f.lastUpdated === "string") row.lastUpdated = f.lastUpdated;
  return row;
}

/**
 * Device filters the API user can see: default and custom (account-wide),
 * and a site's own filters when `siteUid` is given.
 */
export async function listDeviceFilters(
  creds: DattoCredentials,
  options: ListDeviceFiltersOptions
): Promise<DeviceFiltersResult> {
  const scope = (options.scope ?? "all") as FilterScope;
  if (!FILTER_SCOPES.includes(scope)) {
    throw new InventoryInputError(`scope must be one of ${FILTER_SCOPES.join(", ")}`);
  }
  const siteUid =
    options.siteUid === undefined || options.siteUid === null || options.siteUid === ""
      ? undefined
      : requireText(options.siteUid, "siteUid");
  if (scope === "site" && !siteUid) {
    throw new InventoryInputError('siteUid is required when scope is "site"');
  }
  const name = optionalName(options.name);

  const sources: string[] = [];
  if (scope === "all" || scope === "default") sources.push(`/v2/filter/default-filters?max=${PAGE_SIZE}`);
  if (scope === "all" || scope === "custom") sources.push(`/v2/filter/custom-filters?max=${PAGE_SIZE}`);
  if (siteUid && (scope === "all" || scope === "site")) {
    sources.push(`/v2/site/${encodeURIComponent(siteUid)}/filters?max=${PAGE_SIZE}`);
  }

  const filters: FilterRow[] = [];
  const notes: string[] = [];
  for (const path of sources) {
    const { items, truncated } = await readPages<Record<string, unknown>>(creds, path, "filters");
    filters.push(...items.map(compactFilter));
    if (truncated) notes.push(`Stopped after ${MAX_PAGES} pages of ${path.split("?")[0]}.`);
  }
  if (scope === "all" && !siteUid) {
    notes.push("Site filters are listed only when siteUid is given.");
  }

  const matches = name ? filters.filter((f) => f.name?.toLowerCase().includes(name)) : filters;
  return { returned: matches.length, filters: matches, ...(notes.length ? { notes } : {}) };
}

// ---------------------------------------------------------------------------
// datto_list_devices with filterId
// ---------------------------------------------------------------------------

/**
 * Devices matching a device filter, account-wide or within one site, up to
 * `max`. Full device records, as datto_list_devices returns without a filter.
 * `truncated` is set when the page cap stopped the read before `max` was
 * reached and Datto still had more devices.
 */
export async function listDevicesByFilter(
  creds: DattoCredentials,
  filterId: number,
  max: number,
  siteUid?: string
): Promise<{ devices: unknown[]; truncated?: { read: number; totalCount?: number } }> {
  const base = siteUid ? `/v2/site/${encodeURIComponent(siteUid)}/devices` : "/v2/account/devices";
  const { items, totalCount, truncated } = await readPages<unknown>(
    creds,
    `${base}?filterId=${encodeURIComponent(String(filterId))}&max=${Math.min(PAGE_SIZE, max)}`,
    "devices",
    (rows) => rows.length >= max
  );
  const devices = items.slice(0, max);
  return truncated ? { devices, truncated: { read: devices.length, totalCount } } : { devices };
}
