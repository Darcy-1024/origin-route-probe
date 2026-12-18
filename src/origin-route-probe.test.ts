import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { chooseOrigin, createOriginRouteProber, originHref, OriginRouteProber, resolveOriginHref, switchOriginUrl, usesManagedOrigin } from './index.ts';
import type { OriginProbeDiagnostics, OriginProbeStatus, OriginRouteConfig, OriginRouteDependencies } from './index.ts';

const origins = { primary: 'https://primary.example.test', mirror: 'https://mirror.example.test' };
type Source = keyof typeof origins;
const config: OriginRouteConfig<Source> = {
  origins,
  defaultOrigin: 'primary',
  enabled: true,
  storageKey: 'origin-route-probe.test.v1',
  version: 'probe-v1',
  probePath: '/__route/probe-v1.bin',
  probeBytes: 32768,
  probeSha256: 'b84fb61f100886f855abbb5c88bca204466d9f746ca7e08b6a92da5bf90d2ef4',
};
const bytes = new Uint8Array(Buffer.concat(Array.from({ length: 1024 }, (_, counter) => createHash('sha256').update(`origin-route-probe:fixture:${counter}`).digest())));
const digest = async (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const response = (body: Uint8Array = bytes, status = 200, headers: Record<string, string> = {}) => new Response(Uint8Array.from(body), { status, headers: { 'content-type': 'application/octet-stream', ...headers } });
const wait = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

function fixture(fetcher: typeof fetch, options: Partial<OriginRouteDependencies> = {}) {
  const stored = new Map<string, string>();
  const storage = () => ({ getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } });
  const router = createOriginRouteProber(config, { fetch: fetcher, digest, storage, timeoutMs: 25, ...options });
  return { router, stored };
}

function hanging(): Promise<Response> { return new Promise(() => {}); }

test('probe fixture matches contract; exact 20% boundary and single/zero successes', async () => {
  assert.equal(bytes.byteLength, config.probeBytes);
  assert.equal(await digest(bytes), config.probeSha256);
  const primary = { source: 'primary' as const, elapsed: 1000 };
  assert.equal(chooseOrigin('primary', [primary, { source: 'mirror', elapsed: 800 }]), 'mirror');
  assert.equal(chooseOrigin('primary', [primary, { source: 'mirror', elapsed: 801 }]), 'primary');
  assert.equal(chooseOrigin('primary', [{ source: 'mirror', elapsed: 900 }]), 'mirror');
  assert.equal(chooseOrigin('primary', [primary]), 'primary');
  assert.equal(chooseOrigin('primary', []), 'primary');
  assert.equal(chooseOrigin('primary', [primary, { source: 'mirror', elapsed: 800 }, { source: 'backup', elapsed: 700 }]), 'backup');
});

test('request allowlist/options, full-stream time and hash excluded from duration', async () => {
  let clockCalls = 0;
  const calls: { url: string; options?: RequestInit }[] = [];
  const { router } = fixture(async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, 100)); controller.enqueue(bytes.slice(100)); controller.close(); } }), { headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'identity' } });
  }, { timeoutMs: 250, now: () => [0, 10, 8, 100, 100][clockCalls++] ?? 100 });
  const unmount = router.mount(() => {});
  await router.retest();
  assert.equal(router.snapshot.measured, true);
  assert.equal(router.snapshot.source, 'mirror'); // EOF at 8/10, despite validation finishing at 100.
  assert.deepEqual(calls.map(call => call.url), Object.values(origins).map(origin => origin + config.probePath));
  for (const { options } of calls) {
    assert.equal(options?.method, 'GET');
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.cache, 'no-store');
  }
  unmount();
});

test('single success survives peer failure or timeout, including nonsettling transport', async () => {
  for (const success of ['primary', 'mirror'] as const) {
    for (const timeout of [false, true]) {
      const { router } = fixture(async url => String(url).startsWith(origins[success]) ? response() : timeout ? hanging() : Promise.reject(new Error('offline')));
      const unmount = router.mount(() => {});
      await router.retest();
      assert.equal(router.snapshot.source, success);
      assert.equal(router.snapshot.measured, true);
      unmount();
    }
  }
});

