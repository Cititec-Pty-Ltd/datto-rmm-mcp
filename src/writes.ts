/**
 * Datto RMM write calls and the input checks that run before them.
 *
 * WHY WRITES DO NOT GO THROUGH THE SDK
 * `@wyre-ai/node-datto-rmm` retries any 5xx once, whatever the method. For a
 * read that is harmless; for `PUT /device/{uid}/quickjob` it can start the
 * same job twice (Datto answers 500 for several job failures, including a
 * component Level above the API user's role). Every write here is therefore
 * sent exactly once with `fetch`:
 *   - 429: never retried; fails with "Try again in N s." (DattoRateLimitedError).
 *   - 403 that says the IP is blocked: never retried; reported as a rate limit.
 *   - 401: never retried; the cached token is dropped so the NEXT call gets a
 *     fresh one, but this write is reported as failed, not re-sent.
 *   - 5xx and anything else: reported as failed, never re-sent.
 *   - No complete answer within the request timeout (request-timeout.ts):
 *     never re-sent, and reported as OUTCOME UNKNOWN, because Datto may have
 *     received the request and acted on it (DattoWriteOutcomeUnknownError).
 *
 * WHY THE CHECKS
 * On a gateway that gates writes behind human approval, the approver sees the
 * arguments, not what Datto will do with them. These checks make the
 * arguments mean exactly one thing: a quick job names an existing component
 * from the account's catalogue (no free-form script), every variable is one
 * the component declares, the job names the site its device is in (and is
 * refused when the device is not in it), and a UDF listed in
 * DATTO_HIDDEN_UDFS can never be written or echoed back. Where DATTO_QUICKJOB_ALLOWED_COMPONENTS is set, a
 * quick job can also only name a component on that list.
 */

import type { DattoCredentials } from "./mcp-server.js";
import { PLATFORM_URLS, forgetAccessToken, getAccessToken } from "./patches.js";
import {
  DattoRateLimitedError,
  IP_BLOCK_WAIT_SECONDS,
  RATE_LIMIT_WAIT_SECONDS,
  retryAfterSeconds,
} from "./rate-limit.js";
import { DATTO_REQUEST_TIMEOUT_MS, reportTimeout, requestTimeoutSignal } from "./request-timeout.js";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Bad tool input. Reported to the caller as is; nothing was sent to Datto. */
export class WriteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteValidationError";
  }
}

/** Datto blocked this IP after rate-limit violations (HTTP 403). Duck-typed by rate-limit.ts. */
export class DattoIpBlockedError extends Error {
  readonly statusCode = 403;
  readonly cooldownMs: number;

  constructor(path: string, seconds: number = IP_BLOCK_WAIT_SECONDS) {
    super(
      `Datto RMM blocked this IP after rate-limit violations (HTTP 403 Forbidden). Not retried. ` +
        `Try again in ${seconds} s. Detail: ${path}`
    );
    // rate-limit.ts recognises an IP block by this name.
    this.name = "DattoRmmIpBlockedError";
    this.cooldownMs = seconds * 1000;
  }
}

/**
 * A write that got no complete answer within the request timeout. Whether
 * Datto carried it out is not known, so it must be checked in Datto RMM
 * before anyone sends it again. Never retried here.
 */
export class DattoWriteOutcomeUnknownError extends Error {
  constructor(method: string, path: string) {
    const check = /\/quickjob$/.test(path)
      ? "Check the job in Datto RMM (the device's jobs, or datto_list_device_jobs) before retrying: running it again could start the same job twice."
      : "Check the result in Datto RMM before retrying.";
    super(
      `Datto RMM ${method} ${path} timed out after ${DATTO_REQUEST_TIMEOUT_MS / 1000} s. Outcome unknown: ` +
        `Datto may have received the request and acted on it. Not retried. ${check}`
    );
    this.name = "DattoWriteOutcomeUnknownError";
  }
}

// ---------------------------------------------------------------------------
// One-shot write
// ---------------------------------------------------------------------------

/** Longest slice of a Datto error body put in a tool error. */
const MAX_ERROR_BODY = 300;

