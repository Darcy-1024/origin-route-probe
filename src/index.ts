export type RouteMode = 'auto' | 'manual';
export type RouteStatus = 'pending' | 'ready';

export interface OriginRouteState<K extends string = string> {
  version: string;
  mode: RouteMode;
  source: K;
  automaticSource: K;
  status: RouteStatus;
  measured: boolean;
}

export interface ProbeResult<K extends string = string> {
  source: K;
  elapsed: number;
}

export type OriginProbeStatus = 'idle' | 'pending' | 'ok' | 'timeout' | 'aborted' | 'http-error' | 'invalid-mime' | 'invalid-encoding' | 'size-mismatch' | 'hash-mismatch' | 'network-error';

export interface OriginProbeOutcome<K extends string = string> {
  source: K;
  origin: string;
  ok: boolean;
  status: OriginProbeStatus;
  elapsed?: number;
  httpStatus?: number;
  bytesReceived?: number;
  error?: string;
}

export interface OriginProbeDiagnostics<K extends string = string> {
  round: number;
  inFlight: boolean;
  cancelled: boolean;
  timeoutMs: number;
  switchThreshold: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  activeSource: K;
  recommendedSource: K;
  mode: RouteMode;
  measured: boolean;
  results: ProbeResult<K>[];
  outcomes: Record<K, OriginProbeOutcome<K>>;
}

export interface OriginRouteConfig<K extends string = string> {
  /** URL origins without trailing slashes. The key 'auto' is reserved by select(). */
  origins: Readonly<Record<K, string>>;
  defaultOrigin: NoInfer<K>;
  storageKey: string;
  version: string;
  /** The same root-relative probe path on every origin. */
  probePath: string;
  probeBytes: number;
  /** Lowercase hexadecimal SHA-256 of the probe body. */
  probeSha256: string;
  /** Non-default origin must be <= defaultElapsed * switchThreshold to win (default 0.8). */
  switchThreshold?: number;
  enabled?: boolean;
}

export interface OriginRouteDependencies {
  fetch: typeof fetch;
  now: () => number;
  digest: (bytes: Uint8Array<ArrayBuffer>) => Promise<string>;
  storage: () => Pick<Storage, 'getItem' | 'setItem'>;
  timeoutMs: number;
  retryDelayMs: number;
}

export interface ResolveOriginHrefOptions {
  preservePath?: boolean;
  fallbackPath?: string;
}

export interface LocationLike {
  href?: string;
  pathname?: string;
  search?: string;
  hash?: string;
}

export interface SwitchOriginUrlOptions {
  onlyManaged?: boolean;
  fallbackPath?: string;
}

function parseAbsoluteUrl(value: string): URL | undefined {
  try { return new URL(value); } catch { return undefined; }
}

