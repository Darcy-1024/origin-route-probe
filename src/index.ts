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

export function originHref<K extends string>(origins: Readonly<Record<K, string>>, source: NoInfer<K>): string {
  return `${origins[source]}/`;
}

export function usesManagedOrigin<K extends string>(origins: Readonly<Record<K, string>>, configuredUrl?: string): boolean {
  if (!configuredUrl?.trim()) return true;
  try {
    return Object.values(origins).includes(new URL(configuredUrl).origin);
  } catch {
    return true;
  }
}

export function resolveOriginHref<K extends string>(origins: Readonly<Record<K, string>>, configuredUrl: string | undefined, source: NoInfer<K>): string {
  const url = configuredUrl?.trim() ?? '';
  return usesManagedOrigin(origins, url) ? originHref(origins, source) : url;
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

async function probe<K extends string>(source: K, config: OriginRouteConfig<K>, controller: AbortController, started: number, deadline: number, deps: OriginRouteDependencies, bodyDone: () => void): Promise<ProbeResult<K>> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  try {
    const response = await abortable(deps.fetch(`${config.origins[source]}${config.probePath}`, {
      method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal,
    }), controller.signal);
    reader = response.body?.getReader();
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') throw new Error('Invalid probe response');
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if ((length !== null && length !== String(config.probeBytes)) || (encoding && encoding.toLowerCase() !== 'identity') || !reader) throw new Error('Invalid probe body');

    const bytes = new Uint8Array(config.probeBytes);
    let size = 0;
    for (;;) {
      const { done, value } = await abortable(reader.read(), controller.signal);
      if (done) break;
      if (size + value.byteLength > bytes.byteLength) throw new Error('Oversized probe');
      bytes.set(value, size);
      size += value.byteLength;
    }
    const finished = deps.now(); // Includes stream EOF, excludes SHA-256 work.
    if (size !== bytes.byteLength || finished > deadline || controller.signal.aborted) throw new Error('Incomplete or late probe');
    complete = true;
    bodyDone(); // The shared deadline aborts only bodies still pending.
    if (await deps.digest(bytes) !== config.probeSha256) throw new Error('Probe hash mismatch');
    return { source, elapsed: Math.max(0, finished - started) };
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
  private generation = 0;
  private cancelRound: (() => void) | undefined;
  private scheduled: ReturnType<typeof setTimeout> | undefined;

  constructor(config: OriginRouteConfig<K>, deps: Partial<OriginRouteDependencies> = {}) {
    this.config = config;
    this.deps = { ...defaults, ...deps };
    this.state = this.initialState();
  }

  get snapshot(): OriginRouteState<K> { return { ...this.state }; }

  private initialState(): OriginRouteState<K> {
    const { version, defaultOrigin } = this.config;
    return { version, mode: 'auto', source: defaultOrigin, automaticSource: defaultOrigin, status: 'ready', measured: false };
  }

  private isSource(value: unknown): value is K {
    return typeof value === 'string' && Object.hasOwn(this.config.origins, value);
  }

  private save() {
    try { this.deps.storage().setItem(this.config.storageKey, JSON.stringify(this.state)); } catch { /* Tab-memory fallback. */ }
    for (const listener of this.listeners) listener(this.snapshot);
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
        this.invalidate();
        if (this.state.status === 'pending') { this.state.status = 'ready'; this.save(); }
      }
    };
  }

  async probeOnce(): Promise<void> {
    if (this.config.enabled === false || this.attempted || !this.listeners.size) return;
    await this.retest();
  }

  private invalidate() {
    this.generation++;
    this.cancelRound?.();
    this.cancelRound = undefined;
  }

  select(mode: 'auto' | K) {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.invalidate();
    this.attempted = true;
    this.state = { ...this.state, mode: mode === 'auto' ? 'auto' : 'manual', source: mode === 'auto' ? this.state.automaticSource : mode, status: 'ready' };
    this.save();
  }

  async retest(): Promise<void> {
    if (this.config.enabled === false || !this.listeners.size) return;
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.invalidate();
    this.attempted = true;
    const generation = this.generation;
    this.state = { ...this.initialState(), status: 'pending' };
    this.save();
    if (generation !== this.generation) return;

    const started = this.deps.now(), deadline = started + this.deps.timeoutMs;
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
    const tasks = sources.map((source, index) => {
      const controller = controllers[index];
      return probe(source, this.config, controller, started, deadline, this.deps, () => pending.delete(controller)).then(result => {
        if (!closed && this.deps.now() <= deadline) outcomes[index] = result;
      }, () => {});
    });
    await Promise.race([Promise.all(tasks), stopped]);
    closed = true;
    clearTimeout(timer);
    if (generation !== this.generation) return;
    this.cancelRound = undefined;
    const results = outcomes.filter(result => result !== undefined);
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
