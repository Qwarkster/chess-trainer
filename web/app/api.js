/**
 * API client for the brief §7.1 contract. When the server does not expose an
 * engine endpoint yet (Wave 1A not merged), requests are served by the
 * in-browser mock engine instead of failing.
 */
import { createMockEngine } from './engine-mock.js';

export class ApiError extends Error {
  constructor(code, message, details = null) {
    super(message || 'Request failed');
    this.name = 'ApiError';
    this.code = code || 'error';
    this.details = details;
  }
}

function normalizeEngine(payload) {
  const engine = payload && typeof payload.engine === 'object' && payload.engine ? payload.engine : null;
  if (!engine) {
    return {
      ok: false,
      state: 'starting',
      name: 'Stockfish 19',
      mock: false,
      threads: null,
      hash_mb: null,
      detail: 'Engine status is not reported yet',
    };
  }
  const ok = engine.ok === true;
  let state = engine.state;
  if (!state) state = ok ? 'ready' : 'starting';
  if (engine.ok === false && state === 'ready') state = 'error';
  return {
    ok: ok && state === 'ready',
    state,
    name: engine.name || 'Stockfish 19',
    mock: Boolean(engine.mock),
    threads: engine.threads ?? null,
    hash_mb: engine.hash_mb ?? null,
    detail: engine.detail || (ok ? 'Engine ready' : 'Engine not ready'),
  };
}

function normalizeHealth(payload) {
  const engine = normalizeEngine(payload);
  return {
    status: payload?.status || (engine.ok ? 'ok' : 'degraded'),
    version: payload?.version || '0.1.0',
    release: payload?.release || null,
    db: payload?.db || 'missing',
    engine,
    raw: payload || null,
  };
}

export function createApi(options = {}) {
  const params = options.params || new URLSearchParams();
  const fetchImpl = options.fetchImpl || ((...args) => window.fetch(...args));
  const requestedLatency = params.get('latency');
  const forcedMock = params.get('mock');
  const engineParam = params.get('engine');
  const mock = createMockEngine({
    latencyMs: requestedLatency != null && requestedLatency !== '' ? Number(requestedLatency) : 420,
    state: engineParam && ['ready', 'starting', 'paused', 'error'].includes(engineParam) ? engineParam : 'ready',
  });
  let mode = null;
  let lastHealth = null;
  let mockStateApplied = false;

  async function detect() {
    if (forcedMock === '1' || forcedMock === 'true') {
      mode = 'mock';
    } else if (forcedMock === '0' || forcedMock === 'false') {
      mode = 'real';
    } else {
      try {
        const res = await fetchImpl('/healthz', { headers: { Accept: 'application/json' }, cache: 'no-store' });
        if (res.ok) {
          const payload = await res.json();
          // The bootstrap server only reports status/version/db; the real engine
          // field lands with Wave 1A. Until then, emulate the API locally.
          mode = payload && payload.engine && typeof payload.engine === 'object' ? 'real' : 'mock';
        } else {
          mode = 'mock';
        }
      } catch {
        mode = 'mock';
      }
    }
    lastHealth = await getHealth();
    return lastHealth;
  }

  async function getHealth() {
    if (mode === 'mock' || mode === null) {
      if (!mockStateApplied && engineParam && ['ready', 'starting', 'paused', 'error'].includes(engineParam)) {
        mock.setState(engineParam);
        mockStateApplied = true;
      }
      const payload = await mock.health();
      lastHealth = normalizeHealth(payload);
      lastHealth.mode = 'mock';
      return lastHealth;
    }
    try {
      const res = await fetchImpl('/healthz', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) throw new ApiError(`http_${res.status}`, `Health check failed (${res.status})`);
      const payload = await res.json();
      lastHealth = normalizeHealth(payload);
      lastHealth.mode = 'real';
      return lastHealth;
    } catch (error) {
      lastHealth = normalizeHealth(null);
      lastHealth.mode = 'real';
      lastHealth.engine.state = 'error';
      lastHealth.engine.detail = error.message || 'Server unreachable';
      return lastHealth;
    }
  }

  async function play(payload) {
    if (mode === 'mock' || mode === null) {
      return mock.play(payload);
    }
    let res;
    try {
      res = await fetchImpl('/api/engine/play', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      throw new ApiError('network_error', 'Could not reach the local engine service. Check that the server is running.');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = data?.error || {};
      throw new ApiError(err.code || `http_${res.status}`, err.message || `Engine request failed (${res.status})`, err.details);
    }
    if (!data || !data.move) throw new ApiError('bad_response', 'Engine returned an unexpected response');
    return data;
  }

  async function hint(payload) {
    // Hints are computed locally from the same position; no raw engine access.
    return mock.hint(payload);
  }

  async function checkEngine() {
    if (mode === 'mock' || mode === null) {
      mock.setState('ready', 'local mock engine');
    }
    return getHealth();
  }

  function setEngineState(state) {
    mock.setState(state);
  }

  return {
    detect,
    getHealth,
    play,
    hint,
    checkEngine,
    setEngineState,
    getMode: () => mode,
    isMock: () => mode === 'mock' || mode === null,
    get health() {
      return lastHealth;
    },
    mock,
  };
}