function isRootRelative(value: string): boolean {
  return /^\/(?![/\\])|^[?#]/.test(value.replace(/[\t\n\r]/g, ''));
}

export function originHref<K extends string>(origins: Readonly<Record<K, string>>, source: NoInfer<K>, path?: string): string {
  const root = `${origins[source].replace(/\/+$/, '')}/`;
  const value = path?.trim();
  if (!value || /^[\\/]{2}/.test(value.replace(/[\t\n\r]/g, ''))) return root;
  try {
    const url = new URL(value, root);
    const base = new URL(root);
    return url.origin === base.origin && url.protocol === base.protocol ? url.href : root;
  } catch { return root; }
}

export function usesManagedOrigin<K extends string>(origins: Readonly<Record<K, string>>, configuredUrl?: string): boolean {
  if (!configuredUrl?.trim()) return true;
  const url = parseAbsoluteUrl(configuredUrl);
  return !url || Object.values<string>(origins).some(origin => parseAbsoluteUrl(origin)?.origin === url.origin);
}

export function resolveOriginHref<K extends string>(origins: Readonly<Record<K, string>>, configuredUrl: string | undefined, source: NoInfer<K>, options?: ResolveOriginHrefOptions): string {
  const value = configuredUrl?.trim() ?? '';
  if (!usesManagedOrigin(origins, value)) return value;
  const url = parseAbsoluteUrl(value);
  if (url?.pathname.startsWith('/') || isRootRelative(value)) {
    if (options?.preservePath === false) return originHref(origins, source);
    if (url) return `${origins[source].replace(/\/+$/, '')}${url.pathname}${url.search}${url.hash}`;
    return originHref(origins, source, value);
  }
  return originHref(origins, source, options?.fallbackPath);
}

export function switchOriginUrl<K extends string>(currentUrl: string | URL | LocationLike, origins: Readonly<Record<K, string>>, source: NoInfer<K>, options?: SwitchOriginUrlOptions): string {
  const value = typeof currentUrl === 'string' ? currentUrl : currentUrl.href ?? `${currentUrl.pathname ?? ''}${currentUrl.search ?? ''}${currentUrl.hash ?? ''}`;
  const url = parseAbsoluteUrl(value);
  if (url) {
    if (options?.onlyManaged && !usesManagedOrigin(origins, value)) return value;
    if (url.pathname.startsWith('/')) return `${origins[source].replace(/\/+$/, '')}${url.pathname}${url.search}${url.hash}`;
  }
  if (isRootRelative(value.trim())) return originHref(origins, source, value);
  return originHref(origins, source, options?.fallbackPath);
}

export function chooseOrigin<K extends string>(defaultOrigin: K, results: readonly ProbeResult<K>[], switchThreshold = 0.8): K {
  let baseline: ProbeResult<K> | undefined;
  let fastest: ProbeResult<K> | undefined;
  for (const result of results) {
    if (result.source === defaultOrigin) baseline = result;
    else if (!fastest || result.elapsed < fastest.elapsed) fastest = result;
  }
  return fastest && (!baseline || fastest.elapsed <= baseline.elapsed * switchThreshold) ? fastest.source : defaultOrigin;
}

const defaults: OriginRouteDependencies = {
  fetch: (...args) => globalThis.fetch(...args),
  now: () => performance.now(),
  digest: async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join(''),
  storage: () => sessionStorage,
  timeoutMs: 2500,
  retryDelayMs: 10000,
};

// Also bounds transports that ignore abort and never settle.
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Probe cancelled'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function probe<K extends string>(source: K, config: OriginRouteConfig<K>, controller: AbortController, started: number, deadline: number, deps: OriginRouteDependencies, bodyDone: () => void): Promise<OriginProbeOutcome<K>> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  let httpStatus: number | undefined;
  let bytesReceived = 0;
  let finished: number | undefined;
  const outcome = (status: OriginProbeStatus, error?: string): OriginProbeOutcome<K> => ({
    source, origin: config.origins[source], ok: status === 'ok', status,
    elapsed: Math.max(0, (finished ?? deps.now()) - started), httpStatus, bytesReceived, error,
  });
  try {
    const response = await abortable(deps.fetch(`${config.origins[source]}${config.probePath}`, {
      method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal,
    }), controller.signal);
    httpStatus = response.status;
    reader = response.body?.getReader();
    if (response.status !== 200) return outcome('http-error', `HTTP ${response.status}`);
    if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') return outcome('invalid-mime', 'Expected application/octet-stream');
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if (encoding && encoding.toLowerCase() !== 'identity') return outcome('invalid-encoding', `Unexpected content encoding: ${encoding}`);
    if ((length !== null && length !== String(config.probeBytes)) || !reader) return outcome('size-mismatch', 'Invalid probe content length or missing body');

    const bytes = new Uint8Array(config.probeBytes);
    for (;;) {
      const { done, value } = await abortable(reader.read(), controller.signal);
      if (done) break;
      const offset = bytesReceived;
      bytesReceived += value.byteLength;
      if (bytesReceived > bytes.byteLength) return outcome('size-mismatch', 'Oversized probe');
      bytes.set(value, offset);
    }
    finished = deps.now(); // Includes stream EOF, excludes SHA-256 work.
    if (bytesReceived !== bytes.byteLength) return outcome('size-mismatch', 'Incomplete probe');
    if (controller.signal.aborted) return outcome('aborted', 'Probe cancelled');
    if (finished > deadline) return outcome('timeout', 'Probe deadline exceeded');
    complete = true;
    bodyDone(); // The shared deadline aborts only bodies still pending.
    if (await deps.digest(bytes) !== config.probeSha256) return outcome('hash-mismatch', 'Probe SHA-256 mismatch');
    return outcome('ok');
  } catch (error) {
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');
    return outcome(aborted ? 'aborted' : 'network-error', error instanceof Error ? error.message : String(error));
  } finally {
    if (complete) reader?.releaseLock();
    else {
      bodyDone();
      controller.abort();
      void reader?.cancel().catch(() => {});
    }
  }
}

export class OriginRouteProber<K extends string = string> {
  private readonly config: OriginRouteConfig<K>;
  private readonly deps: OriginRouteDependencies;
  private state: OriginRouteState<K>;
  private loaded = false;
  private attempted = false;
  private retried = false;
  private readonly listeners = new Set<(state: OriginRouteState<K>) => void>();
  private readonly diagnosticListeners = new Set<(diagnostics: OriginProbeDiagnostics<K>) => void>();
  private roundDiagnostics: Omit<OriginProbeDiagnostics<K>, 'activeSource' | 'recommendedSource' | 'mode' | 'measured'>;
  private generation = 0;
  private cancelRound: (() => void) | undefined;
  private scheduled: ReturnType<typeof setTimeout> | undefined;