/**
 * Sends one write request to the Datto RMM API and returns the parsed JSON
 * body ({} when empty). Never retries (see the header comment). A timeout of
 * the token request means nothing was written (DattoRequestTimeoutError); a
 * timeout of the write itself, or of reading its answer, means the outcome is
 * unknown (DattoWriteOutcomeUnknownError).
 *
 * @param creds - Datto credentials for this request.
 * @param method - HTTP method.
 * @param path - API path below /api, e.g. `/v2/alert/{uid}/resolve`.
 * @param body - JSON body, if any.
 */
export async function dattoApiWrite(
  creds: DattoCredentials,
  method: "POST" | "PUT",
  path: string,
  body?: unknown
): Promise<unknown> {
  const url = `${PLATFORM_URLS[creds.platform]}/api${path}`;
  const token = await getAccessToken(creds);
  // The timeout covers the request and the reading of its body.
  const { response, text } = await reportTimeout(
    async () => {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: requestTimeoutSignal(),
      });
      return { response, text: await response.text() };
    },
    () => new DattoWriteOutcomeUnknownError(method, path)
  );

  if (response.status === 429) {
    throw new DattoRateLimitedError(
      path,
      retryAfterSeconds(response.headers.get("retry-after")) ?? RATE_LIMIT_WAIT_SECONDS
    );
  }

  if (response.status === 403 && /rate|blocked/i.test(text)) {
    throw new DattoIpBlockedError(path);
  }
  if (response.status === 401) {
    forgetAccessToken(creds);
  }
  if (!response.ok) {
    throw new Error(
      `Datto RMM ${method} ${path} failed: HTTP ${response.status} ${response.statusText}. Not retried.` +
        (text.trim() ? ` Detail: ${text.trim().slice(0, MAX_ERROR_BODY)}` : "")
    );
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { response: text.slice(0, MAX_ERROR_BODY) };
  }
}

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------

/** Datto UIDs are GUIDs; this also keeps a value from changing the URL path. */
const UID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** Control characters other than tab, CR and LF. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const MAX_JOB_NAME_LENGTH = 100;
export const MAX_VARIABLE_VALUE_LENGTH = 1024;
export const MAX_UDF_VALUE_LENGTH = 255;
export const MAX_UDF_NUMBER = 300;

/** Throws unless `args` is an object with only the listed keys. */
export function onlyKeys(args: unknown, allowed: string[]): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new WriteValidationError("Arguments must be an object.");
  }
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw new WriteValidationError(
      `Unknown argument(s): ${extra.join(", ")}. Allowed: ${allowed.join(", ")}.`
    );
  }
  return args as Record<string, unknown>;
}

/** Returns a trimmed UID, or throws when it is missing or not UID-shaped. */
export function requireUid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UID_RE.test(value.trim())) {
    throw new WriteValidationError(`${field} must be a Datto UID (letters, digits and dashes).`);
  }
  return value.trim();
}

/**
 * The site a quick job names, or throws. A quick job must say which site its
 * device is in, so a missing siteUid is refused here, before any request.
 */
export function requireQuickJobSiteUid(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    throw new WriteValidationError(
      "siteUid is required: give the UID of the site the device is in (see datto_get_device or datto_find_device). " +
        "Nothing was run and no request was sent."
    );
  }
  return requireUid(value, "siteUid");
}

/**
 * Throws unless the device, as Datto reports it, is in the named site. UIDs
 * are compared without regard to case. A device whose site Datto does not
 * report is refused as well: the check could not be done, so nothing runs.
 *
 * @param deviceUid - The device the job is for.
 * @param actualSiteUid - `siteUid` from the device record just read from Datto.
 * @param siteUid - The site the caller named.
 */
export function requireDeviceInSite(deviceUid: string, actualSiteUid: unknown, siteUid: string): void {
  if (typeof actualSiteUid !== "string" || !actualSiteUid.trim()) {
    throw new WriteValidationError(
      `Could not confirm that device ${deviceUid} is in site ${siteUid}: Datto RMM did not report the device's site. Nothing was run.`
    );
  }
  if (actualSiteUid.trim().toLowerCase() !== siteUid.toLowerCase()) {
    throw new WriteValidationError(
      `Device ${deviceUid} is not in site ${siteUid}; it is in site ${actualSiteUid.trim()}. Nothing was run.`
    );
  }
}