test('both failures stay on the default origin and retry only once after cooldown', async () => {
  let calls = 0;
  const { router } = fixture(async () => { calls++; throw new Error('offline'); }, { retryDelayMs: 1 });
  const unmount = router.mount(() => {}, { autoProbe: false });
  await router.probeOnce();
  assert.equal(router.snapshot.source, 'primary');
  assert.equal(router.snapshot.measured, false);
  assert.equal(calls, 2);
  await wait(10);
  unmount();
  const unmountAgain = router.mount(() => {});
  await wait(10);
  assert.equal(calls, 4);
  unmountAgain();
});

test('wrong status/MIME/hash/size/length/compression and never-ending body are rejected', async () => {
  const bad = [
    () => response(bytes, 404), () => response(bytes, 200, { 'content-type': 'text/html' }),
    () => response(new Uint8Array(config.probeBytes)), () => response(bytes.slice(1)),
    () => response(new Uint8Array(config.probeBytes + 1)), () => response(bytes, 200, { 'content-length': String(config.probeBytes + 1) }),
    () => response(bytes, 200, { 'content-encoding': 'gzip' }),
    () => new Response(new ReadableStream({ start(c) { c.enqueue(bytes); } }), { headers: { 'content-type': 'application/octet-stream' } }),
  ];
  for (const make of bad) {
    const { router } = fixture(async () => make());
    const unmount = router.mount(() => {});
    await router.retest();
    assert.equal(router.snapshot.measured, false);
    assert.equal(router.snapshot.source, 'primary');
    unmount();
  }
});

test('hard deadline retains verified side and ignores hash completing after deadline', async () => {
  let resolveHash!: (hash: string) => void;
  let hashes = 0;
  const { router } = fixture(async () => response(), { digest: async () => ++hashes === 1 ? config.probeSha256 : new Promise<string>(resolve => { resolveHash = resolve; }) });
  const unmount = router.mount(() => {});
  await router.retest();
  assert.equal(router.snapshot.source, 'primary');
  assert.equal(router.snapshot.measured, true);
  resolveHash(config.probeSha256);
  await wait();
  assert.equal(router.snapshot.source, 'primary');
  unmount();
});

test('storage exceptions use tab memory; same callback mounts share one round and last unmount aborts', async () => {
  let calls = 0;
  const signals: AbortSignal[] = [];
  const { router } = fixture(async (_url, init) => { calls++; signals.push(init!.signal!); return hanging(); }, { storage: () => { throw new Error('SecurityError'); } });
  const callback = () => {};
  const first = router.mount(callback), second = router.mount(callback);
  await wait(5);
  assert.equal(calls, 2);
  first();
  assert.equal(signals.some(signal => signal.aborted), false);
  second();
  assert.equal(signals.every(signal => signal.aborted), true);
  const third = router.mount(callback);
  await wait(5);
  assert.equal(calls, 2);
  assert.equal(router.snapshot.status, 'ready');
  third();
});

test('read works but write quota failure still reuses in-memory result', async () => {
  let calls = 0;
  const { router } = fixture(async () => { calls++; return response(); }, { storage: () => ({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } }) });
  const unmount = router.mount(() => {});
  await router.retest();
  unmount();
  const again = router.mount(() => {});
  await wait(5);
  assert.equal(calls, 2);
  assert.equal(router.snapshot.measured, true);
  again();
});

test('old pending refresh consumes attempt; invalid version/source never supplies arbitrary URL', async () => {
  for (const invalid of [false, true]) {
    let calls = 0;
    const { router, stored } = fixture(async () => { calls++; return response(); });
    stored.set(config.storageKey, JSON.stringify({ version: invalid ? 'old-version' : config.version, mode: 'auto', source: invalid ? 'https://unmanaged.example.test' : 'mirror', automaticSource: 'mirror', status: 'pending', measured: false }));
    const unmount = router.mount(() => {});
    await wait(10);
    assert.equal(calls, invalid ? 2 : 0);
    if (!invalid) {
      assert.equal(router.snapshot.source, 'primary');
      await router.retest();
      assert.equal(calls, 2);
    }
    assert.ok(Object.values(origins).some(origin => originHref(origins, router.snapshot.source).startsWith(origin)));
    unmount();
  }
});