  constructor(config: OriginRouteConfig<K>, deps: Partial<OriginRouteDependencies> = {}) {
    this.config = config;
    this.deps = { ...defaults, ...deps };
    this.state = this.initialState();
    this.roundDiagnostics = { round: 0, inFlight: false, cancelled: false, timeoutMs: this.deps.timeoutMs,
      switchThreshold: this.config.switchThreshold ?? 0.8, results: [], outcomes: this.initialOutcomes('idle') };
  }

  get snapshot(): OriginRouteState<K> { return { ...this.state }; }

  get diagnostics(): OriginProbeDiagnostics<K> { return this.getDiagnostics(); }

  getDiagnostics(): OriginProbeDiagnostics<K> {
    return { ...this.roundDiagnostics, activeSource: this.state.source, recommendedSource: this.state.automaticSource,
      mode: this.state.mode, measured: this.state.measured,
      results: this.roundDiagnostics.results.map(result => ({ ...result })),
      outcomes: Object.fromEntries((Object.keys(this.config.origins) as K[]).map(source => [source, { ...this.roundDiagnostics.outcomes[source] }])) as Record<K, OriginProbeOutcome<K>> };
  }

  subscribeDiagnostics(listener: (diagnostics: OriginProbeDiagnostics<K>) => void): () => void {
    const subscription = (diagnostics: OriginProbeDiagnostics<K>) => listener(diagnostics);
    this.diagnosticListeners.add(subscription);
    listener(this.diagnostics);
    return () => { this.diagnosticListeners.delete(subscription); };
  }

  private initialOutcomes(status: 'idle' | 'pending'): Record<K, OriginProbeOutcome<K>> {
    return Object.fromEntries((Object.keys(this.config.origins) as K[]).map(source => [source, { source, origin: this.config.origins[source], ok: false, status }])) as Record<K, OriginProbeOutcome<K>>;
  }

  private notifyDiagnostics(generation = this.generation) {
    for (const listener of this.diagnosticListeners) {
      if (generation !== this.generation) return;
      listener(this.diagnostics);
    }
  }

  private finishDiagnostics(completedAt: number, status: 'timeout' | 'aborted') {
    const round = this.roundDiagnostics;
    const durationMs = Math.max(0, completedAt - round.startedAt!);
    for (const outcome of Object.values<OriginProbeOutcome<K>>(round.outcomes)) {
      if (outcome.status === 'pending') Object.assign(outcome, { status, elapsed: durationMs, error: status === 'timeout' ? 'Probe deadline exceeded' : 'Probe cancelled' });
    }
    Object.assign(round, { inFlight: false, cancelled: status === 'aborted', completedAt, durationMs });
  }

  private initialState(): OriginRouteState<K> {
    const { version, defaultOrigin } = this.config;
    return { version, mode: 'auto', source: defaultOrigin, automaticSource: defaultOrigin, status: 'ready', measured: false };
  }

  private isSource(value: unknown): value is K {
    return typeof value === 'string' && Object.hasOwn(this.config.origins, value);
  }