/** Returns a trimmed job name, or throws. */
export function requireJobName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new WriteValidationError("jobName must be a non-empty string.");
  }
  const name = value.trim();
  if (name.length > MAX_JOB_NAME_LENGTH) {
    throw new WriteValidationError(`jobName must be at most ${MAX_JOB_NAME_LENGTH} characters.`);
  }
  if (CONTROL_RE.test(name) || /[\r\n]/.test(name)) {
    throw new WriteValidationError("jobName must not contain control characters or line breaks.");
  }
  return name;
}

/** Name of the optional quick-job component allow-list. */
export const QUICKJOB_ALLOWED_COMPONENTS_ENV = "DATTO_QUICKJOB_ALLOWED_COMPONENTS";

/**
 * The component UIDs quick jobs are limited to, from
 * DATTO_QUICKJOB_ALLOWED_COMPONENTS (comma separated; spaces and semicolons
 * also separate), lower-cased. Returns undefined when the variable is unset
 * or blank: then there is no allow-list and any catalogue component may run.
 *
 * Once the variable has a value the list applies, even if no item in it is a
 * usable UID (for example `none`): an item that is not UID-shaped can never
 * match a component, so a mistyped list refuses jobs instead of allowing all.
 */
export function quickJobAllowedComponents(
  env: Record<string, string | undefined> = process.env
): Set<string> | undefined {
  const raw = env[QUICKJOB_ALLOWED_COMPONENTS_ENV];
  if (raw === undefined || !raw.trim()) return undefined;
  const allowed = new Set<string>();
  for (const item of raw.split(/[\s,;]+/)) {
    if (UID_RE.test(item)) allowed.add(item.toLowerCase());
  }
  return allowed;
}

/**
 * Throws unless the component may run as a quick job on this server. With no
 * allow-list configured every component passes. Runs before anything is sent
 * to Datto. The error names the setting but never lists the allowed UIDs.
 */
export function requireAllowedQuickJobComponent(
  componentUid: string,
  env: Record<string, string | undefined> = process.env
): void {
  const allowed = quickJobAllowedComponents(env);
  if (allowed === undefined || allowed.has(componentUid.toLowerCase())) return;
  throw new WriteValidationError(
    `Component ${componentUid} is not on this server's quick-job allow-list (${QUICKJOB_ALLOWED_COMPONENTS_ENV}). ` +
      "Nothing was run and no request was sent. An administrator of this server can add the component to the list."
  );
}

/** One variable a component declares, read defensively from the raw API shape. */
export interface DeclaredVariable {
  name: string;
  type?: string;
  options?: string[];
}

/** The declared variables of a raw component; entries without a name are skipped. */
export function declaredVariables(component: { variables?: unknown }): DeclaredVariable[] {
  if (!Array.isArray(component.variables)) return [];
  const out: DeclaredVariable[] = [];
  for (const raw of component.variables) {
    const v = (raw ?? {}) as Record<string, unknown>;
    if (typeof v.name !== "string" || !v.name) continue;
    const decl: DeclaredVariable = { name: v.name };
    if (typeof v.type === "string") decl.type = v.type;
    const opts = v.selectionOptions ?? v.options ?? v.selections;
    if (Array.isArray(opts)) {
      const values = opts
        .map((o) =>
          typeof o === "string"
            ? o
            : o && typeof o === "object"
              ? (o as Record<string, unknown>).value ?? (o as Record<string, unknown>).name
              : undefined
        )
        .filter((o): o is string => typeof o === "string");
      if (values.length > 0) decl.options = values;
    }
    out.push(decl);
  }
  return out;
}

/**
 * Checks the quick-job `variables` map against the component's declared
 * variables and returns the {name, value} array the API expects.
 *
 * - Each name must be one the component declares (exact match). A near miss
 *   in case is reported with the declared spelling.
 * - Values are strings, at most MAX_VARIABLE_VALUE_LENGTH characters, with no
 *   control characters (tab and line breaks are allowed).
 * - A boolean variable takes "true" or "false"; a selection variable one of
 *   its options (when the API lists them).
 */