test('manual selection and new round invalidate old hash; auto reuses recommendation', async () => {
  const oldHashes: ((hash: string) => void)[] = [];
  let hold = true;
  let calls = 0;
  const { router } = fixture(async () => { calls++; return response(); }, { digest: async () => hold ? new Promise<string>(resolve => { oldHashes.push(resolve); }) : config.probeSha256 });
  const unmount = router.mount(() => {});
  const old = router.retest();
  await wait(1);
  assert.equal(oldHashes.length, 2);
  router.select('mirror');
  oldHashes.forEach(resolve => resolve(config.probeSha256));
  await old;
  await wait();
  assert.equal(router.snapshot.mode, 'manual');
  assert.equal(router.snapshot.source, 'mirror');
  router.select('auto');
  assert.equal(router.snapshot.source, 'primary');
  assert.equal(calls, 2);
  hold = false;
  await router.retest();
  assert.equal(calls, 4);
  assert.equal(router.snapshot.mode, 'auto');
  unmount();
});

test('cancelled round cannot overwrite fresh round or unmounted state', async () => {
  const resolvers: ((value: Response) => void)[] = [];
  let calls = 0;
  const { router } = fixture(async () => ++calls <= 2 ? new Promise<Response>(resolve => resolvers.push(resolve)) : response());
  const unmount = router.mount(() => {});
  const old = router.retest();
  await wait(1);
  await router.retest();
  const expected = router.snapshot;
  resolvers.forEach(resolve => resolve(response()));
  await old;
  await wait();
  assert.deepEqual(router.snapshot, expected);
  unmount();
});

test('disabled prober starts no traffic, even explicit retest; href uses the default origin', async () => {
  let calls = 0;
  const router = new OriginRouteProber({ ...config, enabled: false }, { fetch: async () => { calls++; return response(); }, storage: () => { throw new Error('blocked'); } });
  const unmount = router.mount(() => {});
  await wait(5);
  await router.retest();
  assert.equal(calls, 0);
  assert.equal(originHref(origins, router.snapshot.source), 'https://primary.example.test/');
  unmount();
});

test('deferred mount waits for probeOnce and respects a custom external URL', async () => {
  let calls = 0;
  const { router } = fixture(async () => { calls++; return response(); });
  const unmount = router.mount(() => {}, { autoProbe: false });
  await wait(10);
  assert.equal(calls, 0);
  await router.probeOnce();
  await router.probeOnce();
  assert.equal(calls, 2);
  assert.equal(usesManagedOrigin(origins, 'https://primary.example.test/'), true);
  assert.equal(usesManagedOrigin(origins, 'https://custom.example.test/path'), false);
  assert.equal(resolveOriginHref(origins, 'https://primary.example.test/', 'mirror'), 'https://mirror.example.test/');
  assert.equal(resolveOriginHref(origins, 'https://custom.example.test/path', 'mirror'), 'https://custom.example.test/path');
  unmount();
});

test('originHref preserves deep paths, encoded queries and hashes without accepting a different origin', () => {
  const root = `${origins.mirror}/`;
  const path = '/posts/hello?next=%2Fdocs%3Fa%3D1&q=a+b&tag=x&tag=y#section%202';
  assert.equal(originHref(origins, 'mirror', path), origins.mirror + path);
  assert.equal(originHref(origins, 'mirror', 'posts/hello'), root + 'posts/hello');
  assert.equal(originHref(origins, 'mirror', '?tab=1#a'), root + '?tab=1#a');
  assert.equal(originHref(origins, 'mirror', '#sec'), root + '#sec');
  assert.equal(originHref(origins, 'mirror', origins.mirror + path), origins.mirror + path);
  for (const value of [undefined, '', '  ', '//evil.test', '//mirror.example.test/path', '/\\evil.test', '/\t/evil.test', 'https://evil.test/path', 'javascript:alert(1)']) {
    assert.equal(originHref(origins, 'mirror', value), root);
  }
  assert.equal(originHref({ mirror: origins.mirror + '///' }, 'mirror'), root);
});

