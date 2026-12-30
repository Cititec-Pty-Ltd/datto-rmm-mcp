## [Unreleased]

### Added

- **Monitor responses in `datto_list_device_jobs`.** A component run by a
  monitor as its response, or by Software Management, is not a job and was left
  out. These runs are now listed apart in `responses`, with the component, time,
  result and whether there was output. Datto's API has no endpoint for that
  output, so a note says where to read it. The call makes one more activity-log
  request; if that request fails, the jobs are still returned with a note.

### Security

- **Hidden UDFs are hidden in every tool result.** `DATTO_HIDDEN_UDFS` applied
  only to device results. It now covers alerts, audits, resolve responses, job
  output and error text too, in one place that every result passes through. An
  entry that is not a UDF number (1-300, or `none`) now stops every tool until
  it is fixed; it used to be ignored, which could show a field meant to be hidden.
- **Activity log details hide secrets.** Values in `datto_list_activity_logs`
  `details` whose name looks like a credential (password, secret, token, API key
  and similar), and UDF values, are returned as `[hidden]`.
- **Multi-line and quoted secrets are hidden whole.** In activity log text, a
  secret over several lines, such as a private key, was hidden on its first line
  only. A quoted value that holds an escaped or doubled quote was hidden only up
  to that quote, there and for hidden UDFs. Unquoted secrets in activity log text
  are now hidden to the end of the text.

- **Alpine packages are upgraded when the image is built.** The `node:26-alpine`
  base image still ships busybox 1.38.0-r9, which has CVE-2026-124747 (high) and
  three lesser CVEs. The build now installs the current Alpine fixes.

- **`datto_run_quickjob` now requires `siteUid`.** The site was optional, so a
  quick job could be requested by device UID alone. `siteUid` is now a required
  argument, checked with the other arguments before any request is sent. The
  device is then looked up and the job is refused, with nothing run, when the
  device is not in that site or Datto does not report its site. Callers that
  left `siteUid` out must now pass it (it is in `datto_get_device` and
  `datto_find_device` results).

- **Optional allow-list for quick-job components.** `datto_run_quickjob` could
  run any component in the account catalogue. When
  `DATTO_QUICKJOB_ALLOWED_COMPONENTS` (comma-separated component UIDs) is set,
  a component that is not listed is refused before any request is sent. Unset,
  nothing changes.

- **Request timeouts on the direct Datto RMM calls.** The token request, the
  direct reads (`dattoApiGet`) and the writes (`dattoApiWrite`) had no
  timeout; each now gives up after 30 s. A timed-out request is never sent
  again. A timed-out write is reported as "outcome unknown": check the job (or
  the change) in Datto RMM before retrying.

- **Request timeouts on the calls made through the SDK client.** Every other
  read (devices, sites, alerts, jobs, audits, components) goes through
  `@wyre-ai/node-datto-rmm`, whose requests have no timeout and cannot be
  given one. Each such call now fails after the same 30 s and is not sent
  again. A paginated listing is timed per page, so a long listing whose pages
  each answer is not cut off. Unlike the direct calls, the request itself is
  not cancelled: the tool call stops waiting and the answer, if one ever
  comes, is discarded.

- **A timed-out SDK call no longer makes the following calls time out.** The
  SDK client is cached per credential set and shares one token request
  between its calls. When that request never answered, every later call on
  the cached client waited on it and timed out after 30 s as well. A call
  that times out now drops the client from the cache, so the next tool call
  builds a new one with its own token request. The call that timed out still
  fails with the same error and is not retried. Calls that time out together
  cause one new client and one new token request. Ordinary API errors (404,
  429, 403, a refused sign-in) do not drop the client.

- **Cloudflare Workers entry point removed (Cititec fork).** `src/worker.ts`
  and `wrangler.json` are gone: the fork does not deploy it and it had no
  service-to-service authentication. See CITITEC-FORK.md.

- **`datto_find_device` now hides the secret UDFs.** It returned every UDF as
  stored, including the ones named in `DATTO_HIDDEN_UDFS` (licence keys,
  passwords) that `datto_list_devices` and `datto_get_device` replace with
  "[hidden]". It now hides them the same way.

