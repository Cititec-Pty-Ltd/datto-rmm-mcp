/**
 * Request timeout for calls made through the Datto RMM SDK client
 * (`@wyre-ai/node-datto-rmm`).
 *
 * The SDK calls `fetch` with no AbortSignal and takes no custom `fetch`, so a
 * connection Datto accepts and then never answers would hold a tool call
 * open. `withSdkTimeouts` wraps the client once, where it is created: every
 * method of every resource (`client.devices.get`, `client.account.sitesAll`,
 * ...) then gives up after DATTO_REQUEST_TIMEOUT_MS, the same limit as the
 * server's direct calls (request-timeout.ts).
 *
 * LIMITS
 * - The wait is stopped, the request is not cancelled. Without a signal to
 *   pass, the SDK's request stays open in the background until it answers or
 *   the runtime drops it; its result is discarded.
 * - A promise-returning method is timed as a whole: the token request (when
 *   one is needed), the SDK's own throttle delay, the request, the reading of
 *   its body, and the SDK's single retry of a 5xx or 401.
 * - A paginated `*All()` helper is timed per page, not overall: each wait for
 *   the next item gets a fresh timeout, and only a wait that has to fetch a
 *   page takes any time. A long listing whose pages each answer in time is
 *   never cut off, however many pages it has.
 *
 * A TIMEOUT RETIRES THE CLIENT
 * - The SDK shares one token request between all calls on a client
 *   (`AuthManager.refreshPromise`). If that request is the one that never
 *   answers, every later call on the same client waits on it and times out
 *   too, for as long as the runtime keeps the request open.
 * - So `withSdkTimeouts` takes an `onTimeout` callback, called each time a
 *   wait is ended by the timeout (never for an error the SDK itself throws:
 *   404, 429, 5xx, a failed sign-in). The server uses it to drop the client
 *   from its cache, so the next tool call builds a new client, which makes its
 *   own token request. The wrapper cannot see which request hung, so any
 *   timeout retires the client.
 * - The call that timed out still fails, with the same error as before.
 *
 * Nothing is retried here. A timed-out read is an error
 * (DattoRequestTimeoutError). A timed-out write means the outcome is unknown
 * (DattoWriteOutcomeUnknownError), exactly as for the direct writes in
 * writes.ts. Any method not listed in SDK_READS is treated as a write, so a
 * method this file does not know can never be reported as a harmless read.
 */

import { DattoRequestTimeoutError, failAfterTimeout } from "./request-timeout.js";
import { DattoWriteOutcomeUnknownError } from "./writes.js";

/** What a timeout error names as the HTTP method, since the SDK hides the real one. */
const SDK_CALL = "SDK call";

/** The SDK methods (as `resource.method`) that only read. Everything else is a write. */
const SDK_READS: ReadonlySet<string> = new Set([
  "account.get",
  "account.users",
  "account.sites",
  "account.sitesAll",
  "account.dnetSiteMappings",
  "account.dnetSiteMappingsAll",
  "account.devices",
  "account.devicesAll",
  "account.components",
  "account.componentsAll",
  "account.alertsOpen",
  "account.alertsOpenAll",
  "account.alertsResolved",
  "account.alertsResolvedAll",
  "account.variables",
  "sites.get",
  "sites.devices",
  "sites.devicesAll",
  "sites.networkInterfaces",
  "sites.networkInterfacesAll",
  "sites.settings",
  "sites.filters",
  "sites.alertsOpen",
  "sites.alertsOpenAll",
  "sites.alertsResolved",
  "sites.alertsResolvedAll",
  "sites.variables",
  "devices.get",
  "devices.getById",
  "devices.getByMac",
  "devices.alertsOpen",
  "devices.alertsOpenAll",
  "devices.alertsResolved",
  "devices.alertsResolvedAll",
  "alerts.get",
  "audit.device",
  "audit.deviceSoftware",
  "audit.deviceByMac",
  "audit.esxiHost",
  "audit.printer",
  "jobs.get",
  "jobs.results",
  "jobs.stdout",
  "jobs.stderr",
  "jobs.components",
  "filters.defaults",
  "filters.custom",
  "system.status",
  "system.requestRate",
  "system.pagination",
  "activityLogs.list",
  "activityLogs.listAll",
]);