test('resolveOriginHref preserves managed paths by default and supports root-only and fallback options', () => {
  const path = '/docs?a=%2B%20&b=x+y#h%20i';
  const root = `${origins.mirror}/`;
  assert.equal(resolveOriginHref(origins, origins.primary + path, 'mirror'), origins.mirror + path);
  assert.equal(resolveOriginHref(origins, '/docs?a=1#h', 'mirror'), root + 'docs?a=1#h');
  assert.equal(resolveOriginHref(origins, '?tab=1#a', 'mirror'), root + '?tab=1#a');
  assert.equal(resolveOriginHref(origins, '#sec', 'mirror'), root + '#sec');
  assert.equal(resolveOriginHref(origins, origins.primary + '//docs?x=1#h', 'mirror'), origins.mirror + '//docs?x=1#h');
  for (const value of [origins.primary + path, path, '?a=1', '#h']) {
    assert.equal(resolveOriginHref(origins, value, 'mirror', { preservePath: false }), root);
  }
  for (const value of [undefined, '', '   ', 'not a URL', 'https://', '//evil.test', '/\\evil.test']) {
    assert.equal(resolveOriginHref(origins, value, 'mirror'), root);
    assert.equal(resolveOriginHref(origins, value, 'mirror', { fallbackPath: '/fallback?a=1#h' }), root + 'fallback?a=1#h');
  }
  assert.equal(resolveOriginHref(origins, undefined, 'mirror', { fallbackPath: '//evil.test' }), root);
  assert.equal(resolveOriginHref(origins, 'blob:' + origins.primary + '/abc', 'mirror', { fallbackPath: '/fallback' }), root + 'fallback');
  assert.equal(resolveOriginHref(origins, '  https://evil.test' + path + '  ', 'mirror', { preservePath: false }), 'https://evil.test' + path);
});

test('switchOriginUrl handles URL, LocationLike, relative references and managed-only switching', () => {
  const path = '/docs?a=%2F%3F&b=x+y#h%20i';
  const expected = origins.mirror + path;
  const absolute = origins.primary + path;
  assert.equal(switchOriginUrl(absolute, origins, 'mirror'), expected);
  assert.equal(switchOriginUrl(new URL(absolute), origins, 'mirror', { onlyManaged: true }), expected);
  assert.equal(switchOriginUrl({ href: absolute }, origins, 'mirror'), expected);
  assert.equal(switchOriginUrl({ pathname: '/docs', search: '?a=%2F%3F&b=x+y', hash: '#h%20i' }, origins, 'mirror'), expected);
  assert.equal(switchOriginUrl('/docs?a=1#h', origins, 'mirror'), origins.mirror + '/docs?a=1#h');
  assert.equal(switchOriginUrl('?a=1#h', origins, 'mirror'), origins.mirror + '/?a=1#h');
  assert.equal(switchOriginUrl({ hash: '#h' }, origins, 'mirror'), origins.mirror + '/#h');
  const external = 'https://custom.example.test' + path;
  assert.equal(switchOriginUrl(external, origins, 'mirror'), expected);
  assert.equal(switchOriginUrl(external, origins, 'mirror', { onlyManaged: true }), external);
  assert.equal(switchOriginUrl({ href: external }, origins, 'mirror', { onlyManaged: true }), external);
  for (const value of ['//evil.test', '/\\evil.test', '', 'not a URL', {}]) {
    assert.equal(switchOriginUrl(value, origins, 'mirror', { fallbackPath: '/fallback#h' }), origins.mirror + '/fallback#h');
  }
});

