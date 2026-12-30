/**
 * Wave 2 API client methods (contract: server/API_CONTRACT_WAVE2.md).
 *
 * Routes to the in-browser mock backend when the API is in mock mode (?mock=1
 * or a server without Wave 2 health fields) and to same-origin /api/... JSON
 * endpoints otherwise. Errors are normalised to ApiError via makeError.
 */

function cleanQuery(query = {}) {
  const out = {};
  for (const [k, v] of Object.entries(query || {})) {
    if (v == null || v === '' || v === false) continue;
    if (Array.isArray(v)) {
      if (v.length) out[k] = v.join(',');
    } else if (typeof v === 'object') {
      out[k] = JSON.stringify(v);
    } else {
      out[k] = String(v);
    }
  }
  return out;
}

export function createWave2Client({ fetchImpl, getMode, backend, makeError }) {
  const isMock = () => {
    const mode = getMode();
    return mode === 'mock' || mode === null;
  };

  function wrap(error) {
    if (error && error.isApiError) return error;
    if (error && (error.name === 'AbortError' || error.code === 'cancelled')) {
      const err = makeError('cancelled', error.message || 'Cancelled');
      err.name = 'AbortError';
      return err;
    }
    return makeError(error?.code || 'error', error?.message || 'Request failed', error?.details ?? null);
  }

  async function mockCall(fn) {
    try {
      return await fn();
    } catch (error) {
      throw wrap(error);
    }
  }

  async function request(method, path, { query = null, body = null, signal = null, parse = 'json' } = {}) {
    const qs = cleanQuery(query);
    const search = new URLSearchParams(qs).toString();
    const url = `${path}${search ? `?${search}` : ''}`;
    const init = {
      method,
      headers: { Accept: 'application/json', ...(body != null ? { 'Content-Type': 'application/json' } : {}) },
      ...(signal ? { signal } : {}),
      ...(body != null ? { body: JSON.stringify(body) } : {}),
    };
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (error) {
      if (error?.name === 'AbortError') throw wrap(error);
      throw makeError('network_error', 'Could not reach the local Tempo service. Check that the server is running.');
    }
    if (parse === 'text') {
      if (!res.ok) {
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        const err = data?.error || {};
        throw makeError(err.code || `http_${res.status}`, err.message || `Request failed (${res.status})`, err.details);
      }
      return res.text();
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = data?.error || {};
      throw makeError(err.code || `http_${res.status}`, err.message || `Request failed (${res.status})`, err.details);
    }
    return data;
  }

  /* ---------------------------------------------------------------- games */

  async function listGames(query = {}) {
    if (isMock()) return mockCall(() => backend.listGames(query));
    return request('GET', '/api/games', { query: { limit: query.limit, offset: query.offset, source: query.source, result: query.result } });
  }

  async function getGame(gameId) {
    if (isMock()) return mockCall(() => backend.getGame(gameId));
    return request('GET', `/api/games/${encodeURIComponent(gameId)}`);
  }

  async function deleteGame(gameId) {
    if (isMock()) return mockCall(() => backend.deleteGame(gameId));
    return request('DELETE', `/api/games/${encodeURIComponent(gameId)}`);
  }

  async function importPgn(payload) {
    if (isMock()) return mockCall(() => backend.importPgn(payload));
    return request('POST', '/api/games/import', { body: payload });
  }

  async function importLichess(payload, opts = {}) {
    if (isMock()) {
      return mockCall(() => backend.importLichess(payload, opts));
    }
    opts.onProgress?.({ stage: 'Requesting games from Lichess', pct: 30 });
    const result = await request('POST', '/api/games/import/lichess', { body: payload, signal: opts.signal });
    opts.onProgress?.({ stage: 'Import complete', pct: 100 });
    return result;
  }

  async function importChesscom(payload, opts = {}) {
    if (isMock()) {
      return mockCall(() => backend.importChesscom(payload, opts));
    }
    opts.onProgress?.({ stage: 'Requesting archives from Chess.com', pct: 30 });
    const result = await request('POST', '/api/games/import/chesscom', { body: payload, signal: opts.signal });
    opts.onProgress?.({ stage: 'Import complete', pct: 100 });
    return result;
  }

  async function importJobs(query = {}) {
    if (isMock()) return mockCall(() => ({ jobs: backend.importHistory() }));
    return request('GET', '/api/import/jobs', { query });
  }

  async function getAnnotations(gameId) {
    if (isMock()) return mockCall(() => backend.getAnnotations(gameId));
    return request('GET', `/api/games/${encodeURIComponent(gameId)}/annotations`);
  }

  async function saveAnnotation(gameId, ply, patch) {
    if (isMock()) return mockCall(() => backend.putAnnotation(gameId, ply, patch));
    return request('PUT', `/api/games/${encodeURIComponent(gameId)}/annotations/${Number(ply)}`, { body: patch });
  }

  async function deleteAnnotation(gameId, ply) {
    if (isMock()) return mockCall(() => backend.deleteAnnotation(gameId, ply));
    return request('DELETE', `/api/games/${encodeURIComponent(gameId)}/annotations/${Number(ply)}`);
  }

  async function variations(gameId, payload) {
    if (isMock()) return mockCall(() => backend.variations(gameId, payload));
    return request('POST', `/api/games/${encodeURIComponent(gameId)}/variations`, { body: payload });
  }

  async function exportPgn(gameId, format = 'pgn') {
    if (isMock()) return mockCall(() => backend.exportPgn(gameId, format));
    if (format === 'json') {
      const payload = await request('GET', `/api/games/${encodeURIComponent(gameId)}/pgn`, { query: { format: 'json' } });
      return payload.pgn || '';
    }
    return request('GET', `/api/games/${encodeURIComponent(gameId)}/pgn`, { parse: 'text' });
  }

  /* ---------------------------------------------------------------- analysis */

  async function analysisClassify(payload) {
    if (isMock()) return mockCall(() => backend.classifyMoves(payload));
    return request('POST', '/api/analysis/classify', { body: payload });
  }

  async function analysisMoves(payload) {
    if (isMock()) return mockCall(() => backend.analysisMoves(payload));
    return request('POST', '/api/analysis/moves', { body: payload });
  }

  async function analysisJobs(query = {}) {
    if (isMock()) return mockCall(() => backend.analysisJobs(query));
    return request('GET', '/api/analysis/jobs', { query });
  }

  async function analysisLines({ fen, cp = 0, mate = null } = {}) {
    if (isMock()) return mockCall(() => backend.analysisLines(fen, cp, mate));
    return [];
  }

  /* ---------------------------------------------------------------- puzzles */

  async function puzzlesNext(query = {}) {
    if (isMock()) return mockCall(() => backend.puzzlesNext(query));
    return request('GET', '/api/puzzles/next', { query });
  }

  async function puzzleDetail(puzzleId) {
    if (isMock()) return mockCall(() => backend.puzzleDetail(puzzleId));
    return request('GET', `/api/puzzles/${encodeURIComponent(puzzleId)}`);
  }

  async function puzzleMove(puzzleId, payload) {
    if (isMock()) return mockCall(() => backend.puzzleMove(puzzleId, payload));
    return request('POST', `/api/puzzles/${encodeURIComponent(puzzleId)}/move`, { body: payload });
  }

  async function puzzleHint(puzzleId, payload) {
    if (isMock()) return mockCall(() => backend.puzzleHint(puzzleId, payload));
    return request('POST', `/api/puzzles/${encodeURIComponent(puzzleId)}/hint`, { body: payload });
  }

  async function puzzleAttempt(puzzleId, payload) {
    if (isMock()) return mockCall(() => backend.puzzleAttempt(puzzleId, payload));
    return request('POST', `/api/puzzles/${encodeURIComponent(puzzleId)}/attempt`, { body: payload });
  }

  async function tablebase(fen, query = {}) {
    if (isMock()) return mockCall(() => backend.tablebase(fen, query));
    return request('GET', '/api/tablebase', { query: { ...query, fen } });
  }

  /* ---------------------------------------------------------------- openings */

  async function openingsLookup(query = {}) {
    if (isMock()) return mockCall(() => backend.openingsLookup(query));
    return request('GET', '/api/openings/lookup', { query });
  }

  async function explorer(query = {}) {
    if (isMock()) return mockCall(() => backend.explorer(query));
    return request('GET', '/api/explorer', { query });
  }

  async function listRepertoire() {
    if (isMock()) return mockCall(() => backend.listRepertoire());
    return request('GET', '/api/repertoire');
  }

  async function createRepertoire(payload) {
    if (isMock()) return mockCall(() => backend.createRepertoire(payload));
    return request('POST', '/api/repertoire', { body: payload });
  }

  async function getRepertoire(id) {
    if (isMock()) return mockCall(() => backend.getRepertoire(id));
    return request('GET', `/api/repertoire/${encodeURIComponent(id)}`);
  }

  async function updateRepertoire(id, payload) {
    if (isMock()) return mockCall(() => backend.updateRepertoire(id, payload));
    return request('PUT', `/api/repertoire/${encodeURIComponent(id)}`, { body: payload });
  }

  async function deleteRepertoire(id) {
    if (isMock()) return mockCall(() => backend.deleteRepertoire(id));
    return request('DELETE', `/api/repertoire/${encodeURIComponent(id)}`);
  }

  async function repertoireCards(id, query = {}) {
    if (isMock()) return mockCall(() => backend.repertoireCards(id, query));
    return request('GET', `/api/repertoire/${encodeURIComponent(id)}/cards`, { query });
  }

  async function repertoireDue(query = {}) {
    if (isMock()) return mockCall(() => backend.repertoireDue(query));
    return request('GET', '/api/repertoire/cards/due', { query });
  }

  async function repertoireStats() {
    if (isMock()) return mockCall(() => backend.repertoireStats());
    return request('GET', '/api/repertoire/stats');
  }

  async function reviewCard(cardId, payload) {
    if (isMock()) return mockCall(() => backend.reviewCard(cardId, payload));
    return request('POST', `/api/repertoire/cards/${encodeURIComponent(cardId)}/review`, { body: payload });
  }

  /* ---------------------------------------------------------------- progress */

  async function getProgress(query = {}) {
    if (isMock()) return mockCall(() => backend.getProgress(query));
    return request('GET', '/api/progress', { query });
  }

  async function addProgressEvent(payload) {
    if (isMock()) return mockCall(() => backend.addProgressEvent(payload));
    return request('POST', '/api/progress/event', { body: payload });
  }

  async function progressEvents(query = {}) {
    if (isMock()) return mockCall(() => backend.progressEvents(query));
    return request('GET', '/api/progress/events', { query });
  }

  async function exportProgress(format = 'json', query = {}) {
    if (isMock()) return mockCall(() => backend.exportProgress(format).body);
    const payload = await request('GET', '/api/progress/export', { query: { format, ...query } });
    return typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  }

  /* ---------------------------------------------------------------- settings + toolbox */

  async function getSettings() {
    if (isMock()) return mockCall(() => backend.getSettings());
    return request('GET', '/api/settings');
  }

  async function putSettings(patch) {
    if (isMock()) return mockCall(() => backend.putSettings(patch));
    return request('PUT', '/api/settings', { body: patch });
  }

  async function getProfile() {
    if (isMock()) return mockCall(() => backend.getProfile());
    return request('GET', '/api/profile');
  }

  async function putProfile(payload) {
    if (isMock()) return mockCall(() => backend.putProfile(payload));
    return request('PUT', '/api/profile', { body: payload });
  }

  async function toolboxInfo() {
    if (isMock()) return mockCall(() => backend.toolboxInfo());
    return request('GET', '/api/toolbox/info');
  }

  async function toolboxAbout() {
    if (isMock()) return mockCall(() => backend.toolboxAbout());
    return request('GET', '/api/toolbox/about');
  }

  async function toolboxFen(payload) {
    if (isMock()) return mockCall(() => backend.toolboxFen(payload));
    return request('POST', '/api/toolbox/fen', { body: payload });
  }

  async function toolboxPgn(payload) {
    if (isMock()) return mockCall(() => backend.toolboxPgn(payload));
    return request('POST', '/api/toolbox/pgn', { body: payload });
  }

  return {
    backend,
    setMockFlags(flags) {
      backend?.setFlags?.(flags);
    },
    listGames,
    getGame,
    deleteGame,
    importPgn,
    importLichess,
    importChesscom,
    importJobs,
    getAnnotations,
    saveAnnotation,
    deleteAnnotation,
    variations,
    exportPgn,
    analysisClassify,
    analysisMoves,
    analysisJobs,
    analysisLines,
    puzzlesNext,
    puzzleDetail,
    puzzleMove,
    puzzleHint,
    puzzleAttempt,
    tablebase,
    openingsLookup,
    explorer,
    listRepertoire,
    createRepertoire,
    getRepertoire,
    updateRepertoire,
    deleteRepertoire,
    repertoireCards,
    repertoireDue,
    repertoireStats,
    reviewCard,
    getProgress,
    addProgressEvent,
    progressEvents,
    exportProgress,
    getSettings,
    putSettings,
    getProfile,
    putProfile,
    toolboxInfo,
    toolboxAbout,
    toolboxFen,
    toolboxPgn,
  };
}
