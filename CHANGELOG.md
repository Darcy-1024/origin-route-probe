# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-18

### Added

- `switchOriginUrl(currentUrl, origins, source, options?)` to rewrite a URL string, `URL`, or `LocationLike` onto the selected origin while preserving deep paths, query strings (including percent-encoded values), and hashes; supports `onlyManaged` and `fallbackPath`, and safely rejects protocol-relative, backslash-prefixed, and invalid inputs.
- Deep path, query parameter, and hash preservation in `originHref(origins, source, path?)` and `resolveOriginHref(origins, configuredUrl, source, options?)`, with cross-origin safety checks; `resolveOriginHref` preserves managed paths by default and supports `preservePath: false` and `fallbackPath`.
- Probe diagnostics API on `OriginRouteProber`: the `diagnostics` getter, `getDiagnostics()`, and `subscribeDiagnostics(listener)` (which emits immediately and returns an unsubscribe function), plus the exported `OriginProbeDiagnostics`, `OriginProbeOutcome`, and `OriginProbeStatus` types.
- Per-origin probe failure classification: `idle`, `pending`, `ok`, `timeout`, `aborted`, `http-error`, `invalid-mime`, `invalid-encoding`, `size-mismatch`, `hash-mismatch`, and `network-error`, with HTTP status, bytes received, elapsed time, and error details recorded on each outcome.
- Added the `CHANGELOG.md` file and a Simplified Chinese README (`README.zh-CN.md`).

### Changed

- Interactive demo now previews URL switching with `switchOriginUrl` and `resolveOriginHref`, displays per-origin probe outcomes and failure reasons, and renders the current diagnostics snapshot as JSON.
- Expanded the regression suite to 21 `node:test` tests covering probe validation, hysteresis, storage fallback, deep path/query/hash preservation, URL switching safety, and diagnostics (including cancellation and late-settlement handling).
- Added a language switcher to `README.md` and documented the v0.2.0 APIs.
- Bumped the package version from `0.1.0` to `0.2.0`.

## [0.1.0] - Initial release

### Added

- Initial `OriginRouteProber` and `createOriginRouteProber(config, deps?)` with concurrent multi-CDN origin probing and strict transport validation (`HTTP 200`, `application/octet-stream`, `identity` encoding, exact byte size, and SHA-256 digest).
- Streaming EOF timing that excludes SHA-256 hashing overhead, a shared hard deadline, and abortable transports.
- Hysteresis selection via `chooseOrigin(defaultOrigin, results, switchThreshold?)` (default `0.8`), `auto` and `manual` modes, single cooled-down retry on total failure, stale-round invalidation, and storage persistence with in-memory fallback.
- `originHref`, `usesManagedOrigin`, `resolveOriginHref`, and the `OriginRouteProber` methods `mount`, `probeOnce`, `retest`, and `select`.
- Interactive demo, initial `node:test` suite, CI workflow, README, and MIT License.
