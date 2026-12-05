import { createOriginRouteProber, resolveOriginHref } from '../index.ts';
import './style.css';

type DemoOrigin = 'cloudflare' | 'edgeone' | 'fastly';
type FaultMode = 'ok' | 'bad-hash' | 'gzip' | 'http-500' | 'timeout';

const ORIGINS: Record<DemoOrigin, string> = {
  cloudflare: 'https://cf.cdn.example',
  edgeone: 'https://eo.cdn.example',
  fastly: 'https://fastly.cdn.example',
};

const LABELS: Record<DemoOrigin, string> = {
  cloudflare: 'Cloudflare',
  edgeone: 'EdgeOne',
  fastly: 'Fastly',
};

const PROBE_BYTES = 32768;
const PROBE_BODY = new Uint8Array(PROBE_BYTES);
for (let i = 0; i < PROBE_BYTES; i++) PROBE_BODY[i] = (i * 31 + 17) & 0xff;

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

const simConfig: Record<DemoOrigin, { latency: number; fault: FaultMode; status: string; ok?: boolean }> = {
  cloudflare: { latency: 260, fault: 'ok', status: 'idle' },
  edgeone: { latency: 140, fault: 'ok', status: 'idle' },
  fastly: { latency: 310, fault: 'ok', status: 'idle' },
};

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const id = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

