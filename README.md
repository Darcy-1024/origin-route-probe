# origin-route-probe

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/Darcy-1024/origin-route-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/Darcy-1024/origin-route-probe/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-38BDF8)](https://darcy-1024.github.io/origin-route-probe/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A zero-dependency TypeScript multi-CDN origin route prober with streaming byte-length & SHA-256 verification, 20% hysteresis switching, auto/manual selection, local persistence, path-preserving URL rewriting, and live probe diagnostics.

👉 **[Try the Live Demo](https://darcy-1024.github.io/origin-route-probe/)**

- Probes any number of CDN origins concurrently with strict transport validation (`HTTP 200`, `application/octet-stream`, `identity` encoding, exact byte size, and SHA-256 digest).
- Measures stream EOF elapsed time excluding SHA-256 hashing overhead, bounded by a shared hard deadline.
- Avoids route flapping with a configurable hysteresis threshold (default `0.8`: a mirror wins only when at least 20% faster than the default origin, or when the default fails).
- Supports `auto` and `manual` modes, single cooled-down retry on total failure, stale-round invalidation, and automatic in-memory fallback when `sessionStorage` is unavailable.
- Preserves deep paths, query parameters (including percent-encoded values), and hashes when resolving or switching URLs across origins, with safe fallbacks for protocol-relative, backslash-prefixed, cross-origin, and invalid input.
- Reports live per-origin diagnostics through `diagnostics`, `getDiagnostics()`, and `subscribeDiagnostics(listener)`, classifying each outcome as `idle`, `pending`, `ok`, `timeout`, `aborted`, `http-error`, `invalid-mime`, `invalid-encoding`, `size-mismatch`, `hash-mismatch`, or `network-error`.

## Quick start

Requires Node.js 22.18+ or 24+.

```sh
npm install
npm run dev
```

Run `npm run check` for TypeScript diagnostics, `npm test` for the `node:test` suite, or `npm run build` to build the library and static demo.

## Usage

```ts
import { createOriginRouteProber, resolveOriginHref, switchOriginUrl } from "origin-route-probe";

const origins = {
  cloudflare: "https://primary.example.com",
  edgeone: "https://mirror.example.com",
} as const;

const prober = createOriginRouteProber({
  origins,
  defaultOrigin: "cloudflare",
  storageKey: "app.origin-route.v1",
  version: "probe-v1",
  probePath: "/__route/probe-v1.bin",
  probeBytes: 32768,
  probeSha256: "<64-char-lowercase-sha256>",
  switchThreshold: 0.8,
});

const unmount = prober.mount((state) => {
  // Keeps the path, query string, and hash from the configured URL.
  const url = resolveOriginHref(
    origins,
    "https://primary.example.com/posts/hello?q=a+b&tag=x#section%202",
    state.source,
  );
  console.log(state.mode, state.source, url);
});

const stopDiagnostics = prober.subscribeDiagnostics((diagnostics) => {
  console.log(diagnostics.round, diagnostics.inFlight, diagnostics.outcomes);
});

// Rewrite the active location onto the selected origin, preserving path/query/hash.
const nextUrl = switchOriginUrl(
  { pathname: "/posts/hello", search: "?q=a+b", hash: "#section%202" },
  origins,
  prober.diagnostics.activeSource,
);
```

### Path preservation and URL switching

- `originHref(origins, source, path?)` resolves `path` against the chosen origin and returns the full URL only when it stays on that origin; protocol-relative (`//evil.test`), backslash-prefixed (`/\evil.test`), cross-origin, and invalid values fall back to the origin root.
- `resolveOriginHref(origins, configuredUrl, source, options?)` leaves unmanaged external URLs untouched, preserves managed absolute paths plus `search` and `hash` by default, and supports `preservePath: false` (collapse to the origin root) and `fallbackPath` (used when `configuredUrl` is empty, invalid, or lacks a usable absolute path).
- `switchOriginUrl(currentUrl, origins, source, options?)` accepts a string, `URL`, or `LocationLike` object (including root-relative, query-only, and hash-only references). By default it rewrites any absolute URL onto `source`; set `onlyManaged: true` to leave unmanaged external origins unchanged, and `fallbackPath` for invalid or unsafe inputs. Protocol-relative and backslash-prefixed values never switch to another host.

### Diagnostics

- `prober.diagnostics` returns a defensive snapshot of the latest round, and `prober.getDiagnostics()` returns a fresh copy.
- `prober.subscribeDiagnostics(listener)` emits the current snapshot immediately, then updates on round start, each per-origin settlement, round completion, timeout/cancel, and mode selection or state-save updates; it returns an unsubscribe function.
- `OriginProbeDiagnostics` includes `round`, `inFlight`, `cancelled`, `timeoutMs`, `switchThreshold`, `startedAt`, `completedAt`, `durationMs`, `activeSource`, `recommendedSource`, `mode`, `measured`, verified `results`, and per-origin `outcomes`.
- Each `OriginProbeOutcome` reports `source`, `origin`, `ok`, `status`, and, when available, `elapsed`, `httpStatus`, `bytesReceived`, and `error`. `OriginProbeStatus` is one of `idle`, `pending`, `ok`, `timeout`, `aborted`, `http-error`, `invalid-mime`, `invalid-encoding`, `size-mismatch`, `hash-mismatch`, or `network-error`.

## API

| Export | Purpose |
| --- | --- |
| `createOriginRouteProber(config, deps?)` | Create an `OriginRouteProber` instance. `OriginRouteConfig` includes `origins`, `defaultOrigin`, `storageKey`, `version`, `probePath`, `probeBytes`, `probeSha256`, optional `switchThreshold` (default `0.8`), and `enabled`; `OriginRouteDependencies` allows injecting `fetch`, `now`, `digest`, `storage`, `timeoutMs`, and `retryDelayMs`. |
| `OriginRouteProber` | Exported class with `snapshot`, `diagnostics`, `getDiagnostics()`, `subscribeDiagnostics(listener)`, `mount()`, `probeOnce()`, `retest()`, and `select()`. |
| `prober.mount(listener, { autoProbe? })` | Subscribe to route state snapshots; returns an unsubscribe function that aborts in-flight probes when the last listener unmounts. Pass `autoProbe: false` to defer the initial probe until `probeOnce()`. |
| `prober.probeOnce()` / `prober.retest()` | Trigger a single initial probe (once, if mounted and no probe has been attempted yet) or force a fresh probe round. |
| `prober.select("auto" \| originKey)` | Switch between automatic recommendation and a pinned manual origin. |
| `prober.diagnostics` / `prober.getDiagnostics()` | Read a snapshot of the current or latest probe round, including round state, timings, verified results, and per-origin outcomes. |
| `prober.subscribeDiagnostics(listener)` | Subscribe to diagnostic snapshots with an immediate initial callback; returns an unsubscribe function. |
| `chooseOrigin(defaultOrigin, results, switchThreshold?)` | Pure selection policy with hysteresis threshold (default `0.8`). |
| `originHref(origins, source, path?)` | Resolve a path/query/hash onto a managed origin, preserving deep paths and rejecting protocol-relative, backslash-prefixed, cross-origin, and invalid values via the origin root. |
| `usesManagedOrigin(origins, configuredUrl?)` | Determine whether a configured URL is empty, non-absolute, or shares an origin with any configured origin URL. |
| `resolveOriginHref(origins, configuredUrl, source, options?)` | Resolve a configured URL to a managed source while preserving managed paths/query/hash and unmanaged external URLs; supports `preservePath` and `fallbackPath`. |
| `switchOriginUrl(currentUrl, origins, source, options?)` | Rewrite a URL string, `URL`, or `LocationLike` onto a managed source while preserving path/query/hash; supports `onlyManaged` and `fallbackPath`. |
| `OriginProbeDiagnostics` / `OriginProbeOutcome` / `OriginProbeStatus` | Types describing diagnostic rounds, per-origin outcomes, and outcome statuses (`idle`, `pending`, `ok`, `timeout`, `aborted`, `http-error`, `invalid-mime`, `invalid-encoding`, `size-mismatch`, `hash-mismatch`, `network-error`). |

## Tests

`npm test` runs 21 `node:test` tests covering probe validation, hysteresis, storage fallback, deep path/query/hash preservation, URL switching safety, and diagnostics.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the Issue → Branch → PR → CI workflow.

Extracted from [Darcy-1024/dcelysion-home](https://github.com/Darcy-1024/dcelysion-home). Released under the [MIT License](LICENSE).