  private save(notifyDiagnostics = true) {
    const generation = this.generation;
    try { this.deps.storage().setItem(this.config.storageKey, JSON.stringify(this.state)); } catch { /* Tab-memory fallback. */ }
    for (const listener of this.listeners) listener(this.snapshot);
    if (notifyDiagnostics) this.notifyDiagnostics(generation);
  }

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = this.deps.storage().getItem(this.config.storageKey);
      if (!raw) return;
      const value = JSON.parse(raw);
      if (value?.version !== this.config.version || !this.isSource(value.source) || !this.isSource(value.automaticSource) || !['auto', 'manual'].includes(value.mode) || !['pending', 'ready'].includes(value.status) || typeof value.measured !== 'boolean') return;
      this.attempted = true;
      this.state = value.status === 'pending' ? this.initialState() : { version: this.config.version, mode: value.mode, source: value.source, automaticSource: value.automaticSource, status: 'ready', measured: value.measured };
      if (value.status === 'pending') this.save();
      else this.notifyDiagnostics();
    } catch { /* Invalid or unavailable storage is treated as absent. */ }
  }

  mount(listener: (state: OriginRouteState<K>) => void, options: { autoProbe?: boolean } = {}): () => void {
    this.load();
    // The same callback may have multiple independent subscriptions.
    const subscription = (state: OriginRouteState<K>) => listener(state);
    this.listeners.add(subscription);
    listener(this.snapshot);
    if (options.autoProbe !== false && this.config.enabled !== false && !this.attempted && this.scheduled === undefined) {
      this.scheduled = setTimeout(() => { this.scheduled = undefined; void this.retest(); }, 0);
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.listeners.delete(subscription);
      if (!this.listeners.size) {
        clearTimeout(this.scheduled);
        this.scheduled = undefined;
        const generation = this.invalidate();
        if (generation !== this.generation) return;
        if (this.state.status === 'pending') { this.state.status = 'ready'; this.save(); }
      }
    };
  }

  async probeOnce(): Promise<void> {
    if (this.config.enabled === false || this.attempted || !this.listeners.size) return;
    await this.retest();
  }

  private invalidate() {
    const generation = ++this.generation;
    const cancel = this.cancelRound;
    this.cancelRound = undefined;
    if (this.roundDiagnostics.inFlight) this.finishDiagnostics(this.deps.now(), 'aborted');
    cancel?.();
    return generation;
  }

  select(mode: 'auto' | K) {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    const generation = this.invalidate();
    if (generation !== this.generation) return;
    this.attempted = true;
    this.state = { ...this.state, mode: mode === 'auto' ? 'auto' : 'manual', source: mode === 'auto' ? this.state.automaticSource : mode, status: 'ready' };
    this.save();
  }

  async retest(): Promise<void> {
    if (this.config.enabled === false || !this.listeners.size) return;
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    const wasInFlight = this.roundDiagnostics.inFlight;
    const generation = this.invalidate();
    if (generation !== this.generation) return;
    this.attempted = true;
    if (wasInFlight) {
      this.notifyDiagnostics(generation);
      if (generation !== this.generation) return;
    }
    this.state = { ...this.initialState(), status: 'pending' };
    this.save(false);
    if (generation !== this.generation) return;

    const started = this.deps.now(), deadline = started + this.deps.timeoutMs;
    this.roundDiagnostics = { round: this.roundDiagnostics.round + 1, inFlight: true, cancelled: false,
      timeoutMs: this.deps.timeoutMs, switchThreshold: this.config.switchThreshold ?? 0.8,
      startedAt: started, results: [], outcomes: this.initialOutcomes('pending') };
    const sources = Object.keys(this.config.origins) as K[];
    const controllers = sources.map(() => new AbortController());
    const pending = new Set(controllers);
    let finish!: () => void;
    const stopped = new Promise<void>(resolve => { finish = resolve; });
    let closed = false;
    const outcomes: (ProbeResult<K> | undefined)[] = [];
    const timer = setTimeout(() => {
      closed = true;
      for (const controller of pending) controller.abort();
      finish();
    }, this.deps.timeoutMs);
    this.cancelRound = () => {
      closed = true;
      clearTimeout(timer);
      for (const controller of controllers) controller.abort();
      finish();
    };
    this.notifyDiagnostics(generation);
    if (generation !== this.generation) return;
    const tasks = sources.map((source, index) => {
      if (closed || generation !== this.generation) return;
      const controller = controllers[index];
      return probe(source, this.config, controller, started, deadline, this.deps, () => pending.delete(controller)).then(outcome => {
        if (closed || generation !== this.generation) return;
        if (outcome.ok) {
          if (this.deps.now() <= deadline) outcomes[index] = { source, elapsed: outcome.elapsed! };
          else outcome = { ...outcome, ok: false, status: 'timeout', error: 'Probe deadline exceeded' };
        }
        this.roundDiagnostics.outcomes[source] = outcome;
        this.roundDiagnostics.results = outcomes.filter(result => result !== undefined);
        this.notifyDiagnostics(generation);
      });
    });
    await Promise.race([Promise.all(tasks), stopped]);
    closed = true;
    clearTimeout(timer);
    if (generation !== this.generation) return;
    this.cancelRound = undefined;
    const results = outcomes.filter(result => result !== undefined);
    this.roundDiagnostics.results = results;
    this.finishDiagnostics(this.deps.now(), 'timeout');
    const source = chooseOrigin(this.config.defaultOrigin, results, this.config.switchThreshold);
    if (!results.length && !this.retried) {
      this.scheduled = setTimeout(() => {
        this.scheduled = undefined;
        this.retried = true;
        void this.retest();
      }, this.deps.retryDelayMs);
    }
    this.state = { ...this.initialState(), source, automaticSource: source, measured: results.length > 0 };
    this.save();
  }
}

export function createOriginRouteProber<K extends string>(config: OriginRouteConfig<K>, deps?: Partial<OriginRouteDependencies>): OriginRouteProber<K> {
  return new OriginRouteProber(config, deps);
}
