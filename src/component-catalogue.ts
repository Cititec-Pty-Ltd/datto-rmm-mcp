/**
 * Process-wide caches keyed by credential set: the account component
 * catalogue, and the SDK client (which holds the OAuth token).
 *
 * Datto RMM allows 600 reads a minute per account and blocks the source IP
 * when calls go on after a 429. Reading the whole component catalogue takes
 * one request per page (3-20+ for a typical account), and it used to be read
 * on every datto_run_quickjob and every filtered datto_list_components. The
 * catalogue changes a few times a month and component UIDs are stable, so it
 * is read once and reused for COMPONENT_CATALOGUE_TTL_MS. A component the
 * cached copy does not have is looked up again in a fresh read (see
 * mcp-server.ts), so one added within the hour is still found.
 */

import { createHash } from "node:crypto";
import type { Component, DattoRmmClient, Platform } from "@wyre-ai/node-datto-rmm";

/** How long a complete catalogue read is reused. */
export const COMPONENT_CATALOGUE_TTL_MS = 60 * 60_000;

/**
 * The most components a cached catalogue may hold. A larger catalogue is
 * still read in full and used for that call, but never cached.
 */
export const MAX_CATALOGUE_COMPONENTS = 20_000;

/** The most catalogues kept at once (one per credential set). */
export const MAX_CACHED_CATALOGUES = 100;

/** The most SDK clients kept at once (one per credential set). */
export const MAX_CACHED_CLIENTS = 100;

interface CredentialLike {
  apiKey: string;
  apiSecretKey: string;
  platform: Platform;
}

/**
 * A cache key for one credential set: a SHA-256 of the API URL, key and
 * secret, so no secret is held in clear as a map key. The secret is part of
 * it so a caller with the right key but a wrong secret never reuses another
 * caller's cached data or token.
 */
export function credentialCacheKey(creds: CredentialLike, apiUrl: string): string {
  return createHash("sha256")
    .update(apiUrl)
    .update("\0")
    .update(creds.apiKey)
    .update("\0")
    .update(creds.apiSecretKey)
    .digest("hex");
}

export interface CatalogueRead {
  /** Every component in the account, read to the last page. */
  components: Component[];
  /** True when this came from a read started before this call (cache hit). */
  cached: boolean;
}

const catalogueCache = new Map<string, { expires: number; value: Promise<Component[]> }>();

/**
 * Every page of the catalogue. Any failed page rejects the whole read, so a
 * partial catalogue is never returned (and so never cached).
 */
async function readCatalogue(client: DattoRmmClient): Promise<Component[]> {
  const components: Component[] = [];
  for await (const component of client.account.componentsAll()) components.push(component);
  return components;
}

/** Drops expired catalogues, then the oldest ones past MAX_CACHED_CATALOGUES - 1. */
function pruneCatalogues(now: number): void {
  for (const [key, entry] of catalogueCache) {
    if (entry.expires <= now) catalogueCache.delete(key);
  }
  while (catalogueCache.size >= MAX_CACHED_CATALOGUES) {
    const oldest = catalogueCache.keys().next().value;
    if (oldest === undefined) break;
    catalogueCache.delete(oldest);
  }
}

/**
 * The account component catalogue for this credential set. A full read of
 * at most MAX_CATALOGUE_COMPONENTS is reused for COMPONENT_CATALOGUE_TTL_MS,
 * and a read in flight is shared. A failed read, or a larger catalogue, is
 * never kept. `fresh` skips the cache and replaces it with the new read.
 */
export async function getComponentCatalogue(
  client: DattoRmmClient,
  key: string,
  options: { fresh?: boolean } = {}
): Promise<CatalogueRead> {
  const now = Date.now();
  const hit = options.fresh ? undefined : catalogueCache.get(key);
  if (hit && hit.expires > now) return { components: await hit.value, cached: true };

  const value = readCatalogue(client);
  catalogueCache.delete(key);
  pruneCatalogues(now);
  catalogueCache.set(key, { expires: now + COMPONENT_CATALOGUE_TTL_MS, value });
  const drop = () => {
    if (catalogueCache.get(key)?.value === value) catalogueCache.delete(key);
  };
  value.then((c) => (c.length > MAX_CATALOGUE_COMPONENTS ? drop() : undefined), drop);
  return { components: await value, cached: false };
}

/** How many catalogues are cached. For tests. */
export function cachedCatalogueCountForTests(): number {
  return catalogueCache.size;
}

const clientCache = new Map<string, DattoRmmClient>();

/**
 * One SDK client per credential set, so its OAuth token (refreshed by the
 * SDK five minutes before expiry, and after a 401) and its rate-limit state
 * carry over from call to call instead of a new token being fetched on
 * every tool call. The oldest client is dropped past MAX_CACHED_CLIENTS.
 */
export function cachedClient(key: string, create: () => DattoRmmClient): DattoRmmClient {
  const hit = clientCache.get(key);
  if (hit) return hit;
  const client = create();
  if (clientCache.size >= MAX_CACHED_CLIENTS) {
    const oldest = clientCache.keys().next().value;
    if (oldest !== undefined) clientCache.delete(oldest);
  }
  clientCache.set(key, client);
  return client;
}

/**
 * Drops `client` from the cache, so the next `cachedClient` call for `key`
 * builds a new one. Used when a call through `client` timed out (see
 * sdk-timeout.ts). Only that very client is dropped: a second timeout on a
 * client already replaced does nothing, so calls that time out together
 * cause one new client, not one each.
 */
export function evictCachedClient(key: string, client: DattoRmmClient): void {
  if (clientCache.get(key) === client) clientCache.delete(key);
}

/** How many SDK clients are cached. For tests. */
export function cachedClientCountForTests(): number {
  return clientCache.size;
}

/** Empties both caches. For tests. */
export function clearCredentialCachesForTests(): void {
  catalogueCache.clear();
  clientCache.clear();
}
