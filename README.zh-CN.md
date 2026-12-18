# origin-route-probe

[English](./README.md) | 简体中文

[![CI](https://github.com/Darcy-1024/origin-route-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/Darcy-1024/origin-route-probe/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-38BDF8)](https://darcy-1024.github.io/origin-route-probe/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

一个零依赖的 TypeScript 多 CDN 源站路由探测库，支持流式字节长度与 SHA-256 校验、20% 迟滞切换、自动/手动选择、本地持久化、保留路径的 URL 重写以及实时探测诊断。

👉 **[体验在线演示](https://darcy-1024.github.io/origin-route-probe/)**

- 并发探测任意数量的 CDN 源站，并执行严格的传输校验（`HTTP 200`、`application/octet-stream`、`identity` 编码、精确字节长度和 SHA-256 摘要）。
- 统计流 EOF 耗时（不包含 SHA-256 计算开销），并受共享的硬截止时间约束。
- 通过可配置的迟滞阈值避免线路抖动（默认 `0.8`：仅当镜像源至少比默认源快 20%，或默认源失败时，镜像源才会胜出）。
- 支持 `auto` 和 `manual` 模式、全部失败后的单次冷却重试、过期轮次失效处理，以及 `sessionStorage` 不可用时自动回退到内存存储。
- 在跨源解析或切换 URL 时保留深层路径、查询参数（包括百分号编码值）和哈希，并对协议相对 URL、反斜杠前缀、跨源及非法输入提供安全回退。
- 通过 `diagnostics`、`getDiagnostics()` 和 `subscribeDiagnostics(listener)` 提供实时逐源诊断，并将每个结果分类为 `idle`、`pending`、`ok`、`timeout`、`aborted`、`http-error`、`invalid-mime`、`invalid-encoding`、`size-mismatch`、`hash-mismatch` 或 `network-error`。

## 快速开始

需要 Node.js 22.18+ 或 24+。

```sh
npm install
npm run dev
```

运行 `npm run check` 检查 TypeScript 类型，`npm test` 运行 `node:test` 测试套件，或运行 `npm run build` 构建库和静态演示。

## 用法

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

### 路径保留与 URL 切换

- `originHref(origins, source, path?)` 基于所选源站解析 `path`，仅当结果仍位于该源站时才返回完整 URL；协议相对 URL（`//evil.test`）、反斜杠前缀（`/\evil.test`）、跨源及非法值都会回退到源站根路径。
- `resolveOriginHref(origins, configuredUrl, source, options?)` 对非托管的外部 URL 原样保留，默认保留托管绝对路径以及 `search` 和 `hash`，并支持 `preservePath: false`（折叠为源站根路径）和 `fallbackPath`（当 `configuredUrl` 为空、非法或缺少可用的绝对路径时使用）。
- `switchOriginUrl(currentUrl, origins, source, options?)` 接受字符串、`URL` 或 `LocationLike` 对象（包括根相对、仅查询参数和仅哈希引用）。默认会将任意绝对 URL 重写到 `source`；设置 `onlyManaged: true` 可保留非托管的外部源站，设置 `fallbackPath` 可处理非法或不安全输入。协议相对和反斜杠前缀的值绝不会切换到其他主机。

### 诊断

- `prober.diagnostics` 返回最新一轮诊断的防御性快照，`prober.getDiagnostics()` 返回一份新的副本。
- `prober.subscribeDiagnostics(listener)` 会立即发送当前快照，随后在轮次开始、每个源站结果确定、轮次结束、超时/取消、模式选择及状态保存时推送更新；并返回一个取消订阅函数。
- `OriginProbeDiagnostics` 包含 `round`、`inFlight`、`cancelled`、`timeoutMs`、`switchThreshold`、`startedAt`、`completedAt`、`durationMs`、`activeSource`、`recommendedSource`、`mode`、`measured`、已通过校验的 `results` 以及逐源 `outcomes`。
- 每个 `OriginProbeOutcome` 报告 `source`、`origin`、`ok`、`status`，并在可用时提供 `elapsed`、`httpStatus`、`bytesReceived` 和 `error`。`OriginProbeStatus` 取值为 `idle`、`pending`、`ok`、`timeout`、`aborted`、`http-error`、`invalid-mime`、`invalid-encoding`、`size-mismatch`、`hash-mismatch` 或 `network-error`。

## API

| 导出项 | 用途 |
| --- | --- |
| `createOriginRouteProber(config, deps?)` | 创建一个 `OriginRouteProber` 实例。`OriginRouteConfig` 包含 `origins`、`defaultOrigin`、`storageKey`、`version`、`probePath`、`probeBytes`、`probeSha256`，以及可选的 `switchThreshold`（默认 `0.8`）和 `enabled`；`OriginRouteDependencies` 允许注入 `fetch`、`now`、`digest`、`storage`、`timeoutMs` 和 `retryDelayMs`。 |
| `OriginRouteProber` | 导出的类，提供 `snapshot`、`diagnostics`、`getDiagnostics()`、`subscribeDiagnostics(listener)`、`mount()`、`probeOnce()`、`retest()` 和 `select()`。 |
| `prober.mount(listener, { autoProbe? })` | 订阅路由状态快照；返回取消订阅函数，当最后一个监听器卸载时会中止进行中的探测。传入 `autoProbe: false` 可将首次探测推迟到调用 `probeOnce()`。 |
| `prober.probeOnce()` / `prober.retest()` | 触发单次初始探测（已挂载且尚未尝试过探测时触发一次），或强制开启新一轮探测。 |
| `prober.select("auto" \| originKey)` | 在自动推荐和固定的手动源站之间切换。 |
| `prober.diagnostics` / `prober.getDiagnostics()` | 读取当前或最近一轮探测的快照，包括轮次状态、耗时、已通过校验的结果和逐源结果。 |
| `prober.subscribeDiagnostics(listener)` | 订阅诊断快照，订阅时立即回调一次当前快照；返回取消订阅函数。 |
| `chooseOrigin(defaultOrigin, results, switchThreshold?)` | 带迟滞阈值（默认 `0.8`）的纯选择策略。 |
| `originHref(origins, source, path?)` | 将路径/查询/哈希解析到托管源站，保留深层路径，并通过源站根路径拒绝协议相对、反斜杠前缀、跨源及非法值。 |
| `usesManagedOrigin(origins, configuredUrl?)` | 判断配置的 URL 是否为空、是否为非绝对地址，或是否与任一配置的源站 URL 同源。 |
| `resolveOriginHref(origins, configuredUrl, source, options?)` | 将配置的 URL 解析到托管源站，同时保留托管路径/查询/哈希以及非托管外部 URL；支持 `preservePath` 和 `fallbackPath`。 |
| `switchOriginUrl(currentUrl, origins, source, options?)` | 将 URL 字符串、`URL` 或 `LocationLike` 重写到托管源站，同时保留路径/查询/哈希；支持 `onlyManaged` 和 `fallbackPath`。 |
| `OriginProbeDiagnostics` / `OriginProbeOutcome` / `OriginProbeStatus` | 描述诊断轮次、逐源结果及结果状态的类型（`idle`、`pending`、`ok`、`timeout`、`aborted`、`http-error`、`invalid-mime`、`invalid-encoding`、`size-mismatch`、`hash-mismatch`、`network-error`）。 |

## 测试

`npm test` 运行 21 个 `node:test` 测试，覆盖探测校验、迟滞切换、存储回退、深层路径/查询/哈希保留、URL 切换安全性和诊断。

## 贡献

有关 Issue → Branch → PR → CI 工作流，请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

本项目提取自 [Darcy-1024/dcelysion-home](https://github.com/Darcy-1024/dcelysion-home)，基于 [MIT License](LICENSE) 发布。