- **Cross-tenant elicitation/confirmation misroute (gateway mode).** The
  "server reference" used by elicitation helpers (`src/utils/elicitation.ts`
  — `elicitSelection` / `elicitText` / `elicitConfirmation`) was stored in a
  module-level `let _server: Server | null` singleton in
  `src/utils/server-ref.ts`, set synchronously per request via
  `setServerRef(server)` (called from `createMcpServer()` in
  `src/mcp-server.ts`) and read back later via `getServerRef()` — including
  after `await` gaps inside async tool handlers (e.g. after awaiting a
  Datto RMM API call, before sending an elicitation/confirmation prompt
  back through "the" server — as `datto_list_devices` and
  `datto_list_alerts` do when asking the user to narrow by site).
  - **Impact:** in gateway (multi-tenant HTTP) mode — `AUTH_MODE=gateway`
    — a fresh `Server` is created per inbound request (Node HTTP in
    `src/index.ts`, and the Cloudflare Workers entrypoint in
    `src/worker.ts`), so two concurrent tenant requests could race through
    the shared global: tenant A's request sets the ref and starts awaiting
    async work; before A resumes, tenant B's request runs and overwrites
    the module-level ref with B's server/transport; when A's awaited work
    resolves and it reads the ref back to call `elicitInput`, it gets B's
    server — so A's elicitation/confirmation prompt is sent down B's
    connection instead of A's (or vice versa, depending on timing). Same
    shared-mutable-state-across-await-gaps bug class as
    liongard-mcp#58, ninjaone-mcp#71, and halopsa-mcp#65, but in the
    server/transport routing subsystem for elicitation, not
    credential/token caching.
  - **Fix:** replaced the module-level singleton with an
    `AsyncLocalStorage<Server>` context in `src/utils/server-ref.ts`:
    `runWithServerRef(server, fn)` binds `server` to the async context for
    per-request transports (Node HTTP, Workers), and `bindServerRef(server)`
    binds it for the process lifetime in the single-session stdio
    transport. `getServerRef()` now reads from the ALS context instead of
    a shared variable, so it is correctly scoped to the request that
    created it and survives arbitrary `await` gaps without observing a
    concurrent request's server. There is no module-level mutable
    server/transport state left in `src/utils/server-ref.ts`. Call sites
    updated: `src/mcp-server.ts` (`createMcpServer` no longer calls
    `setServerRef`), `src/index.ts` (Node HTTP handler wraps the
    connect/handleRequest/catch chain in `runWithServerRef`; stdio calls
    `bindServerRef` once at startup), `src/worker.ts` (Workers `fetch`
    handler wraps the connect/handleRequest chain in `runWithServerRef`).
  - **Regression test:** `src/__tests__/server-ref.test.ts` forces a
    deterministic interleave (a manually-resolved "gate" promise, not a
    timing stagger) where tenant A binds its server and suspends on an
    await gap, tenant B's entire request runs to completion in the
    meantime, and only then does tenant A resume and elicit. The test
    asserts by value which tenant's mock `elicitInput` actually received
    each message. Verified to fail with the exact predicted symptom
    (`expected 'tenant-B' to be 'tenant-A'`) against a reinstated
    module-singleton implementation, and to pass against the ALS-based fix.

### Added