async function init() {
  const expectedSha256 = await sha256Hex(PROBE_BODY);

  const simulatedFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const key = (Object.keys(ORIGINS) as DemoOrigin[]).find(k => url.startsWith(ORIGINS[k]));
    if (!key) throw new Error('Unknown origin');

    const cfg = simConfig[key];
    simConfig[key].status = 'probing…';
    simConfig[key].ok = undefined;
    renderOrigins();

    if (cfg.fault === 'timeout') {
      await sleep(1500, init?.signal);
      simConfig[key].status = 'timed out';
      simConfig[key].ok = false;
      renderOrigins();
      throw new Error('Timeout');
    }

    await sleep(cfg.latency, init?.signal);

    if (cfg.fault === 'http-500') {
      simConfig[key].status = 'rejected (HTTP 500)';
      simConfig[key].ok = false;
      renderOrigins();
      return new Response(PROBE_BODY, { status: 500, headers: { 'content-type': 'application/octet-stream' } });
    }
    if (cfg.fault === 'gzip') {
      simConfig[key].status = 'rejected (gzip)';
      simConfig[key].ok = false;
      renderOrigins();
      return new Response(PROBE_BODY, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' } });
    }
    if (cfg.fault === 'bad-hash') {
      const corrupted = PROBE_BODY.slice();
      corrupted[0] ^= 0xff;
      simConfig[key].status = 'rejected (SHA-256 mismatch)';
      simConfig[key].ok = false;
      renderOrigins();
      return new Response(corrupted, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }

    simConfig[key].status = `${cfg.latency} ms · SHA-256 ✓`;
    simConfig[key].ok = true;
    renderOrigins();
    return new Response(PROBE_BODY.slice(), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  };

  const prober = createOriginRouteProber(
    {
      origins: ORIGINS,
      defaultOrigin: 'cloudflare',
      storageKey: 'origin-route-probe.demo.v1',
      version: 'demo-v1',
      probePath: '/__route/probe-v1.bin',
      probeBytes: PROBE_BYTES,
      probeSha256: expectedSha256,
      switchThreshold: 0.8,
      enabled: true,
    },
    { fetch: simulatedFetch, timeoutMs: 1000, retryDelayMs: 60000 },
  );

  const originsEl = document.getElementById('origins-list')!;
  const runBtn = document.getElementById('run-probe') as HTMLButtonElement;
  const statusPill = document.getElementById('status-pill')!;
  const activeSource = document.getElementById('active-source')!;
  const activeMode = document.getElementById('active-mode')!;
  const autoSource = document.getElementById('auto-source')!;
  const measuredFlag = document.getElementById('measured-flag')!;
  const resolvedHref = document.getElementById('resolved-href')!;
  const stateJson = document.getElementById('state-json')!;
  const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'));

  function renderOrigins() {
    const snap = prober.snapshot;
    originsEl.innerHTML = '';
    for (const key of Object.keys(ORIGINS) as DemoOrigin[]) {
      const cfg = simConfig[key];
      const row = document.createElement('div');
      row.className = `origin-row${snap.source === key ? ' winner' : ''}`;
      const pct = cfg.ok === false ? 100 : Math.min(100, Math.round((cfg.latency / 1000) * 100));
      row.innerHTML = `
        <div class="origin-top">
          <div class="origin-name">
            <span>${LABELS[key]}</span>
            ${key === 'cloudflare' ? '<span class="tag">default</span>' : ''}
            ${snap.source === key ? '<span class="tag">active</span>' : ''}
          </div>
          <span class="origin-result ${cfg.ok === true ? 'ok' : cfg.ok === false ? 'err' : ''}">${cfg.status}</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${cfg.ok === true ? 'ok' : cfg.ok === false ? 'err' : ''}" style="width:${pct}%"></div></div>
        <div class="origin-controls">
          <label class="slider-wrap">
            <span>Latency</span>
            <input type="range" min="40" max="900" step="10" value="${cfg.latency}" data-latency="${key}" />
            <span class="mono">${cfg.latency}ms</span>
          </label>
          <select data-fault="${key}" aria-label="${LABELS[key]} fault mode">
            <option value="ok" ${cfg.fault === 'ok' ? 'selected' : ''}>Healthy (200)</option>
            <option value="bad-hash" ${cfg.fault === 'bad-hash' ? 'selected' : ''}>Bad SHA-256</option>
            <option value="gzip" ${cfg.fault === 'gzip' ? 'selected' : ''}>Compressed (gzip)</option>
            <option value="http-500" ${cfg.fault === 'http-500' ? 'selected' : ''}>HTTP 500</option>
            <option value="timeout" ${cfg.fault === 'timeout' ? 'selected' : ''}>Timeout (&gt;1s)</option>
          </select>
        </div>
      `;
      originsEl.appendChild(row);
    }

    originsEl.querySelectorAll<HTMLInputElement>('input[data-latency]').forEach(input => {
      input.addEventListener('input', () => {
        const key = input.dataset.latency as DemoOrigin;
        simConfig[key].latency = Number(input.value);
        const label = input.nextElementSibling;
        if (label) label.textContent = `${cfgLatency(key)}ms`;
      });
    });

    originsEl.querySelectorAll<HTMLSelectElement>('select[data-fault]').forEach(select => {
      select.addEventListener('change', () => {
        const key = select.dataset.fault as DemoOrigin;
        simConfig[key].fault = select.value as FaultMode;
      });
    });
  }

  const cfgLatency = (key: DemoOrigin) => simConfig[key].latency;

  prober.mount(state => {
    statusPill.textContent = state.status;
    statusPill.className = `pill${state.status === 'pending' ? ' pending' : ''}`;
    runBtn.disabled = state.status === 'pending';
    activeSource.textContent = state.source;
    activeMode.textContent = state.mode;
    autoSource.textContent = state.automaticSource;
    measuredFlag.textContent = String(state.measured);
    resolvedHref.textContent = resolveOriginHref(ORIGINS, ORIGINS.cloudflare, state.source);
    stateJson.textContent = JSON.stringify(state, null, 2);

    for (const btn of modeButtons) {
      const target = btn.dataset.select;
      const isActive = (state.mode === 'auto' && target === 'auto') || (state.mode === 'manual' && target === state.source);
      btn.classList.toggle('active', isActive);
    }
    renderOrigins();
  }, { autoProbe: false });

  runBtn.addEventListener('click', () => { void prober.retest(); });
  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      prober.select(btn.dataset.select as 'auto' | DemoOrigin);
    });
  }

  void prober.retest();
}

void init();
