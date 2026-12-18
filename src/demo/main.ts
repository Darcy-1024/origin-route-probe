import { createOriginRouteProber, resolveOriginHref, switchOriginUrl } from '../index.ts';
import type { OriginProbeDiagnostics } from '../index.ts';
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

const simConfig: Record<DemoOrigin, { latency: number; fault: FaultMode }> = {
  cloudflare: { latency: 260, fault: 'ok' },
  edgeone: { latency: 140, fault: 'ok' },
  fastly: { latency: 310, fault: 'ok' },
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

    const cfg = { ...simConfig[key] };

    if (cfg.fault === 'timeout') {
      await sleep(1500, init?.signal);
      throw new Error('Timeout');
    }

    await sleep(cfg.latency, init?.signal);

    if (cfg.fault === 'http-500') {
      return new Response(PROBE_BODY, { status: 500, headers: { 'content-type': 'application/octet-stream' } });
    }
    if (cfg.fault === 'gzip') {
      return new Response(PROBE_BODY, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' } });
    }
    if (cfg.fault === 'bad-hash') {
      const corrupted = PROBE_BODY.slice();
      corrupted[0] ^= 0xff;
      return new Response(corrupted, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }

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
  const diagnosticsJson = document.getElementById('diagnostics-json')!;
  const sourceUrl = document.getElementById('source-url') as HTMLInputElement;
  const switchedUrl = document.getElementById('switched-url')!;
  const configuredHref = document.getElementById('configured-href')!;
  const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'));

  function createOriginRows() {
    for (const key of Object.keys(ORIGINS) as DemoOrigin[]) {
      const cfg = simConfig[key];
      const row = document.createElement('div');
      row.className = 'origin-row';
      row.dataset.origin = key;
      row.innerHTML = `
        <div class="origin-top">
          <div class="origin-name">
            <span>${LABELS[key]}</span>
            ${key === 'cloudflare' ? '<span class="tag">default</span>' : ''}
            <span class="tag active-tag" hidden>active</span>
          </div>
          <span class="origin-result" aria-live="polite">idle</span>
        </div>
        <div class="bar-track" aria-hidden="true"><div class="bar-fill"></div></div>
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
        if (label) label.textContent = `${simConfig[key].latency}ms`;
      });
    });

    originsEl.querySelectorAll<HTMLSelectElement>('select[data-fault]').forEach(select => {
      select.addEventListener('change', () => {
        const key = select.dataset.fault as DemoOrigin;
        simConfig[key].fault = select.value as FaultMode;
      });
    });
  }

  function renderOrigins(diagnostics: OriginProbeDiagnostics<DemoOrigin>) {
    for (const row of originsEl.querySelectorAll<HTMLElement>('[data-origin]')) {
      const key = row.dataset.origin as DemoOrigin;
      const outcome = diagnostics.outcomes[key];
      const active = diagnostics.activeSource === key;
      const pending = outcome.status === 'pending';
      const failed = !outcome.ok && !pending && outcome.status !== 'idle';
      const tone = outcome.ok ? 'ok' : failed ? 'err' : pending ? 'pending' : '';
      const status = row.querySelector<HTMLElement>('.origin-result')!;
      const bar = row.querySelector<HTMLElement>('.bar-fill')!;
      row.classList.toggle('winner', active);
      row.querySelector<HTMLElement>('.active-tag')!.hidden = !active;
      status.className = `origin-result ${tone}`;
      const label = outcome.ok ? 'SHA-256 ✓' : outcome.status === 'http-error' ? `HTTP ${outcome.httpStatus}` : outcome.status;
      status.textContent = outcome.elapsed === undefined ? label : `${Math.round(outcome.elapsed)} ms · ${label}`;
      status.title = outcome.error ?? '';
      bar.className = `bar-fill ${tone}`;
      bar.style.width = pending ? '' : `${Math.min(100, Math.max(0, (outcome.elapsed ?? 0) / diagnostics.timeoutMs * 100))}%`;
    }
  }

  function renderPreview() {
    const source = prober.diagnostics.activeSource;
    switchedUrl.textContent = switchOriginUrl(sourceUrl.value, ORIGINS, source);
    configuredHref.textContent = resolveOriginHref(ORIGINS, sourceUrl.value, source);
  }

  createOriginRows();
  prober.mount(() => {}, { autoProbe: false });
  prober.subscribeDiagnostics(diagnostics => {
    statusPill.textContent = diagnostics.inFlight ? 'pending' : diagnostics.cancelled ? 'cancelled' : 'ready';
    statusPill.className = `pill${diagnostics.inFlight || diagnostics.cancelled ? ' pending' : ''}`;
    runBtn.disabled = diagnostics.inFlight;
    activeSource.textContent = diagnostics.activeSource;
    activeMode.textContent = diagnostics.mode;
    autoSource.textContent = diagnostics.recommendedSource;
    measuredFlag.textContent = String(diagnostics.measured);
    resolvedHref.textContent = resolveOriginHref(ORIGINS, ORIGINS.cloudflare, diagnostics.activeSource);
    diagnosticsJson.textContent = JSON.stringify(diagnostics, null, 2);

    for (const btn of modeButtons) {
      const target = btn.dataset.select;
      const isActive = (diagnostics.mode === 'auto' && target === 'auto') || (diagnostics.mode === 'manual' && target === diagnostics.activeSource);
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    }
    renderOrigins(diagnostics);
    renderPreview();
  });
  sourceUrl.addEventListener('input', renderPreview);

  runBtn.addEventListener('click', () => { void prober.retest(); });
  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      prober.select(btn.dataset.select as 'auto' | DemoOrigin);
    });
  }

  void prober.retest();
}

void init();