/** Called when a wait is ended by the timeout. See "A TIMEOUT RETIRES THE CLIENT" above. */
export type OnSdkTimeout = () => void;

/** Runs `onTimeout`; whatever it does, the caller still gets the timeout error. */
function notify(onTimeout: OnSdkTimeout | undefined): void {
  try {
    onTimeout?.();
  } catch {
    // The timeout error is what the caller must see.
  }
}

/** The error for a timed-out `call` (`resource.method`). */
function timeoutErrorFor(call: string, detail = ""): Error {
  return SDK_READS.has(call)
    ? new DattoRequestTimeoutError(SDK_CALL, `${call}${detail}`)
    : new DattoWriteOutcomeUnknownError(SDK_CALL, call);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    !!value &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

/**
 * The SDK's paginated iterable with a fresh timeout on every wait for the
 * next item. Items already fetched come back at once; a wait that needs the
 * next page takes as long as that page, so this is a per-page timeout.
 */
function timedPages(source: AsyncIterable<unknown>, call: string, notifyTimeout?: OnSdkTimeout) {
  const onTimeout = (): Error => {
    notify(notifyTimeout);
    return timeoutErrorFor(call, " (one page)");
  };
  const timed = {
    [Symbol.asyncIterator](): AsyncIterableIterator<unknown> {
      const pages = source[Symbol.asyncIterator]();
      return {
        next: () => failAfterTimeout(pages.next(), onTimeout),
        return: (value?: unknown) =>
          pages.return
            ? failAfterTimeout(pages.return(value), onTimeout)
            : Promise.resolve({ done: true as const, value }),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
    /** As the SDK's own `toArray()`, but through the timed iterator. */
    async toArray(): Promise<unknown[]> {
      const items: unknown[] = [];
      for await (const item of timed) items.push(item);
      return items;
    },
  };
  return timed;
}

/** `resource` with every method's result put under the timeout. */
function timedResource<R extends object>(
  resource: R,
  resourceName: string,
  onTimeout?: OnSdkTimeout
): R {
  const methods = new Map<string, unknown>();
  return new Proxy(resource, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof prop !== "string" || typeof value !== "function") return value;
      let method = methods.get(prop);
      if (!method) {
        const call = `${resourceName}.${prop}`;
        method = (...args: unknown[]): unknown => {
          const result: unknown = Reflect.apply(value, target, args);
          if (isThenable(result)) {
            return failAfterTimeout(result, () => {
              notify(onTimeout);
              return timeoutErrorFor(call);
            });
          }
          if (isAsyncIterable(result)) return timedPages(result, call, onTimeout);
          return result;
        };
        methods.set(prop, method);
      }
      return method;
    },
  });
}

/**
 * `client` with a timeout on every call of every resource. Used once, where
 * the SDK client is created; see the header comment for what it can and
 * cannot do. The client's own methods (`getConfig`, `invalidateToken`) make
 * no request and pass straight through.
 *
 * `onTimeout`, when given, is called each time a call through the returned
 * client is ended by the timeout, before that call rejects. It is not called
 * for any other failure.
 */
export function withSdkTimeouts<C extends object>(client: C, onTimeout?: OnSdkTimeout): C {
  const resources = new Map<string, object>();
  return new Proxy(client, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof prop !== "string") return value;
      if (typeof value === "function") return value.bind(target) as unknown;
      if (!value || typeof value !== "object") return value;
      let resource = resources.get(prop);
      if (!resource) {
        resource = timedResource(value, prop, onTimeout);
        resources.set(prop, resource);
      }
      return resource;
    },
  });
}