export function validateQuickJobVariables(
  variables: unknown,
  component: { name?: string; variables?: unknown }
): { name: string; value: string }[] {
  if (variables === undefined || variables === null) return [];
  if (typeof variables !== "object" || Array.isArray(variables)) {
    throw new WriteValidationError("variables must be an object of name/value strings.");
  }
  const declared = declaredVariables(component);
  const byName = new Map(declared.map((d) => [d.name, d]));
  const out: { name: string; value: string }[] = [];
  for (const [name, value] of Object.entries(variables as Record<string, unknown>)) {
    const decl = byName.get(name);
    if (!decl) {
      const near = declared.find((d) => d.name.toLowerCase() === name.toLowerCase());
      const known = declared.map((d) => d.name).join(", ") || "none";
      throw new WriteValidationError(
        `Component "${component.name ?? "?"}" has no variable "${name}".` +
          (near ? ` Did you mean "${near.name}"?` : "") +
          ` Its variables: ${known}.`
      );
    }
    if (typeof value !== "string") {
      throw new WriteValidationError(`Variable "${name}" must be a string.`);
    }
    if (value.length > MAX_VARIABLE_VALUE_LENGTH) {
      throw new WriteValidationError(
        `Variable "${name}" must be at most ${MAX_VARIABLE_VALUE_LENGTH} characters.`
      );
    }
    if (CONTROL_RE.test(value)) {
      throw new WriteValidationError(`Variable "${name}" must not contain control characters.`);
    }
    if (decl.type && /bool/i.test(decl.type) && !/^(true|false)$/i.test(value)) {
      throw new WriteValidationError(`Variable "${name}" is a boolean: use "true" or "false".`);
    }
    if (decl.options && !decl.options.includes(value)) {
      throw new WriteValidationError(
        `Variable "${name}" must be one of: ${decl.options.join(", ")}.`
      );
    }
    out.push({ name, value });
  }
  return out;
}

/**
 * Checks a UDF update and returns the body for `POST /v2/device/{uid}/udf`.
 *
 * Keys are `udfN` (or just `N`), 1..MAX_UDF_NUMBER. A UDF listed in
 * DATTO_HIDDEN_UDFS is refused. Refusal is fail-closed: when
 * DATTO_HIDDEN_UDFS is not set at all, nothing is written (set it to
 * "none" when no UDF holds a secret). An empty string clears the UDF.
 */
export function validateUdfUpdate(
  udfs: unknown,
  hidden: Set<string>,
  env: Record<string, string | undefined> = process.env
): Record<string, string> {
  if (env.DATTO_HIDDEN_UDFS === undefined) {
    throw new WriteValidationError(
      "Refusing to write UDFs: DATTO_HIDDEN_UDFS is not set on this server, so it cannot tell which UDFs hold secrets. " +
        'Set it (for example "3,4,28", or "none") and restart.'
    );
  }
  if (!udfs || typeof udfs !== "object" || Array.isArray(udfs)) {
    throw new WriteValidationError('udfs must be an object such as {"udf5": "value"}.');
  }
  const entries = Object.entries(udfs as Record<string, unknown>);
  if (entries.length === 0) {
    throw new WriteValidationError("udfs must name at least one UDF.");
  }
  const body: Record<string, string> = {};
  for (const [rawKey, value] of entries) {
    const m = /^(?:udf)?(\d{1,3})$/i.exec(rawKey.trim());
    const n = m ? Number(m[1]) : NaN;
    if (!m || n < 1 || n > MAX_UDF_NUMBER) {
      throw new WriteValidationError(
        `"${rawKey}" is not a UDF. Use udf1 to udf${MAX_UDF_NUMBER}.`
      );
    }
    const key = `udf${n}`;
    if (hidden.has(key)) {
      // The value is never repeated back, not even in the error.
      throw new WriteValidationError(
        `${key} is a hidden UDF (DATTO_HIDDEN_UDFS) and cannot be written through this server.`
      );
    }
    if (key in body) {
      throw new WriteValidationError(`${key} is listed twice.`);
    }
    if (typeof value !== "string") {
      throw new WriteValidationError(`${key} must be a string ("" clears it).`);
    }
    if (value.length > MAX_UDF_VALUE_LENGTH) {
      throw new WriteValidationError(`${key} must be at most ${MAX_UDF_VALUE_LENGTH} characters.`);
    }
    if (CONTROL_RE.test(value) || /[\r\n]/.test(value)) {
      throw new WriteValidationError(`${key} must not contain control characters or line breaks.`);
    }
    body[key] = value;
  }
  return body;
}