- **`datto_list_activity_logs`: search the account Activity Log.** Reads `GET /v2/activity-logs` with the documented filters: `from`/`until` (default the last 7 days; Datto keeps 180), `entity` (`user` or `device`), `category`, `action`, `siteId`, `userId`, `hostname` (as an Activity Log search) and a raw `search` query. `user` matches the username or first/last name of the RMM user who did the action, because the API filters users only by numeric id; each row returns that `userId` for a faster follow-up. Rows are compact (time, entity, category, action, user, site, hostname, details with long values cut), with a `category/action` summary, and an opaque `nextCursor` that resumes exactly where a call stopped, even part-way through a page. At most 10 pages are read per call, a 429 is never retried, an empty result says so and why it might be empty, and the output is marked as untrusted content.
- **`datto_set_device_udf` tool** (WYREAI-745). Sets a device's user-defined fields (`udf1` through `udf300`) via `POST /v2/device/{deviceUid}/udf`. It is a write tool (no `readOnlyHint`); keys, values and the device UID are validated before any request is sent. Only the fields sent change; an empty string deletes a field. In this fork `datto_set_device_udf` remains the existing approval-ready write tool (argument `udfs`; UDFs listed in `DATTO_HIDDEN_UDFS` are refused; the device is checked first; values are never echoed back; sent once, never retried), so upstream's implementation of the tool is not used.
- **Interactive alert card via MCP Apps (SEP-1865).** A new `datto_get_alert` tool fetches a single alert by UID, and its results render as an interactive card in MCP Apps hosts (Claude Desktop/web, and other hosts advertising the `io.modelcontextprotocol/ui` extension), instead of a wall of JSON. The card shows the alert type (label-resolved from the alert context via the SDK's `ALERT_CONTEXT_TYPES` mapping), priority, status, device hostname, site name, category, timestamp, and message — and includes a working "Resolve alert" round-trip that calls `datto_resolve_alert` from inside the card. Non-App hosts are unaffected: the tool's JSON payload is the raw alert plus a new `_card` field.
  - The two renderable tools (`datto_get_alert`, `datto_resolve_alert`) advertise the UI via `_meta` (`ui/resourceUri`, plus the nested `ui.resourceUri` form) pointing at a new `ui://datto-rmm/alert-card.html` resource served as `text/html;profile=mcp-app`. The server now declares the `resources` capability and answers `resources/list` / `resources/read` for the card.
  - The card is **neutral by default** and brandable via `window.__BRAND__` injection or `MCP_BRAND_*` environment variables (`MCP_BRAND_NAME`, `MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`, `MCP_BRAND_BG`, `MCP_BRAND_TEXT`), applied at serve time by replacing the card's `BRAND_INJECT` marker. No branding configured = the HTML is served unchanged and the card renders with no brand identity.
  - The card HTML is a self-contained vite single-file bundle embedded at build time (`src/generated/alert-card-html.ts`, committed), so it serves identically from stdio, Node HTTP, and the fs-less Cloudflare Workers runtime.
  - The card payload builder is best-effort: a sparse or unrecognized alert degrades the card (or drops it) without affecting the tool result. New contract tests in `test/mcp-apps.test.ts` drive the real Worker transport to pin the `_meta` advertisement, the `ui://` resource wire shape, and the `_card` normalization.
  - New `npm run build:ui` regenerates the embedded HTML after editing `ui/` (requires the new `vite`, `vite-plugin-singlefile`, and `@modelcontextprotocol/ext-apps` devDependencies); plain `npm run build` and CI are unaffected.
- **`datto_find_device` tool:** lightweight device lookup by hostname (exact or
  partial match, optional site filter, configurable max results) that resolves a
  hostname to a device UID plus a compact summary (site, online status, internal
  IP, OS, last seen, portal URL). Uses the Datto RMM API's server-side hostname
  filter instead of enumerating the full device inventory. Returns an explicit
  "No devices found" error on zero matches rather than an empty success.
  Idea and original implementation by [@DDePuy2015](https://github.com/DDePuy2015)
  in [#54](https://github.com/wyre-technology/datto-rmm-mcp/pull/54).
- **`datto_site_hardware` brought up to WYRE-AI/datto-rmm-mcp#114.** The tool (name unchanged) reads each device's audit one at a time, sorted by hostname, and returns `nextOffset` to continue. Requests are now spaced 300 ms apart when they are sent (after authentication, and again for a retry after a 401) across every call in the process, so two concurrent calls can no longer exceed Datto's rate limit together. Printers and ESXi hosts are read through their own audit routes, so they now get a serial number. Each result carries a `listVersion`; a continuation that passes it back is refused when the site's devices have changed since, instead of silently skipping or repeating devices. Each call stops at a time budget (`DATTO_SITE_HARDWARE_BUDGET_MS`, default 20000 ms) that covers the device listing and any pending audit, and reads at most `DATTO_SITE_HARDWARE_PAGE_SIZE` devices (default 100, clamped to 1-250); invalid values fall back to the default or are clamped, with a warning on stderr. A budget that runs out while the device list is still being read is an error with no `nextOffset`, and so is one that runs out before the call has read a single audit (continuing from the same offset could repeat forever); that case is also logged to stderr. A rate limit stops the call at once and is returned as a `rate_limited` error with `retry_after_seconds` and the rows read so far (inside the untrusted-content boundary). A rate limit reported by any other tool also pauses pending hardware scans. The device list is requested 250 devices per page, and a page link Datto has already returned fails the call as an incomplete list.

### Fixed

- An ordinary HTTP 403 is no longer reported as the rate-limit IP block when another request starts the cooldown while its body is being read, or before the error is reported. A 403 whose body cannot be read keeps its status.
- **The alert card shows "Resolved" only when the alert was resolved.** It
  used to say so whenever `datto_resolve_alert` answered, including when Datto
  refused the change or a gateway only queued it for approval. The card now
  keeps the alert open and says whether approval was requested, nothing was
  sent, or the outcome is unknown.

- **Datto's IP block is recognised on direct calls too (from WYRE-AI/datto-rmm-mcp#114).** A 403 counts as the rate-limit IP block when its body mentions a rate limit ("blocked" alone does not count), or when it arrives in the cooldown after a 429 or a confirmed block; only a 429 or a confirmed block starts or renews that cooldown. This applies to every tool: the direct-API reads (`datto_get_device_patches`, `datto_get_site_patches`, `datto_list_device_jobs`, `datto_list_activity_logs`, `datto_list_device_software`, `datto_list_device_filters`, `datto_site_hardware`) and the token request now detect it themselves, and any tool's 403 during the cooldown is reported as `rate_limited`. Any other 403 is reported as `HTTP 403 Forbidden` plus Datto's message. An unrepresentable `Retry-After` (say `1e+21`) is treated as absent, and a stated wait below 1 s is reported as 1 s.

- **HTTP 429 is never retried.** Datto RMM blocks the source IP (403, about 5 minutes) when requests continue after a 429, and the SDK client retried a 429 three times by default. The client is now created with `rateLimit: { maxRetries: 0 }`, the direct patches calls report a 429 without retrying, and `datto_list_device_jobs` stops at the first 429 instead of looking up the remaining jobs. Rate-limit tool errors now say `HTTP 429` (or `HTTP 403` for an IP block) and `Try again in N s.` (the `Retry-After` where the call reads it, otherwise 60 s, or the 300 s block). The tool error also carries `structuredContent: { error_type: "rate_limited", retry_after_seconds: N }` with the same N (at least 1), so clients and monitors can key off the field.
- **`datto_get_site_patches` 404** (WYREAI-805). It called the nonexistent plural `/v2/sites/{uid}/patches`; Datto's site routes are singular, so it now calls `/v2/site/{uid}/patches`.
- **The HTTP transport no longer exits on a malformed request (WYREAI-741, from WYRE-AI/datto-rmm-mcp#108).** The request target was parsed against the client-supplied `Host` header, and a value that does not parse (or a target such as `//`) threw inside the request listener before authentication. The target is now parsed against a fixed base, so `Host` is no longer consulted, and a target that still cannot be parsed gets a `400` JSON response while the server keeps running.
- **Dependencies (from WYRE-AI/datto-rmm-mcp#103):** patched packages reported by a Trivy image scan (`@modelcontextprotocol/sdk` 1.32.2, `ip-address` 10.7.6 and others), and the runtime image no longer ships the bundled npm CLI, which is unused at runtime and whose vendored dependencies trigger scanner alerts.
- **SDK:** bumped `@wyre-technology/node-datto-rmm` to
  [v1.0.5](https://github.com/wyre-technology/node-datto-rmm/releases/tag/v1.0.5),
  which reads HTTP response bodies exactly once. Previously a failed first read left
  error responses swallowed as `{}`, hiding the API's actual error message; failing
  requests now surface a descriptive error instead. Same pattern as
  [connectwise-automate-mcp#54](https://github.com/wyre-technology/connectwise-automate-mcp/issues/54),
  where the fix class originated.
- **Deploy buttons:** authenticate against the GitHub Packages npm registry during
  one-click cloud builds. The `@wyre-technology/node-datto-rmm` dependency lives on
  GitHub Packages, which has no anonymous read, so `npm install` failed with
  `401 Unauthorized` on DigitalOcean. Operators now supply a `read:packages` PAT as a
  build variable (`GITHUB_TOKEN` build-time secret for DigitalOcean, `NODE_AUTH_TOKEN`
  for Cloudflare Workers). The `.npmrc` reads the token and `.do/deploy.template.yaml`
  declares the build-time secret.
- **Dockerfile:** switched GitHub Packages auth from a BuildKit `--mount=type=secret`
  npmrc mount to an `ARG GITHUB_TOKEN` + temporary `.npmrc` pattern. DigitalOcean App
  Platform injects build-time env vars but does not support `docker build --secret`, so
  the prior approach could not authenticate during a one-click deploy.
  Part of the fleet-wide fix mirroring wyre-technology/ninjaone-mcp#35.

### Changed

- **Publishing:** the package now publishes to the GitHub Packages npm registry
  (`@semantic-release/npm` `npmPublish: true`), aligning with the rest of the
  `@wyre-technology` fleet.

### Changed

- **Empty UDFs are left out of device lists.** `datto_list_devices` and
  `datto_find_device` now return only the UDFs that have a value; a UDF missing
  from a device's `udf` object is empty. Datto sends all 300 UDF slots on every
  device, almost all null, so this makes these results about ten times smaller.
  A large export could otherwise exceed an MCP host's reply size limit.
  `datto_get_device` still returns every slot.

## [1.3.4](https://github.com/wyre-technology/datto-rmm-mcp/compare/v1.3.3...v1.3.4) (2026-04-07)


### Bug Fixes

* **ci:** deploy :latest tag, force revision via env var bump ([dbfb639](https://github.com/wyre-technology/datto-rmm-mcp/commit/dbfb63927ae6dea8862ea828467bdc554ca7fd5c))

## [1.3.3](https://github.com/wyre-technology/datto-rmm-mcp/compare/v1.3.2...v1.3.3) (2026-04-06)


### Bug Fixes

* add defensive null checks to prevent MCP text: undefined errors ([65dfe5e](https://github.com/wyre-technology/datto-rmm-mcp/commit/65dfe5eda301036b813eb49b21e63d753c025a85)), closes [wyre-technology/msp-claude-plugins#43](https://github.com/wyre-technology/msp-claude-plugins/issues/43)

## [1.3.2](https://github.com/wyre-technology/datto-rmm-mcp/compare/v1.3.1...v1.3.2) (2026-04-06)


### Bug Fixes

* move npm prune to builder stage for GitHub Packages auth ([41cfa26](https://github.com/wyre-technology/datto-rmm-mcp/commit/41cfa26266788583559e55b12c228b717f87de3d))

## [1.3.1](https://github.com/wyre-technology/datto-rmm-mcp/compare/v1.3.0...v1.3.1) (2026-03-31)


### Bug Fixes

* **deploy:** replace node_compat with nodejs_compat for Wrangler v4 ([752a249](https://github.com/wyre-technology/datto-rmm-mcp/commit/752a24921f3517bbf9dffca00d30ac96116aef8e))

# [1.3.0](https://github.com/wyre-technology/datto-rmm-mcp/compare/v1.2.0...v1.3.0) (2026-03-10)


### Features

* **elicitation:** add MCP elicitation support with graceful fallback ([fca1479](https://github.com/wyre-technology/datto-rmm-mcp/commit/fca14798350c78a5e84a95b28481bdf0a65c84b1))

# [1.2.0](https://github.com/wyre-technology/datto-rmm-mcp/compare/v1.1.1...v1.2.0) (2026-03-02)


### Bug Fixes

* **ci:** add GitHub Packages auth for npm ci ([574198b](https://github.com/wyre-technology/datto-rmm-mcp/commit/574198b1d17ffc688c9ac502635b4689ace8c67c))
* **ci:** convert pack-mcpb.js to ESM imports ([eb2f349](https://github.com/wyre-technology/datto-rmm-mcp/commit/eb2f349fc5ae0dc640961777b52e189bf3f09dc5))
* **ci:** fix broken YAML in Discord notification step ([8670d5e](https://github.com/wyre-technology/datto-rmm-mcp/commit/8670d5ece681b99f5ab43d0e5f93ea1d19815b16))
* **ci:** move Discord notification into release workflow ([63fe7f1](https://github.com/wyre-technology/datto-rmm-mcp/commit/63fe7f1ead2412c214a3ade591f1abcc6344f21c))
* **ci:** update lock file and bump node to 22 ([f44d087](https://github.com/wyre-technology/datto-rmm-mcp/commit/f44d0874d5947c3a40370f565d89c5a7dccf4ecf))
* **docker:** drop arm64 platform to fix QEMU build failures ([260696b](https://github.com/wyre-technology/datto-rmm-mcp/commit/260696bce3fe3870a938e9e83b7b7724e62f84d4))
* escape newlines in .releaserc.json message template ([a075b20](https://github.com/wyre-technology/datto-rmm-mcp/commit/a075b20f372c57198523b379a7df7251872f4746))
* quote MCPB bundle filename to prevent shell glob expansion failure ([fb01e0b](https://github.com/wyre-technology/datto-rmm-mcp/commit/fb01e0b19cd61b8f96863a297362e1589b51770b))
* rename duplicate step id 'version' to 'release-version' in docker job ([02889f8](https://github.com/wyre-technology/datto-rmm-mcp/commit/02889f85566e957012e90f2e82ef7083e6398b97))
* use Docker build secret for GitHub Packages auth in Dockerfile ([c3f17a5](https://github.com/wyre-technology/datto-rmm-mcp/commit/c3f17a58f923d2908f6aa491f39ad501a4441be2))
* use stateless per-request server pattern for HTTP transport ([802cf57](https://github.com/wyre-technology/datto-rmm-mcp/commit/802cf576c72791ac701befe8ba822f26fe7f46f9))


### Features

* add HTTP transport + gateway auth mode support ([036320d](https://github.com/wyre-technology/datto-rmm-mcp/commit/036320d131575b0e78842b8c5b0b8992cfefc7e5))
* add MCPB manifest for desktop installation ([93393d5](https://github.com/wyre-technology/datto-rmm-mcp/commit/93393d5e2c63f8a8771ac8c3af03ba68ed115a48))
* add MCPB pack script ([69ccd84](https://github.com/wyre-technology/datto-rmm-mcp/commit/69ccd842c3315f9cd7fee72278b733de44440fbf))
* add mcpb packaging support ([578ca6d](https://github.com/wyre-technology/datto-rmm-mcp/commit/578ca6dd19a89c62cf872d67ea40afca204f01a3))
* add mcpb packaging support ([bae3423](https://github.com/wyre-technology/datto-rmm-mcp/commit/bae34233dbd70045397a083736f5b7589f5f718c))
* add mcpb packaging support ([a94b358](https://github.com/wyre-technology/datto-rmm-mcp/commit/a94b3584ec5237546b86f10cd8e1263bf5ea4c13))
* add mcpb packaging support ([fae6e8f](https://github.com/wyre-technology/datto-rmm-mcp/commit/fae6e8f0ac6ea9a74252e03eb2f689bac4d29906))
* add mcpb packaging support ([dd5a8c8](https://github.com/wyre-technology/datto-rmm-mcp/commit/dd5a8c8cbc8e2904b4533600af4ea494acf7e8c4))

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial release of Datto RMM MCP server
- Device management tools: `datto_list_devices`, `datto_get_device`
- Alert management tools: `datto_list_alerts`, `datto_resolve_alert`
- Site management tools: `datto_list_sites`, `datto_get_site`
- Quick job execution: `datto_run_quickjob`
- Audit data retrieval: `datto_get_device_audit`
- Support for all 6 Datto RMM platforms
- Docker support
- CI/CD with GitHub Actions
- Semantic release automation