test('diagnostics emit idle, pending, individual settlements and completed results with defensive snapshots', async () => {
  let now = 100;
  const resolvers = new Map<string, (value: Response) => void>();
  const { router, stored } = fixture(url => new Promise(resolve => resolvers.set(new URL(String(url)).origin, resolve)), { timeoutMs: 1000, now: () => now });
  const events: OriginProbeDiagnostics<Source>[] = [];
  const unsubscribe = router.subscribeDiagnostics(diagnostics => events.push(diagnostics));
  const unmount = router.mount(() => {}, { autoProbe: false });
  assert.equal(events[0].round, 0);
  assert.equal(events[0].outcomes.primary.status, 'idle');
  assert.equal(events[0].timeoutMs, 1000);
  assert.equal(events[0].switchThreshold, 0.8);
  const round = router.retest();
  assert.equal(router.diagnostics.round, 1);
  assert.equal(router.diagnostics.inFlight, true);
  assert.equal(router.diagnostics.startedAt, 100);
  assert.equal(router.diagnostics.outcomes.primary.status, 'pending');
  assert.equal(router.diagnostics.outcomes.mirror.status, 'pending');
  now = 115;
  resolvers.get(origins.mirror)!(response());
  await wait();
  assert.equal(router.diagnostics.outcomes.mirror.status, 'ok');
  assert.equal(router.diagnostics.outcomes.mirror.elapsed, 15);
  assert.equal(router.diagnostics.outcomes.primary.status, 'pending');
  now = 160;
  resolvers.get(origins.primary)!(response());
  await round;
  const done = router.getDiagnostics();
  assert.equal(done.inFlight, false);
  assert.equal(done.cancelled, false);
  assert.equal(done.completedAt, 160);
  assert.equal(done.durationMs, 60);
  assert.equal(done.activeSource, 'mirror');
  assert.equal(done.recommendedSource, 'mirror');
  assert.equal(done.measured, true);
  assert.deepEqual(done.results, [{ source: 'primary', elapsed: 60 }, { source: 'mirror', elapsed: 15 }]);
  assert.equal(done.outcomes.primary.bytesReceived, config.probeBytes);
  assert.equal(done.outcomes.primary.httpStatus, 200);
  assert.equal(done.outcomes.primary.origin, origins.primary);
  assert.ok(events.some(event => event.inFlight && event.outcomes.primary.status === 'pending' && event.outcomes.mirror.status === 'ok'));
  assert.deepEqual(events.at(-1), done);
  done.results[0].elapsed = 999;
  done.outcomes.primary.status = 'idle';
  assert.equal(router.diagnostics.results[0].elapsed, 60);
  assert.equal(router.diagnostics.outcomes.primary.status, 'ok');
  router.select('primary');
  assert.equal(events.at(-1)?.mode, 'manual');
  assert.equal(events.at(-1)?.activeSource, 'primary');
  assert.equal(events.at(-1)?.recommendedSource, 'mirror');
  assert.deepEqual(JSON.parse(stored.get(config.storageKey)!), router.snapshot);
  unsubscribe();
  unsubscribe();
  const count = events.length;
  router.select('auto');
  assert.equal(events.length, count);
  assert.equal(router.diagnostics.mode, 'auto');
  assert.equal(router.diagnostics.activeSource, 'mirror');
  unmount();
});

test('diagnostics classify transport and verification failures precisely', async () => {
  const cases: { status: OriginProbeStatus; fetcher: typeof fetch; httpStatus?: number; bytesReceived?: number }[] = [
    { status: 'http-error', fetcher: async () => response(bytes, 503), httpStatus: 503 },
    { status: 'invalid-mime', fetcher: async () => response(bytes, 200, { 'content-type': 'text/html' }) },
    { status: 'invalid-encoding', fetcher: async () => response(bytes, 200, { 'content-encoding': 'gzip' }) },
    { status: 'size-mismatch', fetcher: async () => response(bytes.slice(1)), bytesReceived: config.probeBytes - 1 },
    { status: 'size-mismatch', fetcher: async () => response(new Uint8Array(config.probeBytes + 1)), bytesReceived: config.probeBytes + 1 },
    { status: 'size-mismatch', fetcher: async () => response(bytes, 200, { 'content-length': '1' }), bytesReceived: 0 },
    { status: 'hash-mismatch', fetcher: async () => response(new Uint8Array(config.probeBytes)), bytesReceived: config.probeBytes },
    { status: 'network-error', fetcher: async () => { throw new Error('offline'); } },
    { status: 'aborted', fetcher: async () => { throw new DOMException('Aborted', 'AbortError'); } },
    { status: 'timeout', fetcher: hanging },
  ];
  for (const item of cases) {
    const { router } = fixture(item.fetcher);
    const unmount = router.mount(() => {}, { autoProbe: false });
    await router.retest();
    for (const outcome of Object.values(router.diagnostics.outcomes)) {
      assert.equal(outcome.status, item.status);
      assert.equal(outcome.ok, false);
      assert.ok(outcome.error);
      assert.ok(outcome.elapsed! >= 0);
      if (item.httpStatus !== undefined) assert.equal(outcome.httpStatus, item.httpStatus);
      if (item.bytesReceived !== undefined) assert.equal(outcome.bytesReceived, item.bytesReceived);
    }
    assert.equal(router.diagnostics.inFlight, false);
    assert.equal(router.diagnostics.cancelled, false);
    assert.equal(router.diagnostics.measured, false);
    assert.deepEqual(router.diagnostics.results, []);
    unmount();
  }
});

