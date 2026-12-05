import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { chooseOrigin, createOriginRouteProber, originHref, OriginRouteProber, resolveOriginHref, usesManagedOrigin } from './index.ts';
import type { OriginRouteConfig, OriginRouteDependencies } from './index.ts';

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
