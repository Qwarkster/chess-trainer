/**
 * Tempo SPA bootstrap: theme, shell, hash/path router and screen mounting.
 * No build step: ES modules served directly from web/.
 */
import {
  applyTheme,
  readStoredTheme,
  readRoute,
  readParams,
  loadJson,
  h,
  icon,
  clear,
} from './ui.js';
import { buildShell, ROUTE_META } from './shell.js';
import { mountPlay } from './play.js';
import { mountDashboard } from './dashboard.js';
import { mountAnalyze } from './analyze.js';
import { mountPuzzles } from './puzzles.js';
import { mountOpenings } from './openings.js';
import { mountLibrary } from './library.js';
import { mountTools } from './tools.js';
import { mountSettings } from './settings.js';
import { mountAbout } from './about.js';
import { createApi } from './api.js';

let api = null;
let health = null;
let boardThemesData = null;
let keyboardMap = null;
let currentCleanup = null;
let currentShell = null;
let routeToken = 0;

export function title() {
  return document.title;
}

function fallbackBoardThemes() {
  return {
    schema: 'tempo.board-theme.v1',
    themes: {
      midnight: {
        name: 'Midnight', kind: 'Dark', light: '#5B6E80', dark: '#2A3745', select: '#E9B35B', last: '#E9B35B',
        check: '#F07171', accent: '#33D6C2', coord_l: '#DCE5EE', coord_d: '#A9B9C8', dot: '#33D6C2', ring: '#33D6C2', shapeCues: false,
      },
      linen: {
        name: 'Linen', kind: 'Light', light: '#F1EBDD', dark: '#A9B69A', select: '#E9B35B', last: '#E3CE7A',
        check: '#D9534F', accent: '#0E7C72', coord_l: '#3E4A42', coord_d: '#22302A', dot: '#0E7C72', ring: '#0E7C72', shapeCues: false,
      },
    },
    defaults: { dark: 'midnight', light: 'linen' },
  };
}

function closeOpenDialogs() {
  const root = document.getElementById('dialog-root');
  if (!root) return;
  for (const overlay of [...root.querySelectorAll('.dialog-overlay')]) overlay.remove();
}

async function mountRoute() {
  const token = ++routeToken;
  const route = readRoute();
  const path = route.path;
  const params = route.params;

  closeOpenDialogs();
  if (typeof currentCleanup === 'function') {
    try {
      currentCleanup();
    } catch {
      /* ignore screen cleanup errors */
    }
  }
  currentCleanup = null;
  if (currentShell) {
    try {
      currentShell.destroy();
    } catch {
      /* ignore */
    }
    currentShell = null;
  }

  const analyzeMatch = /^\/analyze\/([^/]+)$/.exec(path);
  const routeKey = analyzeMatch ? '/analyze' : path;
  const routeMeta = ROUTE_META[routeKey];
  const meta = routeMeta || { title: 'Tempo', subtitle: 'Local chess study' };
  const shell = buildShell({
    activePath: routeMeta ? routeKey : '/',
    title: meta.title,
    subtitle: meta.subtitle,
    engineInfo: health,
    keyboardMap,
    showMock: api?.isMock?.() || false,
  });
  currentShell = shell;
  const app = document.getElementById('app');
  clear(app).append(shell.el);
  document.title = `${meta.title} — Tempo`;
  document.documentElement.dataset.ready = 'true';

  const ctx = {
    api,
    params,
    health,
    boardThemesData,
    keyboardMap,
    setEngineInfo(info) {
      health = info;
      shell.setEngine(info);
    },
    setSubtitle(text) {
      shell.setSubtitle(text);
    },
    showShortcuts() {
      shell.showShortcuts();
    },
  };

  try {
    let cleanup = null;
    if (path === '/play') cleanup = await mountPlay(shell.main, ctx);
    else if (path === '/analyze' || analyzeMatch) {
      cleanup = await mountAnalyze(shell.main, ctx, {
        gameId: analyzeMatch ? decodeURIComponent(analyzeMatch[1]) : null,
        params,
      });
    } else if (path === '/puzzles') cleanup = await mountPuzzles(shell.main, ctx);
    else if (path === '/openings') cleanup = await mountOpenings(shell.main, ctx);
    else if (path === '/library') cleanup = await mountLibrary(shell.main, ctx);
    else if (path === '/tools') cleanup = await mountTools(shell.main, ctx);
    else if (path === '/settings') cleanup = await mountSettings(shell.main, ctx);
    else if (path === '/about') cleanup = await mountAbout(shell.main, ctx);
    else cleanup = await mountDashboard(shell.main, ctx);
    if (token !== routeToken) {
      if (typeof cleanup === 'function') cleanup();
      return;
    }
    currentCleanup = cleanup;
  } catch (error) {
    if (token !== routeToken) return;
    clear(shell.main).append(
      h('div', { class: 'screen screen--error' },
        h('section', { class: 'card empty-state-card', role: 'alert' },
          h('span', { class: 'placeholder-icon placeholder-icon--lg' }, icon('info', { size: 28 })),
          h('h2', null, 'This screen could not load'),
          h('p', null, `Something went wrong while rendering the page. ${error?.message || 'Reload to try again.'}`),
          h('div', { class: 'empty-actions' },
            h('button', { type: 'button', class: 'btn btn--primary btn--lg', onclick: () => window.location.reload() }, icon('refresh', { size: 18 }), 'Reload'),
            h('a', { class: 'btn btn--secondary btn--lg', href: '#/' }, icon('home', { size: 18 }), 'Dashboard'),
          ),
        ),
      ),
    );
    if (params.get('debug') === '1') console.error(error);
  }
}

async function bootstrap() {
  const params = readParams();
  const requestedTheme = params.get('theme');
  const initialTheme = requestedTheme === 'light' || requestedTheme === 'dark' ? requestedTheme : readStoredTheme();
  applyTheme(initialTheme, { persist: false });

  const colorQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (colorQuery?.addEventListener) {
    colorQuery.addEventListener('change', () => {
      if (readStoredTheme() === 'system' && !params.get('theme')) applyTheme('system');
    });
  }

  try {
    [boardThemesData, keyboardMap] = await Promise.all([
      loadJson('/data/board-themes.json'),
      loadJson('/data/keyboard-map.json'),
    ]);
  } catch {
    boardThemesData = boardThemesData || fallbackBoardThemes();
    keyboardMap = keyboardMap || {};
  }

  api = createApi({ params });
  try {
    health = await api.detect();
  } catch {
    health = {
      status: 'degraded',
      version: '0.1.0',
      db: 'missing',
      mode: 'mock',
      engine: { ok: false, state: 'error', name: 'Stockfish 19', detail: 'Health check failed' },
    };
  }

  window.__tempo = window.__tempo || {};
  window.__tempo.app = {
    get route() {
      return readRoute().path;
    },
    get health() {
      return health;
    },
    get mock() {
      return api?.isMock?.() || false;
    },
  };
  window.__tempo.api = api;

  window.addEventListener('hashchange', () => {
    mountRoute();
  });

  await mountRoute();
}

bootstrap();