test('cancelled and superseded diagnostic rounds ignore late transports and hashes', async () => {
  let hold = true;
  let resolveFetch!: (value: Response) => void;
  let resolveHash!: (value: string) => void;
  const { router } = fixture(async url => hold && String(url).startsWith(origins.primary) ? new Promise(resolve => { resolveFetch = resolve; }) : response(), {
    timeoutMs: 1000,
    digest: async () => hold ? new Promise(resolve => { resolveHash = resolve; }) : config.probeSha256,
  });
  const events: OriginProbeDiagnostics<Source>[] = [];
  const unsubscribe = router.subscribeDiagnostics(value => events.push(value));
  const unmount = router.mount(() => {}, { autoProbe: false });
  const old = router.retest();
  await wait();
  assert.equal(typeof resolveHash, 'function');
  hold = false;
  await router.retest();
  const cancelled = events.find(event => event.round === 1 && event.cancelled)!;
  assert.equal(cancelled.inFlight, false);
  assert.equal(cancelled.outcomes.primary.status, 'aborted');
  assert.equal(cancelled.outcomes.mirror.status, 'aborted');
  const expected = router.diagnostics;
  const count = events.length;
  assert.equal(expected.round, 2);
  assert.equal(expected.cancelled, false);
  assert.equal(expected.outcomes.primary.status, 'ok');
  resolveFetch(response());
  resolveHash(config.probeSha256);
  await old;
  await wait();
  assert.deepEqual(router.getDiagnostics(), expected);
  assert.equal(events.length, count);
  hold = true;
  const third = router.retest();
  router.select('mirror');
  await third;
  assert.equal(router.diagnostics.cancelled, true);
  assert.equal(router.diagnostics.inFlight, false);
  assert.equal(router.diagnostics.outcomes.primary.status, 'aborted');
  assert.equal(router.diagnostics.mode, 'manual');
  assert.equal(router.diagnostics.activeSource, 'mirror');
  unsubscribe();
  unmount();
});

test('diagnostics retain a verified peer when another hash passes the deadline', async () => {
  let resolveHash!: (hash: string) => void;
  let hashes = 0;
  const { router } = fixture(async () => response(), { digest: async () => ++hashes === 1 ? config.probeSha256 : new Promise(resolve => { resolveHash = resolve; }) });
  const unmount = router.mount(() => {}, { autoProbe: false });
  await router.retest();
  const expected = router.diagnostics;
  assert.equal(expected.outcomes.primary.status, 'ok');
  assert.equal(expected.outcomes.mirror.status, 'timeout');
  assert.equal(expected.results.length, 1);
  resolveHash(config.probeSha256);
  await wait();
  assert.deepEqual(router.diagnostics, expected);
  unmount();
});

test('diagnostics mark unfinished outcomes aborted on last unmount, retaining settled peers', async () => {
  const { router } = fixture(async url => String(url).startsWith(origins.primary) ? response() : hanging(), { timeoutMs: 1000 });
  const unmount = router.mount(() => {}, { autoProbe: false });
  const events: OriginProbeDiagnostics<Source>[] = [];
  const unsubscribe = router.subscribeDiagnostics(value => events.push(value));
  const round = router.retest();
  await wait();
  unmount();
  await round;
  const final = events.at(-1)!;
  assert.equal(final.cancelled, true);
  assert.equal(final.inFlight, false);
  assert.equal(final.outcomes.primary.status, 'ok');
  assert.equal(final.outcomes.mirror.status, 'aborted');
  assert.equal(final.results.length, 1);
  assert.equal(router.snapshot.status, 'ready');
  unsubscribe();
});
