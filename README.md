# origin-route-probe

[![CI](https://github.com/Darcy-1024/origin-route-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/Darcy-1024/origin-route-probe/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-38BDF8)](https://darcy-1024.github.io/origin-route-probe/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A zero-dependency TypeScript multi-CDN origin route prober with streaming byte-length & SHA-256 verification, 20% hysteresis switching, auto/manual selection, and local persistence.

👉 **[Try the Live Demo](https://darcy-1024.github.io/origin-route-probe/)**

- Probes any number of CDN origins concurrently with strict transport validation (`HTTP 200`, `application/octet-stream`, `identity` encoding, exact byte size, and SHA-256 digest).
- Measures stream EOF elapsed time excluding SHA-256 hashing overhead, bounded by a shared hard deadline.
- Avoids route flapping with a configurable hysteresis threshold (default `0.8`: a mirror wins only when at least 20% faster than the default origin, or when the default fails).
- Supports `auto` and `manual` modes, single cooled-down retry on total failure, stale-round invalidation, and automatic in-memory fallback when `sessionStorage` is unavailable.

## Quick start

Requires Node.js 22.18+ or 24+.

```sh
npm install
npm run dev
```

Run `npm run check` for TypeScript diagnostics, `npm test` for the `node:test` suite, or `npm run build` to build the library and static demo.

## Usage

```ts
import { createOriginRouteProber, resolveOriginHref } from "origin-route-probe";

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
  const url = resolveOriginHref(origins, origins.cloudflare, state.source);
  console.log(state.mode, state.source, url);
});
```

## API

| Export | Purpose |
| --- | --- |
| `createOriginRouteProber(config, deps?)` | Create an `OriginRouteProber` instance with optional injectable `fetch`, `now`, `digest`, `storage`, `timeoutMs`, and `retryDelayMs`. |
| `prober.mount(listener, { autoProbe? })` | Subscribe to route state snapshots; returns an unsubscribe function that aborts in-flight probes when the last listener unmounts. |
| `prober.probeOnce()` / `prober.retest()` | Trigger a single initial probe or force a fresh probe round. |
| `prober.select("auto" \| originKey)` | Switch between automatic recommendation and a pinned manual origin. |
| `chooseOrigin(defaultOrigin, results, switchThreshold?)` | Pure selection policy with hysteresis threshold (default `0.8`). |
| `originHref` / `usesManagedOrigin` / `resolveOriginHref` | Helpers for resolving managed origin URLs while preserving custom external URLs. |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the Issue → Branch → PR → CI workflow.

Extracted from [Darcy-1024/dcelysion-home](https://github.com/Darcy-1024/dcelysion-home). Released under the [MIT License](LICENSE).
