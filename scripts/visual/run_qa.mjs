#!/usr/bin/env node
/**
 * Tempo one-command visual + accessibility QA harness.
 *
 *   node scripts/visual/run_qa.mjs [--out DIR] [--update-baseline] [--strict-baseline] [--port N]
 *
 * - Starts the local Python server on a free localhost port.
 * - Uses playwright-core (pinned 1.49.1) with the cached chromium_headless_shell-1148.
 * - Captures the Play screen states at 1600x1000 and 390x844 in dark/light.
 * - Runs axe-core locally (vendored) and fails on serious/critical violations.
 * - Checks keyboard-only moves, promotion, hint/takeback shortcuts, 2D without
 *   WebGL, 3D fallback, no remote requests, no console errors and no horizontal scroll.
 * - Writes screenshots + report.json + baseline.json under --out (default scripts/visual/out).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const VENDOR_AXE = path.join(HERE, 'vendor', 'axe.min.js');
const ACCEPTANCE = path.join(HERE, 'acceptance.json');
const REPO_BASELINE = path.join(HERE, 'baseline.json');

function parseArgs(argv) {
  const args = { out: process.env.QA_OUT || path.join(HERE, 'out'), updateBaseline: false, strictBaseline: false, port: null, keepServer: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') args.out = argv[++i];
    else if (a === '--update-baseline') args.updateBaseline = true;
    else if (a === '--strict-baseline') args.strictBaseline = true;
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--keep-server') args.keepServer = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/visual/run_qa.mjs [--out DIR] [--update-baseline] [--strict-baseline] [--port N]');
      process.exit(0);
    }
  }
  args.out = path.resolve(ROOT, args.out);
  return args;
}

const args = parseArgs(process.argv.slice(2));
const OUT = args.out;
const SHOTS = path.join(OUT, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
for (const stale of fs.readdirSync(SHOTS)) {
  if (stale.endsWith('-error.png')) fs.rmSync(path.join(SHOTS, stale));
}

function log(...parts) {
  console.log('[qa]', ...parts);
}

function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_EXECUTABLE,
    path.join(os.homedir(), '.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell'),
    path.join(os.homedir(), '.cache/ms-playwright/chromium-1148/chrome-linux/chrome'),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error(`No cached Chromium found. Looked for chromium_headless_shell-1148 in ${path.join(os.homedir(), '.cache/ms-playwright')}.`);
}

function loadPlaywright() {
  const pkgDir = path.join(HERE, 'node_modules', 'playwright-core');
  if (!fs.existsSync(pkgDir)) {
    log('installing playwright-core 1.49.1 (scripts/visual/package.json)…');
    const res = spawnSync('npm', ['install', '--prefix', HERE, '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--silent'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, npm_config_update_notifier: 'false' },
    });
    if (res.status !== 0) throw new Error('npm install for playwright-core failed');
  }
  const require = createRequire(path.join(HERE, 'package.json'));
  return require('playwright-core');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(2000, () => {
      req.destroy(new Error('timeout'));
    });
  });
}

async function startServer(port) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tempo-qa-data-'));
  const logFile = path.join(OUT, 'server.log');
  const out = fs.openSync(logFile, 'w');
  const child = spawn('python3', ['-m', 'server.app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: ROOT,
    env: { ...process.env, CHESS_DATA_DIR: dataDir },
    stdio: ['ignore', out, out],
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  let health = null;
  while (Date.now() < deadline) {
    try {
      const res = await httpGet(`${base}/healthz`);
      if (res.status === 200) {
        health = JSON.parse(res.body);
        break;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!health) {
    child.kill('SIGTERM');
    throw new Error(`Server did not become healthy on ${base}; see ${logFile}`);
  }
  return {
    child,
    base,
    health,
    dataDir,
    logFile,
    stop() {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

const VIEWPORTS = {
  desktop: { width: 1600, height: 1000 },
  mobile: { width: 390, height: 844 },
  compact: { width: 320, height: 568 },
};

const STATES = [
  // Play (Wave 1B)
  { id: 'play-start-dark', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true },
  { id: 'play-start', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true },
  { id: 'play-start-light', viewport: 'desktop', theme: 'light', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true },
  { id: 'play-mobile-dark', viewport: 'mobile', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true },
  { id: 'play-mobile', viewport: 'mobile', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true },
  { id: 'play-mobile-light', viewport: 'mobile', theme: 'light', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true },
  { id: 'play-engine-starting', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&engine=starting&latency=0', axe: true, action: 'engineStarting' },
  { id: 'play-engine-error', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&engine=error&latency=0', axe: true, action: 'engineError' },
  { id: 'play-promotion', viewport: 'mobile', theme: 'dark', route: '#/play', query: 'mock=1&scenario=promotion&latency=0', axe: true, mobile: true, action: 'promotion' },
  { id: 'play-3d', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&view=3d&latency=0', axe: true, action: 'threeD' },
  { id: 'play-3d-light', viewport: 'desktop', theme: 'light', route: '#/play', query: 'mock=1&demo=1&view=3d&latency=0', axe: true, action: 'threeD' },
  { id: 'play-3d-mobile', viewport: 'mobile', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&view=3d&latency=0', axe: true, mobile: true, action: 'threeD' },
  { id: 'play-3d-fallback', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&view=3d&latency=0', axe: true, action: 'threeDFallback' },
  { id: 'a11y-focused', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0&focus=e4', axe: true },
  { id: 'a11y-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, reducedMotion: true },
  { id: 'play-board-tidal', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0&board=tidal', axe: true, action: 'tidal' },
  { id: 'play-board-contour', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0&board=contour', axe: true, action: 'contour' },

  // Dashboard
  { id: 'dashboard-dark', viewport: 'desktop', theme: 'dark', route: '#/', query: 'mock=1&latency=0', axe: true, screen: 'dashboard' },
  { id: 'dashboard-light', viewport: 'desktop', theme: 'light', route: '#/', query: 'mock=1&latency=0', axe: true, screen: 'dashboard' },
  { id: 'dashboard-mobile', viewport: 'mobile', theme: 'dark', route: '#/', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'dashboard' },
  { id: 'dashboard-mobile-light', viewport: 'mobile', theme: 'light', route: '#/', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'dashboard' },
  { id: 'dashboard-empty', viewport: 'desktop', theme: 'light', route: '#/', query: 'mock=1&latency=0&empty=1', axe: true, screen: 'dashboard' },

  // Analysis
  { id: 'analysis-ready', viewport: 'desktop', theme: 'dark', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, screen: 'analyze' },
  { id: 'analysis-ready-light', viewport: 'desktop', theme: 'light', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, screen: 'analyze' },
  { id: 'analysis-mobile', viewport: 'mobile', theme: 'dark', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'analyze' },
  { id: 'analysis-mobile-light', viewport: 'mobile', theme: 'light', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'analyze' },
  { id: 'analysis-running', viewport: 'desktop', theme: 'dark', route: '#/analyze/demo-italian?scenario=running', query: 'mock=1&latency=0', axe: true, action: 'analysisRunning' },
  { id: 'analysis-running-light', viewport: 'desktop', theme: 'light', route: '#/analyze/demo-italian?scenario=running', query: 'mock=1&latency=0', axe: true, action: 'analysisRunning' },

  // Puzzles
  { id: 'puzzle-start-dark', viewport: 'desktop', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, screen: 'puzzles' },
  { id: 'puzzle-start-light', viewport: 'desktop', theme: 'light', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, screen: 'puzzles' },
  { id: 'puzzle-mobile', viewport: 'mobile', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'puzzles' },
  { id: 'puzzle-mobile-light', viewport: 'mobile', theme: 'light', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'puzzles' },
  { id: 'puzzle-solved', viewport: 'desktop', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, action: 'puzzleSolved' },
  { id: 'puzzle-solved-light', viewport: 'desktop', theme: 'light', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, action: 'puzzleSolved' },
  { id: 'puzzle-wrong', viewport: 'desktop', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, action: 'puzzleWrong' },
  { id: 'puzzle-wrong-light', viewport: 'desktop', theme: 'light', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, action: 'puzzleWrong' },
  { id: 'puzzle-endgames-dark', viewport: 'desktop', theme: 'dark', route: '#/puzzles?mode=endgames', query: 'mock=1&latency=0', axe: true, action: 'puzzleEndgames' },
  { id: 'puzzle-endgames-light', viewport: 'desktop', theme: 'light', route: '#/puzzles?mode=endgames', query: 'mock=1&latency=0', axe: true, action: 'puzzleEndgames' },
  { id: 'puzzle-endgames-mobile', viewport: 'mobile', theme: 'dark', route: '#/puzzles?mode=endgames', query: 'mock=1&latency=0', axe: true, mobile: true, action: 'puzzleEndgames' },
  { id: 'puzzle-custom-dark', viewport: 'desktop', theme: 'dark', route: '#/puzzles?mode=custom', query: 'mock=1&latency=0', axe: true, screen: 'puzzles' },
  { id: 'puzzle-custom-light', viewport: 'desktop', theme: 'light', route: '#/puzzles?mode=custom', query: 'mock=1&latency=0', axe: true, screen: 'puzzles' },
  { id: 'puzzle-custom-fen-error', viewport: 'desktop', theme: 'light', route: '#/puzzles?mode=custom', query: 'mock=1&latency=0', axe: true, action: 'puzzleFenError' },
  { id: 'a11y-text-zoom', viewport: 'mobile', theme: 'light', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, mobile: true, action: 'textZoom' },
  { id: 'a11y-colorblind-tidal', viewport: 'desktop', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0&board=tidal', axe: true, action: 'puzzleTidal' },
  { id: 'a11y-contrast-board', viewport: 'desktop', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0&board=contour', axe: true, action: 'puzzleContour' },

  // Openings
  { id: 'openings-drill', viewport: 'desktop', theme: 'dark', route: '#/openings', query: 'mock=1&latency=0', axe: true, screen: 'openings' },
  { id: 'openings-drill-light', viewport: 'desktop', theme: 'light', route: '#/openings', query: 'mock=1&latency=0', axe: true, screen: 'openings' },
  { id: 'openings-mobile', viewport: 'mobile', theme: 'dark', route: '#/openings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'openings' },
  { id: 'openings-mobile-light', viewport: 'mobile', theme: 'light', route: '#/openings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'openings' },
  { id: 'openings-offline', viewport: 'desktop', theme: 'dark', route: '#/openings?tab=lichess', query: 'mock=1&latency=0&offline=1', axe: true, action: 'openingsOffline' },
  { id: 'openings-offline-light', viewport: 'desktop', theme: 'light', route: '#/openings?tab=lichess', query: 'mock=1&latency=0&offline=1', axe: true, action: 'openingsOffline' },

  // Library
  { id: 'library', viewport: 'desktop', theme: 'dark', route: '#/library', query: 'mock=1&latency=0', axe: true, screen: 'library' },
  { id: 'library-light', viewport: 'desktop', theme: 'light', route: '#/library', query: 'mock=1&latency=0', axe: true, screen: 'library' },
  { id: 'library-mobile', viewport: 'mobile', theme: 'dark', route: '#/library', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'library' },
  { id: 'library-mobile-light', viewport: 'mobile', theme: 'light', route: '#/library', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'library' },
  { id: 'library-empty', viewport: 'desktop', theme: 'light', route: '#/library', query: 'mock=1&latency=0&empty=1', axe: true, screen: 'library' },
  { id: 'library-empty-dark', viewport: 'desktop', theme: 'dark', route: '#/library', query: 'mock=1&latency=0&empty=1', axe: true, screen: 'library' },
  { id: 'library-empty-mobile', viewport: 'mobile', theme: 'light', route: '#/library', query: 'mock=1&latency=0&empty=1', axe: true, mobile: true, screen: 'library' },
  { id: 'import-running', viewport: 'mobile', theme: 'dark', route: '#/library', query: 'mock=1&latency=0&import=running', axe: true, mobile: true, action: 'importRunning' },

  // Settings, Toolbox, About
  { id: 'settings', viewport: 'desktop', theme: 'dark', route: '#/settings', query: 'mock=1&latency=0', axe: true, screen: 'settings' },
  { id: 'settings-light', viewport: 'desktop', theme: 'light', route: '#/settings', query: 'mock=1&latency=0', axe: true, screen: 'settings' },
  { id: 'settings-mobile', viewport: 'mobile', theme: 'dark', route: '#/settings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'settings' },
  { id: 'settings-mobile-light', viewport: 'mobile', theme: 'light', route: '#/settings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'settings' },
  { id: 'settings-high-contrast', viewport: 'desktop', theme: 'forced-colors', route: '#/settings', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors' },
  { id: 'tools-dark', viewport: 'desktop', theme: 'dark', route: '#/tools', query: 'mock=1&latency=0', axe: true, screen: 'tools' },
  { id: 'tools-light', viewport: 'desktop', theme: 'light', route: '#/tools', query: 'mock=1&latency=0', axe: true, screen: 'tools' },
  { id: 'tools-mobile', viewport: 'mobile', theme: 'dark', route: '#/tools', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'tools' },
  { id: 'about-dark', viewport: 'desktop', theme: 'dark', route: '#/about', query: 'mock=1&latency=0', axe: true, screen: 'about' },
  { id: 'about-light', viewport: 'desktop', theme: 'light', route: '#/about', query: 'mock=1&latency=0', axe: true, screen: 'about' },
  { id: 'about-mobile', viewport: 'mobile', theme: 'dark', route: '#/about', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'about' },

  // Compact phone (320x568): every screen in dark and light.
  { id: 'dashboard-compact-dark', viewport: 'compact', theme: 'dark', route: '#/', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'dashboard' },
  { id: 'dashboard-compact-light', viewport: 'compact', theme: 'light', route: '#/', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'dashboard' },
  { id: 'play-compact-dark', viewport: 'compact', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true },
  { id: 'play-compact-light', viewport: 'compact', theme: 'light', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true },
  { id: 'analysis-compact-dark', viewport: 'compact', theme: 'dark', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'analyze' },
  { id: 'analysis-compact-light', viewport: 'compact', theme: 'light', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'analyze' },
  { id: 'puzzle-compact-dark', viewport: 'compact', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'puzzles' },
  { id: 'puzzle-compact-light', viewport: 'compact', theme: 'light', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'puzzles' },
  { id: 'openings-compact-dark', viewport: 'compact', theme: 'dark', route: '#/openings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'openings' },
  { id: 'openings-compact-light', viewport: 'compact', theme: 'light', route: '#/openings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'openings' },
  { id: 'library-compact-dark', viewport: 'compact', theme: 'dark', route: '#/library', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'library' },
  { id: 'library-compact-light', viewport: 'compact', theme: 'light', route: '#/library', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'library' },
  { id: 'tools-compact-dark', viewport: 'compact', theme: 'dark', route: '#/tools', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'tools' },
  { id: 'tools-compact-light', viewport: 'compact', theme: 'light', route: '#/tools', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'tools' },
  { id: 'settings-compact-dark', viewport: 'compact', theme: 'dark', route: '#/settings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'settings' },
  { id: 'settings-compact-light', viewport: 'compact', theme: 'light', route: '#/settings', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'settings' },
  { id: 'about-compact-dark', viewport: 'compact', theme: 'dark', route: '#/about', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'about' },
  { id: 'about-compact-light', viewport: 'compact', theme: 'light', route: '#/about', query: 'mock=1&latency=0', axe: true, mobile: true, screen: 'about' },

  // Forced-colors: every screen (desktop) plus key mobile/compact screens.
  { id: 'dashboard-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors', screen: 'dashboard' },
  { id: 'play-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors' },
  { id: 'analysis-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors', screen: 'analyze' },
  { id: 'puzzle-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors', screen: 'puzzles' },
  { id: 'openings-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/openings', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors', screen: 'openings' },
  { id: 'library-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/library', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors', screen: 'library' },
  { id: 'tools-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/tools', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors', screen: 'tools' },
  { id: 'about-forced-colors', viewport: 'desktop', theme: 'forced-colors', route: '#/about', query: 'mock=1&latency=0', axe: true, forcedColors: true, action: 'forcedColors', screen: 'about' },
  { id: 'play-mobile-forced-colors', viewport: 'mobile', theme: 'forced-colors', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true, forcedColors: true, action: 'forcedColors' },
  { id: 'settings-mobile-forced-colors', viewport: 'mobile', theme: 'forced-colors', route: '#/settings', query: 'mock=1&latency=0', axe: true, mobile: true, forcedColors: true, action: 'forcedColors', screen: 'settings' },
  { id: 'about-mobile-forced-colors', viewport: 'mobile', theme: 'forced-colors', route: '#/about', query: 'mock=1&latency=0', axe: true, mobile: true, forcedColors: true, action: 'forcedColors', screen: 'about' },
  { id: 'settings-compact-forced-colors', viewport: 'compact', theme: 'forced-colors', route: '#/settings', query: 'mock=1&latency=0', axe: true, mobile: true, forcedColors: true, action: 'forcedColors', screen: 'settings' },

  // Reduced motion: every screen (desktop) plus mobile play/puzzles.
  { id: 'dashboard-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'dashboard' },
  { id: 'analysis-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/analyze/demo-italian', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'analyze' },
  { id: 'puzzle-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'puzzles' },
  { id: 'openings-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/openings', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'openings' },
  { id: 'library-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/library', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'library' },
  { id: 'tools-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/tools', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'tools' },
  { id: 'settings-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/settings', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'settings' },
  { id: 'about-reduced-motion', viewport: 'desktop', theme: 'dark', route: '#/about', query: 'mock=1&latency=0', axe: true, reducedMotion: true, screen: 'about' },
  { id: 'play-mobile-reduced-motion', viewport: 'mobile', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true, reducedMotion: true },
  { id: 'puzzle-mobile-reduced-motion', viewport: 'mobile', theme: 'dark', route: '#/puzzles', query: 'mock=1&latency=0', axe: true, mobile: true, reducedMotion: true, screen: 'puzzles' },

  // 3D full 32-piece performance contract (desktop 60 fps, phone/compact >= 30 fps).
  { id: 'play-3d-full', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&view=3d&latency=0', axe: true, action: 'threeD', full32: true },
  { id: 'play-3d-full-mobile', viewport: 'mobile', theme: 'dark', route: '#/play', query: 'mock=1&view=3d&latency=0', axe: true, mobile: true, action: 'threeD', full32: true },
  { id: 'play-3d-full-compact', viewport: 'compact', theme: 'dark', route: '#/play', query: 'mock=1&view=3d&latency=0', axe: true, mobile: true, action: 'threeD', full32: true },
];

function urlFor(base, state) {
  const route = state.route.startsWith('#') ? state.route : `#${state.route}`;
  const themeParam = state.theme === 'light' || state.theme === 'dark' ? `&theme=${state.theme}` : '';
  return `${base}/?${state.query}${themeParam}${route}`;
}

async function waitForPlay(page) {
  await page.waitForFunction(() => Boolean(window.__tempo?.play?.getState), null, { timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(200);
}

function screenKindFor(route) {
  if (route.includes('/play')) return 'play';
  if (route.includes('/analyze')) return 'analyze';
  if (route.includes('/puzzles')) return 'puzzles';
  if (route.includes('/openings')) return 'openings';
  if (route.includes('/library')) return 'library';
  if (route.includes('/tools')) return 'tools';
  if (route.includes('/settings')) return 'settings';
  if (route.includes('/about')) return 'about';
  return 'dashboard';
}

async function waitForRoute(page, state) {
  const kind = screenKindFor(state.route || '');
  if (kind === 'play') {
    await waitForPlay(page);
    return;
  }
  await page.waitForFunction((k) => {
    const t = window.__tempo || {};
    const ready = (obj) => Boolean(obj && typeof obj.getState === 'function');
    if (k === 'dashboard') {
      return Boolean(t.dashboard && typeof t.dashboard.getState === 'function') || Boolean(document.querySelector('.screen--dashboard'));
    }
    if (k === 'puzzles') {
      if (!ready(t.puzzles)) return false;
      return t.puzzles.getState().status !== 'loading' && Boolean(document.querySelector('.screen--puzzles'));
    }
    if (k === 'openings') {
      if (!ready(t.openings)) return false;
      const s = t.openings.getState();
      if (s.status === 'loading') return false;
      const body = document.querySelector('.w2-explorer-body');
      return Boolean(body && (body.querySelector('.w2-wdl') || body.querySelector('.w2-note') || body.textContent.trim().length > 20));
    }
    if (k === 'library') {
      if (!ready(t.library)) return false;
      return Boolean(document.querySelector('.w2-games-card'));
    }
    if (k === 'analyze') {
      if (!ready(t.analyze)) return false;
      const s = t.analyze.getState();
      if (s.status === 'loading') return false;
      if (s.status === 'running') return Boolean(document.querySelector('.w2-analysis-progress'));
      if (s.status === 'ready') {
        return Boolean(document.querySelector('.w2-engine-line, .w2-tb-moves, .w2-report-card .w2-count-grid'));
      }
      return true;
    }
    if (k === 'tools') return Boolean(t.tools && document.querySelector('.w2-tools-grid'));
    if (k === 'settings') return Boolean(document.querySelector('.screen--settings .w2-settings-sections'));
    if (k === 'about') return Boolean(document.querySelector('.screen--about .w2-about-card'));
    return Boolean(document.querySelector('.screen--w2'));
  }, kind, { timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

async function runAxe(page) {
  await page.addScriptTag({ path: VENDOR_AXE });
  const result = await page.evaluate(async () => {
    // eslint-disable-next-line no-undef
    const axeResult = await axe.run(document, {
      resultTypes: ['violations'],
      rules: { 'color-contrast': { enabled: true } },
    });
    return axeResult.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      description: v.description,
      help: v.help,
      nodes: v.nodes.slice(0, 6).map((n) => ({ target: n.target, html: n.html.slice(0, 200), failureSummary: (n.failureSummary || '').slice(0, 300) })),
      count: v.nodes.length,
    }));
  });
  const buckets = { critical: [], serious: [], moderate: [], minor: [] };
  for (const v of result) {
    const impact = v.impact || 'minor';
    (buckets[impact] || buckets.minor).push(v);
  }
  return {
    violations: result,
    counts: {
      critical: buckets.critical.reduce((n, v) => n + v.count, 0),
      serious: buckets.serious.reduce((n, v) => n + v.count, 0),
      moderate: buckets.moderate.reduce((n, v) => n + v.count, 0),
      minor: buckets.minor.reduce((n, v) => n + v.count, 0),
    },
    criticalOrSerious: [...buckets.critical, ...buckets.serious],
  };
}

async function evaluateLayout(page, state, checks) {
  const layout = await page.evaluate(() => {
    const doc = document.documentElement;
    const board = document.querySelector('.board2d');
    const boardRect = board?.getBoundingClientRect();
    const sidebar = document.querySelector('.app-sidebar');
    const sidebarRect = sidebar?.getBoundingClientRect();
    const topbar = document.querySelector('.app-topbar');
    const topbarRect = topbar?.getBoundingClientRect();
    const tabbar = document.querySelector('.mobile-tabbar');
    const tabbarRect = tabbar?.getBoundingClientRect();
    const toolbarButtons = [...document.querySelectorAll('.board-toolbar .btn')]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => ({ label: el.textContent.trim(), height: el.getBoundingClientRect().height, width: el.getBoundingClientRect().width }));
    const w2Buttons = [...document.querySelectorAll('.screen--w2 .btn, .screen--w2 .w2-grade-btn, .screen--w2 .w2-nav-btn, .screen--w2 .w2-settings-nav-btn, .screen--w2 .w2-palette-btn')]
      .filter((el) => el.getClientRects().length > 0 && !el.closest('[hidden]'))
      .map((el) => ({ label: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 30), height: Math.round(el.getBoundingClientRect().height * 10) / 10, width: Math.round(el.getBoundingClientRect().width * 10) / 10 }));
    const play = window.__tempo?.play?.getState?.() || null;
    const active = document.activeElement;
    const focusStyle = active ? getComputedStyle(active) : null;
    const screenEl = document.querySelector('.screen');
    const count = (sel) => document.querySelectorAll(sel).length;
    return {
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      scrollHeight: doc.scrollHeight,
      innerHeight: window.innerHeight,
      boardWidth: boardRect ? Math.round(boardRect.width * 10) / 10 : null,
      hasBoard: Boolean(board),
      sidebarWidth: sidebarRect ? Math.round(sidebarRect.width * 10) / 10 : null,
      topbarHeight: topbarRect ? Math.round(topbarRect.height * 10) / 10 : null,
      tabbarHeight: tabbarRect && tabbarRect.height > 0 ? Math.round(tabbarRect.height * 10) / 10 : null,
      toolbarButtons,
      w2Buttons,
      play,
      activeTag: active?.tagName || null,
      activeSquare: active?.getAttribute?.('data-square') || null,
      focus: focusStyle ? { width: focusStyle.outlineWidth, style: focusStyle.outlineStyle, offset: focusStyle.outlineOffset } : null,
      boardTheme: board?.dataset.theme || null,
      shapeCues: board?.dataset.shapeCues || null,
      themeAttr: doc.dataset.theme || null,
      screenClass: screenEl?.className || '',
      bannerVisible: !document.querySelector('.play-banner')?.hidden,
      viewNoteVisible: !document.querySelector('.view-note')?.hidden,
      viewNoteText: document.querySelector('.view-note')?.textContent || '',
      dialogOpen: Boolean(document.querySelector('.dialog-overlay')),
      dialogTitle: document.querySelector('.dialog__title, .dialog-title')?.textContent || null,
      toastTexts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
      engineChip: document.querySelector('.engine-chip-text')?.textContent || null,
      gridDisabled: document.querySelector('.board2d-grid')?.getAttribute('aria-disabled') || null,
      counts: {
        planRows: count('.w2-plan-row'),
        statCards: count('.w2-stat-card'),
        dailyCard: count('.w2-daily-card'),
        heatSummary: count('.w2-heatmap-summary'),
        graphSvg: count('.w2-graph-svg'),
        engineLines: count('.w2-engine-line'),
        classChips: count('.w2-move-btn .w2-class-chip'),
        countTiles: count('.w2-count-tile'),
        annCard: count('.w2-ann-card'),
        exportPgnBtns: [...document.querySelectorAll('button')].filter((b) => /export pgn/i.test(b.textContent || '')).length,
        boardCells: count('.board2d [role="gridcell"]'),
        gradeRowText: document.querySelector('.w2-grade-row')?.textContent || '',
        wdlText: document.querySelector('.w2-wdl-labels')?.textContent || '',
        dueText: document.querySelector('.w2-srs-due')?.textContent || '',
        gamesTable: count('.w2-games-table'),
        dropzones: count('.w2-dropzone'),
        historyHost: count('.w2-import-history'),
        emptyState: count('.w2-empty'),
        boardThemeCards: count('.board-theme-card'),
        settingsNav: count('.w2-settings-nav-btn'),
        tiles: count('.w2-tile'),
        switches: count('.screen--w2 [role="switch"]'),
        aboutCards: count('.w2-about-card'),
        toolsCards: count('.w2-tools-card'),
        promptStrip: count('.w2-prompt-strip'),
        sessionCard: count('.w2-session-card'),
        explorerRows: count('.w2-explorer-table tbody tr'),
        tbMoves: count('.w2-tb-moves'),
        wdlLines: count('.w2-wdl-line'),
        analysisProgress: count('.w2-analysis-progress'),
        importProgress: count('.w2-import-progress'),
        inlineError: count('.w2-inline-error:not([hidden])'),
        feedbackGood: count('.w2-feedback.is-good'),
        feedbackBad: count('.w2-feedback.is-bad'),
        solverBlocks: count('.w2-solver-grid .solver-block'),
        zoomFont: parseFloat(getComputedStyle(document.querySelector('.w2-prompt-title') || document.body).fontSize),
        livePolite: (document.getElementById('live-polite')?.textContent || '').trim(),
        forcedColors: window.matchMedia('(forced-colors: active)').matches,
        cardBorder: Math.max(0, ...[...document.querySelectorAll('.card, .w2-card, .board-stack, .app-topbar, .mobile-header, .mobile-tabbar')].slice(0, 12).map((el) => parseFloat(getComputedStyle(el).borderTopWidth || '0') || 0)),
        mainText: (document.querySelector('#main-content')?.innerText || '').slice(0, 500),
      },
    };
  });

  checks.noHorizontalScroll = layout.scrollWidth <= layout.innerWidth + 1;
  checks.layout = layout;
  if (state.viewport === 'desktop') {
    checks.sidebar232 = Math.abs((layout.sidebarWidth || 0) - 232) <= 1;
    checks.topbar80 = Math.abs((layout.topbarHeight || 0) - 80) <= 1;
    if (layout.hasBoard) {
      const sc = layout.screenClass;
      let expected = null;
      if (sc.includes('screen--play') || (state.route || '').includes('/play')) expected = 621;
      else if (sc.includes('screen--analyze')) expected = 576;
      else if (sc.includes('screen--puzzles')) expected = 560;
      else if (sc.includes('screen--openings')) expected = 560;
      checks.expectedBoardWidth = expected;
      checks.desktopBoard = expected == null ? true : Math.abs((layout.boardWidth || 0) - expected) <= 3;
    } else {
      checks.desktopBoard = true;
    }
  } else {
    checks.tabbar66 = Math.abs((layout.tabbarHeight || 0) - 66) <= 1;
    if (layout.hasBoard) {
      const expectedBoard = state.viewport === 'compact' ? 288 : 358;
      const boardTolerance = state.forcedColors || state.theme === 'forced-colors' ? 5 : 2;
      checks.mobileBoard = Math.abs((layout.boardWidth || 0) - expectedBoard) <= boardTolerance;
      if (state.viewport === 'compact') checks.compactBoard288 = checks.mobileBoard;
      else checks.mobileBoard358 = checks.mobileBoard;
    }
    if ((state.route || '').includes('/play')) {
      checks.touchTargets44 = layout.toolbarButtons.length >= 4 && layout.toolbarButtons.every((b) => b.height >= 44 && b.width >= 44);
    } else if (layout.screenClass.includes('screen--play')) {
      checks.touchTargets44 = layout.toolbarButtons.length >= 4 && layout.toolbarButtons.every((b) => b.height >= 44 && b.width >= 44);
    } else {
      const small = layout.w2Buttons.filter((b) => b.height < 43.5 || b.width < 43.5);
      checks.touchTargets44 = small.length === 0;
      if (small.length) checks.smallTouchTargets = small.slice(0, 5);
    }
  }
  if (state.theme === 'dark' || state.theme === 'light') {
    checks.themeApplied = layout.themeAttr === state.theme;
  }
  return { layout };
}

async function measure3DPerf(page) {
  return page.evaluate(async () => {
    const samples = [];
    const start = performance.now();
    let frames = 0;
    await new Promise((resolve) => {
      const loop = (ts) => {
        frames += 1;
        const st = window.__tempo?.play?.getState?.();
        if (st?.stats3d) {
          samples.push({ fps: st.stats3d.fps, drawCalls: st.stats3d.drawCalls, triangles: st.stats3d.triangles, pieces: st.stats3d.pieces });
        }
        if (ts - start >= 2200) resolve();
        else requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });
    const elapsed = performance.now() - start;
    const st = window.__tempo?.play?.getState?.();
    let renderer = null;
    let canvas = null;
    try {
      const el = document.querySelector('.board3d-canvas');
      canvas = el ? { width: el.width, height: el.height } : null;
      const gl = el?.getContext('webgl2');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      }
    } catch {
      /* ignore renderer probe errors */
    }
    const fpsValues = samples.map((x) => x.fps).filter((n) => Number.isFinite(n) && n > 0);
    return {
      measuredFps: Math.round((frames * 1000) / elapsed),
      reportedFps: st?.stats3d?.fps ?? null,
      minWindowFps: fpsValues.length ? Math.min(...fpsValues) : null,
      maxWindowFps: fpsValues.length ? Math.max(...fpsValues) : null,
      drawCalls: st?.stats3d?.drawCalls ?? null,
      triangles: st?.stats3d?.triangles ?? null,
      pieces: st?.stats3d?.pieces ?? null,
      renderer,
      devicePixelRatio: window.devicePixelRatio,
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      canvas,
    };
  });
}

async function captureState(browser, base, state) {
  const viewport = VIEWPORTS[state.viewport];
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    colorScheme: state.theme === 'light' ? 'light' : 'dark',
    forcedColors: state.forcedColors || state.theme === 'forced-colors' ? 'active' : 'none',
    reducedMotion: state.reducedMotion ? 'reduce' : 'no-preference',
    locale: 'en-GB',
    timezoneId: 'UTC',
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const requests = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/net::ERR_NETWORK_CHANGED/.test(msg.text())) consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err.message || err)));
  page.on('request', (req) => requests.push(req.url()));

  const url = urlFor(base, state);
  const result = { id: state.id, viewport: state.viewport, theme: state.theme, url: url.replace(base, ''), checks: {}, ok: true, errors: [] };
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, state);

    /* ---------------- existing Play actions ---------------- */
    if (state.action === 'threeD') {
      await page.waitForFunction(() => {
        const st = window.__tempo?.play?.getState?.();
        return st && (st.view === '3d' || !document.querySelector('.view-note')?.hidden);
      }, null, { timeout: 20000 });
      await page.waitForFunction(() => {
        const st = window.__tempo?.play?.getState?.();
        return st && st.stats3d && st.stats3d.drawCalls > 0 && st.stats3d.fps > 0;
      }, null, { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(state.full32 ? 2600 : 1500);
    } else if (state.action === 'threeDFallback') {
      await page.waitForFunction(() => window.__tempo?.play?.getState?.().view === '3d', null, { timeout: 20000 });
      await page.waitForTimeout(700);
      const beforeFen = await page.evaluate(() => window.__tempo.play.getState().fen);
      await page.evaluate(() => window.__tempo.play.lose3DContext());
      await page.waitForFunction(() => {
        const st = window.__tempo.play.getState();
        return st.view === '2d' && !document.querySelector('.view-note')?.hidden;
      }, null, { timeout: 8000 });
      await page.waitForTimeout(300);
      const afterFen = await page.evaluate(() => window.__tempo.play.getState().fen);
      result.checks.positionKept = beforeFen === afterFen;
    } else if (state.action === 'promotion') {
      await page.waitForSelector('.promo-dialog', { timeout: 5000 });
      await page.waitForTimeout(150);
      result.checks.dialogOpen = await page.evaluate(() => Boolean(document.querySelector('.dialog-overlay')));
      result.checks.dialogFocusInDialog = await page.evaluate(() => Boolean(document.activeElement?.closest('.promo-dialog')));
    } else if (state.action === 'engineStarting' || state.action === 'engineError' || state.action === 'tidal' || state.action === 'contour') {
      await page.waitForTimeout(150);
    }

    /* ---------------- Wave 2 actions ---------------- */
    if (state.action === 'puzzleSolved') {
      await page.waitForFunction(() => window.__tempo?.puzzles?.getState().status === 'solving', null, { timeout: 8000 });
      await page.evaluate(() => window.__tempo.puzzles.solve());
      await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'solved', null, { timeout: 8000 });
      await page.waitForTimeout(200);
    } else if (state.action === 'puzzleWrong') {
      await page.waitForFunction(() => window.__tempo?.puzzles?.getState().status === 'solving', null, { timeout: 8000 });
      await page.evaluate(() => window.__tempo.puzzles.playWrong());
      await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'wrong', null, { timeout: 8000 });
      await page.waitForTimeout(150);
    } else if (state.action === 'puzzleEndgames') {
      await page.waitForFunction(() => window.__tempo?.puzzles?.getState().status === 'solving' && window.__tempo.puzzles.getState().mode === 'endgames', null, { timeout: 8000 });
      await page.waitForFunction(() => window.__tempo.puzzles.getState().tablebaseAvailable === true, null, { timeout: 8000 });
      await page.waitForTimeout(150);
    } else if (state.action === 'puzzleFenError') {
      await page.evaluate(() => {
        window.__tempo.puzzles.setMode('custom');
        window.__tempo.puzzles.loadCustomFen('8/8/8/8/8/8/8 w - - 0 1');
      });
      await page.waitForSelector('.w2-inline-error:not([hidden])', { timeout: 4000 });
      await page.waitForTimeout(150);
    } else if (state.action === 'puzzleTidal' || state.action === 'puzzleContour') {
      await page.waitForFunction(() => window.__tempo?.puzzles?.getState().status === 'solving', null, { timeout: 8000 });
      await page.evaluate(() => {
        const st = window.__tempo.puzzles.getState();
        const square = st.puzzleId === 'endgame-kqk' ? 'e2' : (st.fen.split(' ')[1] === 'b' ? 'f5' : 'e2');
        window.__tempo.puzzles.select(square);
      });
      await page.waitForTimeout(150);
    } else if (state.action === 'openingsOffline') {
      await page.waitForFunction(() => window.__tempo?.openings?.getState().explorerAvailable === false, null, { timeout: 8000 });
      await page.waitForTimeout(150);
    } else if (state.action === 'analysisRunning') {
      await page.waitForFunction(() => window.__tempo?.analyze?.getState().status === 'running', null, { timeout: 8000 });
      await page.waitForTimeout(250);
    } else if (state.action === 'importRunning') {
      await page.evaluate(() => { window.__tempo.library.fetchLichess('StudyProfile'); });
      await page.waitForSelector('.w2-import-progress', { timeout: 6000 });
      await page.waitForFunction(() => /Fetching games|Contacting/i.test(document.querySelector('.w2-progress-stage')?.textContent || ''), null, { timeout: 6000 });
      await page.waitForTimeout(200);
    } else if (state.action === 'textZoom') {
      await page.evaluate(() => document.documentElement.style.setProperty('--text-scale', '2'));
      await page.waitForTimeout(200);
    } else if (state.action === 'forcedColors') {
      await page.waitForTimeout(150);
    }

    const { layout } = await evaluateLayout(page, state, result.checks);
    const counts = layout.counts;

    /* ---------------- existing Play action assertions ---------------- */
    if (state.action === 'engineStarting') {
      result.checks.bannerVisible = layout.bannerVisible;
      result.checks.engineChipAmber = /starting/i.test(layout.engineChip || '');
      result.checks.boardDisabled = layout.gridDisabled === 'true';
      result.checks.explanationPresent = (await page.locator('.play-banner-text').innerText()).toLowerCase().includes('engine is starting');
      result.checks.recoverable = await page.locator('.play-banner .btn').count() > 0;
    }
    if (state.action === 'engineError') {
      result.checks.bannerVisible = layout.bannerVisible;
      result.checks.toastVisible = layout.toastTexts.some((t) => /engine/i.test(t));
      result.checks.restartAction = (await page.locator('.play-banner .btn').innerText()).toLowerCase().includes('restart');
      result.checks.positionKept = layout.play?.fen === 'r1bqk2r/ppp1nppp/3p1b2/3P4/2B1R3/5N2/PP3PPP/R1BQ2K1 w kq - 0 12';
    }
    if (state.action === 'threeD') {
      const stats = layout.play?.stats3d;
      const perf = await measure3DPerf(page);
      const fps = perf.measuredFps;
      const drawCalls = perf.drawCalls ?? stats?.drawCalls ?? null;
      const pieces = perf.pieces ?? stats?.pieces ?? null;
      const targetFps = state.viewport === 'desktop' ? 60 : 30;
      result.checks.view3d = layout.play?.view === '3d';
      result.checks.hudVisible = await page.locator('.board3d-hud').isVisible().catch(() => false);
      result.checks.budgetCardVisible = await page.locator('.budget-card').isVisible().catch(() => false);
      result.checks.cameraPresets = await page.locator('.hud-btn').count();
      result.checks.drawCallsWithinBudget = Boolean(drawCalls && drawCalls > 0 && drawCalls <= 48);
      result.checks.drawCallsWithinContract = Boolean(drawCalls && drawCalls > 0 && drawCalls <= 40);
      result.checks.pieces = pieces;
      if (state.full32) result.checks.pieces32 = pieces === 32;
      result.checks.fps = fps;
      result.checks.reportedFps = perf.reportedFps ?? stats?.fps ?? null;
      result.checks.fpsPositive = fps > 0;
      result.checks.fpsTarget = targetFps;
      result.checks.fpsTargetMet = fps >= targetFps;
      result.threeD = {
        view: layout.play?.view ?? null,
        fps,
        reportedFps: perf.reportedFps ?? null,
        minWindowFps: perf.minWindowFps,
        maxWindowFps: perf.maxWindowFps,
        drawCalls,
        triangles: perf.triangles ?? stats?.triangles ?? null,
        pieces,
        full32: Boolean(state.full32),
        targetFps,
        targetMet: fps >= targetFps,
        atLeast30: fps >= 30,
        drawCallsWithinContract: result.checks.drawCallsWithinContract,
        renderer: perf.renderer,
        softwareRendering: Boolean(perf.renderer && /swiftshader|llvmpipe|software/i.test(perf.renderer)),
        devicePixelRatio: perf.devicePixelRatio,
        hardwareConcurrency: perf.hardwareConcurrency,
        canvas: perf.canvas,
      };
      if (state.mobile) {
        const canvas = await page.locator('.board3d-canvas').boundingBox();
        if (canvas) {
          const cx = canvas.x + canvas.width / 2;
          const cy = canvas.y + canvas.height / 2;
          await page.mouse.move(cx, cy);
          await page.mouse.down();
          await page.mouse.move(cx + 40, cy + 10, { steps: 4 });
          await page.mouse.up();
          await page.waitForTimeout(120);
          result.checks.touchOrbitChangedCamera = await page.evaluate(() => window.__tempo.play.getState().stats3d?.preset === 'free' || document.querySelector('.hud-btn[data-camera="free"]')?.getAttribute('aria-pressed') === 'true');
        }
      }
    }
    if (state.action === 'threeDFallback') {
      result.checks.view2d = layout.play?.view === '2d';
      result.checks.viewNoteVisible = layout.viewNoteVisible;
      result.checks.retryButton = await page.locator('.view-note .btn').count() > 0;
      result.checks.toastVisible = layout.toastTexts.some((t) => /3d view stopped/i.test(t));
      result.checks.positionKept = result.checks.positionKept && layout.play?.fen === 'r1bqk2r/ppp1nppp/3p1b2/3P4/2B1R3/5N2/PP3PPP/R1BQ2K1 w kq - 0 12';
      result.checks.contextLossHandled = result.checks.view2d === true && result.checks.positionKept === true;
    }
    if (state.action === 'tidal') {
      result.checks.boardTheme = layout.boardTheme === 'tidal';
      result.checks.shapeCuesOn = layout.shapeCues === 'true';
      result.checks.selectionBrackets = await page.evaluate(() => {
        const el = document.querySelector('.sq.is-selected .sq-sel');
        return Boolean(el && getComputedStyle(el).backgroundImage.includes('linear-gradient'));
      });
    }
    if (state.action === 'contour') {
      result.checks.boardTheme = layout.boardTheme === 'contour';
      result.checks.shapeCuesOn = layout.shapeCues === 'true';
      result.checks.selectionBrackets = await page.evaluate(() => {
        const el = document.querySelector('.sq.is-selected .sq-sel');
        return Boolean(el && getComputedStyle(el).backgroundImage.includes('linear-gradient'));
      });
    }
    if (state.reducedMotion) {
      const rm = await page.evaluate(() => {
        const el = document.querySelector('.eval-fill');
        const dur = el ? getComputedStyle(el).transitionDuration : '';
        const board = document.querySelector('.board2d-grid');
        const transform = board ? getComputedStyle(board).transform : '';
        const root = getComputedStyle(document.documentElement);
        return {
          transitionDuration: dur,
          boardTransform: transform,
          mediaMatches: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
          moveDuration: root.getPropertyValue('--dur-move').trim(),
          flipDuration: root.getPropertyValue('--dur-flip').trim(),
          hasBoard: Boolean(board),
          hasEval: Boolean(el),
        };
      });
      result.checks.reducedMotionInfo = rm;
      result.checks.reducedMotionMedia = rm.mediaMatches === true;
      result.checks.reducedMotionTokens = rm.moveDuration === '120ms' && rm.flipDuration === '120ms';
      if (rm.hasEval) result.checks.reducedMotionEvalCrossFade = rm.transitionDuration === '0.12s' || rm.transitionDuration.includes('0.12s');
      if (rm.hasBoard) result.checks.reducedMotionNoBoardTransform = rm.boardTransform === 'none';
    }
    if (state.id === 'a11y-focused') {
      result.checks.focusOutline = layout.focus;
      result.checks.focusVisible = Boolean(layout.focus && layout.focus.style !== 'none' && parseFloat(layout.focus.width) >= 3);
      result.checks.squareAnnounced = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || '');
    }

    /* ---------------- Wave 2 action assertions ---------------- */
    if (state.action === 'puzzleSolved') {
      const st = await page.evaluate(() => window.__tempo.puzzles.getState());
      result.checks.solvedStatus = st.status === 'solved';
      result.checks.solvedBanner = counts.feedbackGood > 0;
      result.checks.ratingDelta = st.delta > 0;
      result.checks.nextEnabled = await page.locator('.w2-puzzle-actions .btn--primary').isEnabled().catch(() => false);
      result.checks.fenCard = counts.promptStrip > 0;
      result.checks.solvedAnnounced = await page.evaluate(() => /Solved/i.test((document.getElementById('live-assertive')?.textContent || '') + ' ' + (document.getElementById('live-polite')?.textContent || '')));
    }
    if (state.action === 'puzzleWrong') {
      const st = await page.evaluate(() => window.__tempo.puzzles.getState());
      result.checks.wrongStatus = st.status === 'wrong';
      result.checks.boardReset = st.fen === st.startFen && st.movesPlayed.length === 0;
      result.checks.errorBanner = counts.feedbackBad > 0;
      result.checks.errorIcon = await page.locator('.w2-feedback.is-bad .w2-feedback-icon').count() > 0;
      result.checks.errorText = (await page.locator('.w2-feedback.is-bad').innerText().catch(() => '')).toLowerCase().includes('not quite');
      result.checks.retryEnabled = await page.locator('.w2-puzzle-actions .btn', { hasText: 'Retry' }).isEnabled().catch(() => false);
    }
    if (state.action === 'puzzleEndgames') {
      const st = await page.evaluate(() => window.__tempo.puzzles.getState());
      result.checks.endgameMode = st.mode === 'endgames';
      result.checks.endgamePuzzle = st.puzzleId === 'endgame-kqk';
      result.checks.tablebaseCard = (await page.locator('.w2-tablebase-card').innerText().catch(() => '')).includes('Qg2#');
    }
    if (state.action === 'puzzleFenError') {
      result.checks.fieldInvalid = await page.evaluate(() => document.getElementById('puzzle-custom-fen')?.getAttribute('aria-invalid') === 'true');
      result.checks.inlineErrorIcon = await page.locator('.w2-inline-error:not([hidden]) .icon').count() > 0;
      result.checks.inlineErrorText = counts.inlineError > 0 && (await page.locator('.w2-inline-error:not([hidden])').innerText()).length > 5;
      result.checks.fieldErrorVisible = await page.locator('#puzzle-custom-fen-note.field-error').count() > 0;
      result.checks.focusOnField = await page.evaluate(() => document.activeElement?.id === 'puzzle-custom-fen');
    }
    if (state.action === 'puzzleTidal' || state.action === 'puzzleContour') {
      const expectedTheme = state.action === 'puzzleTidal' ? 'tidal' : 'contour';
      result.checks.boardTheme = layout.boardTheme === expectedTheme;
      result.checks.shapeCuesOn = layout.shapeCues === 'true';
      result.checks.selectionBrackets = await page.evaluate(() => {
        const el = document.querySelector('.sq.is-selected .sq-sel');
        return Boolean(el && getComputedStyle(el).backgroundImage.includes('linear-gradient'));
      });
      result.checks.legalIndicators = await page.evaluate(() => document.querySelectorAll('.sq.is-legal').length > 0);
    }
    if (state.action === 'openingsOffline') {
      const st = await page.evaluate(() => window.__tempo.openings.getState());
      result.checks.explorerOffline = st.explorerAvailable === false && st.explorerStale === true;
      result.checks.offlineChip = (await page.locator('.w2-explorer-body').innerText().catch(() => '')).toLowerCase().includes('offline');
      result.checks.cachedRows = counts.explorerRows > 0;
      result.checks.localOpening = st.localMatched === true || (await page.locator('.w2-explorer-body').innerText().catch(() => '')).includes('CC0');
    }
    if (state.action === 'analysisRunning') {
      const st = await page.evaluate(() => window.__tempo.analyze.getState());
      result.checks.runningStatus = st.status === 'running';
      result.checks.progressShown = counts.analysisProgress > 0;
      result.checks.cancelAction = await page.locator('.w2-analysis-summary button', { hasText: 'Cancel' }).count() > 0;
      result.checks.partialResults = counts.classChips > 0;
      result.checks.noRawUci = await page.evaluate(() => {
        const text = [...document.querySelectorAll('.w2-line-pv, .w2-engine-line')].map((el) => el.textContent).join(' ');
        return !/\b[a-h][1-8][a-h][1-8][qrbn]?\b/.test(text);
      });
    }
    if (state.action === 'importRunning') {
      result.checks.progressVisible = counts.importProgress > 0;
      result.checks.progressBar = await page.locator('.w2-import-progress .w2-progress').count() > 0;
      result.checks.cancelButton = await page.locator('.w2-import-progress button', { hasText: 'Cancel' }).count() > 0;
      result.checks.ariaLiveAnnounced = Boolean(counts.livePolite);
    }
    if (state.action === 'textZoom') {
      result.checks.zoomedText = counts.zoomFont >= 26;
      result.checks.noOverflowZoom = layout.scrollWidth <= layout.innerWidth + 1;
    }
    if (state.action === 'forcedColors') {
      result.checks.forcedColorsActive = counts.forcedColors === true;
      result.checks.systemBorders = counts.cardBorder >= 2;
      result.checks.focusVisibleCss = await page.evaluate(() => {
        const style = [...document.styleSheets].flatMap((sheet) => { try { return [...sheet.cssRules]; } catch { return []; } }).map((r) => r.cssText || '').join('\n');
        return /forced-colors:\s*active/.test(style);
      });
    }

    /* ---------------- generic screen assertions ---------------- */
    if (state.screen === 'dashboard') {
      if (state.query?.includes('empty=1')) {
        result.checks.emptyWelcome = counts.emptyState >= 1 || /A quiet place to study chess/i.test(counts.mainText);
        result.checks.emptyActions = await page.locator('.w2-dash-empty .btn, .w2-dash-empty a.btn').count() >= 2;
      } else {
        result.checks.resumeCard = await page.locator('.w2-dash-hero').count() > 0;
        result.checks.planRows = counts.planRows >= 3;
        result.checks.statCards = counts.statCards >= 3;
        result.checks.dailyPuzzle = counts.dailyCard >= 1;
        result.checks.heatmapSummary = counts.heatSummary >= 1;
      }
    }
    if (state.screen === 'analyze' && state.action !== 'analysisRunning') {
      result.checks.graphSvg = counts.graphSvg === 1;
      result.checks.engineLines = counts.engineLines >= 1;
      result.checks.gradingTiles = counts.countTiles >= 7;
      result.checks.classificationLabels = counts.classChips >= 1;
      result.checks.annotationCard = counts.annCard >= 1;
      result.checks.exportPgn = counts.exportPgnBtns >= 1;
      result.checks.boardCells = counts.boardCells === 64;
    }
    if (state.screen === 'puzzles') {
      result.checks.boardCells = counts.boardCells === 64;
      result.checks.promptStrip = counts.promptStrip >= 1;
      result.checks.sessionCard = counts.sessionCard >= 1;
    }
    if (state.screen === 'openings') {
      result.checks.wdlText = /White \d+%/.test(counts.wdlText) && /Draws \d+%/.test(counts.wdlText) && /Black \d+%/.test(counts.wdlText);
      result.checks.dueCounts = /\d+\s+card/.test(counts.dueText) || /due/i.test(counts.dueText);
      result.checks.gradeIntervals = ['1 min', '6 min', '3 days', '7 days'].every((t) => counts.gradeRowText.includes(t));
      result.checks.boardCells = counts.boardCells === 64;
    }
    if (state.screen === 'library') {
      if (state.query?.includes('empty=1')) {
        result.checks.emptyLibrary = counts.emptyState >= 1;
        result.checks.dropzonePresent = counts.dropzones >= 1;
        result.checks.samplePgnAction = await page.locator('button', { hasText: 'Load sample PGN' }).count() >= 1;
      } else {
        result.checks.gamesTable = counts.gamesTable >= 1;
        result.checks.filters = await page.locator('.w2-filterbar .segmented').count() >= 1 && await page.locator('#lib-search').count() === 1;
        result.checks.importRail = counts.dropzones >= 1 && await page.locator('.w2-import-card').count() === 1;
        result.checks.importHistory = counts.historyHost >= 1;
      }
    }
    if (state.screen === 'settings') {
      result.checks.themeSwitch = await page.locator('.screen--settings [role="group"][aria-label="Colour theme"] .segment-btn').count() === 3;
      result.checks.boardThemeCards = counts.boardThemeCards === 4;
      result.checks.toolboxTiles = counts.tiles >= 4;
      result.checks.a11ySwitches = counts.switches >= 5;
      result.checks.backupInfo = (await page.locator('#main-content').innerText()).includes('Daily snapshot') || (await page.locator('#main-content').innerText()).includes('SQLite');
      result.checks.settingsNav = counts.settingsNav >= 7;
    }
    if (state.screen === 'tools') {
      result.checks.toolsCards = counts.toolsCards >= 4;
    }
    if (state.screen === 'about') {
      result.checks.aboutCards = counts.aboutCards >= 2;
      result.checks.notAffiliated = (await page.locator('#main-content').innerText()).toLowerCase().includes('not affiliated');
    }

    // Axe audit on every state.
    if (state.axe) {
      const axe = await runAxe(page);
      result.axe = { counts: axe.counts, violations: axe.criticalOrSerious };
    }

    // Screenshot.
    const shot = path.join(SHOTS, `${state.id}.png`);
    await page.screenshot({ path: shot, fullPage: false });
    result.screenshot = path.relative(OUT, shot);
    result.screenshotSha256 = sha256File(shot);
    result.screenshotBytes = fs.statSync(shot).size;

    // Remote request + console checks.
    const remote = [...new Set(requests.filter((u) => !u.startsWith(base) && !u.startsWith('data:') && !u.startsWith('blob:')))];
    result.remoteRequests = remote;
    result.consoleErrors = consoleErrors;
    result.pageErrors = pageErrors;

    if (consoleErrors.length) result.errors.push(`console errors: ${consoleErrors.slice(0, 3).join(' | ')}`);
    if (pageErrors.length) result.errors.push(`page errors: ${pageErrors.slice(0, 3).join(' | ')}`);
    if (remote.length) result.errors.push(`remote requests: ${remote.slice(0, 4).join(', ')}`);
    if (!result.checks.noHorizontalScroll) result.errors.push(`horizontal overflow: scrollWidth ${layout.scrollWidth} > ${layout.innerWidth}`);
    if (state.viewport === 'desktop') {
      if (!result.checks.sidebar232) result.errors.push(`sidebar width ${layout.sidebarWidth} != 232`);
      if (!result.checks.topbar80) result.errors.push(`topbar height ${layout.topbarHeight} != 80`);
      if (result.checks.desktopBoard === false) result.errors.push(`board width ${layout.boardWidth} not match expected ${result.checks.expectedBoardWidth}`);
    } else {
      if (result.checks.mobileBoard358 === false) result.errors.push(`mobile board width ${layout.boardWidth} != 358`);
      if (!result.checks.tabbar66) result.errors.push(`mobile tab bar height ${layout.tabbarHeight} != 66`);
      if (result.checks.touchTargets44 === false) result.errors.push(`mobile touch targets below 44px: ${JSON.stringify(result.checks.smallTouchTargets || [])}`);
    }
    if (result.checks.themeApplied === false) result.errors.push(`theme ${state.theme} not applied (got ${layout.themeAttr})`);
    if (result.axe && (result.axe.counts.serious > 0 || result.axe.counts.critical > 0)) {
      result.errors.push(`axe serious/critical: ${result.axe.counts.serious} serious, ${result.axe.counts.critical} critical`);
    }
    for (const [key, value] of Object.entries(result.checks)) {
      if (value === false) result.errors.push(`check failed: ${key}`);
    }
  } catch (error) {
    result.errors.push(`exception: ${error.message || error}`);
    try {
      const shot = path.join(SHOTS, `${state.id}-error.png`);
      await page.screenshot({ path: shot, fullPage: false });
      result.errorScreenshot = path.relative(OUT, shot);
    } catch {
      /* ignore */
    }
  }
  result.ok = result.errors.length === 0;
  await context.close();
  return result;
}

async function keyboardTest(browser, base) {
  const results = { name: 'keyboard-only-play', ok: true, errors: [], steps: {} };
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop, colorScheme: 'dark', deviceScaleFactor: 1 });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e.message || e)));
  try {
    await page.goto(`${base}/?mock=1&latency=0#/play`, { waitUntil: 'load' });
    await waitForPlay(page);
    await page.evaluate(() => {
      window.__announcements = [];
      const region = document.getElementById('live-polite');
      if (region) {
        new MutationObserver(() => {
          if (region.textContent) window.__announcements.push(region.textContent);
        }).observe(region, { childList: true, characterData: true, subtree: true });
      }
      // Snapshot shape-cue/state debug for assertions.
    });
    // Keyboard-only navigation: Tab until a board gridcell is focused.
    let tabs = 0;
    let active = null;
    while (tabs < 40) {
      await page.keyboard.press('Tab');
      tabs += 1;
      active = await page.evaluate(() => ({
        square: document.activeElement?.getAttribute?.('data-square') || null,
        role: document.activeElement?.getAttribute?.('role') || null,
        label: document.activeElement?.getAttribute?.('aria-label') || null,
      }));
      if (active.square) break;
    }
    results.steps.tabsToBoard = tabs;
    results.steps.firstSquare = active;
    results.ok = results.ok && Boolean(active && active.square);
    if (!active || !active.square) throw new Error('Could not reach a board square with Tab');

    // Navigate to e2 (or whatever square) and select + move to e4 with arrows + Enter.
    const target = active.square;
    results.steps.startSquare = target;
    // Move focus to e2 using arrow keys from wherever Tab landed.
    const moveToE2 = async () => {
      for (let guard = 0; guard < 30; guard += 1) {
        const pos = await page.evaluate(() => {
          const sq = document.activeElement?.getAttribute?.('data-square');
          return sq;
        });
        if (pos === 'e2') return true;
        const file = pos[0];
        const rank = Number(pos[1]);
        const f = file.charCodeAt(0) - 97;
        if (f < 4) await page.keyboard.press('ArrowRight');
        else if (f > 4) await page.keyboard.press('ArrowLeft');
        else if (rank < 2) await page.keyboard.press('ArrowUp');
        else await page.keyboard.press('ArrowDown');
      }
      return false;
    };
    const atE2 = await moveToE2();
    results.steps.reachedE2 = atE2;
    results.steps.labelE2 = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || '');
    results.ok = results.ok && atE2;
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    const selected = await page.evaluate(() => window.__tempo.play.getState().selected);
    results.steps.selected = selected;
    results.ok = results.ok && selected === 'e2';
    // e2 -> e4 via two ArrowUp presses, then Enter.
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    const focusE4 = await page.evaluate(() => document.activeElement?.getAttribute('data-square'));
    results.steps.focusBeforeMove = focusE4;
    results.ok = results.ok && focusE4 === 'e4';
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__tempo.play.getState().moves >= 2, null, { timeout: 8000 });
    await page.waitForTimeout(200);
    const afterMove = await page.evaluate(() => ({
      state: window.__tempo.play.getState(),
      firstMove: document.querySelector('.mv-row .mv-san')?.textContent || '',
      announcements: window.__announcements || [],
    }));
    results.steps.afterMove = {
      moves: afterMove.state.moves,
      firstMove: afterMove.firstMove,
      fen: afterMove.state.fen,
      selected: afterMove.state.selected,
    };
    results.steps.announcements = afterMove.announcements.slice(0, 6);
    results.ok = results.ok && afterMove.firstMove === 'e4';
    results.ok = results.ok && afterMove.announcements.some((a) => /white pawn from e2 to e4/i.test(a));
    results.ok = results.ok && afterMove.state.moves >= 2;

    // Shortcuts: F (flip), H (hint), U (takeback) and Enter/Space toggles.
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('f');
    await page.waitForTimeout(80);
    const flipped = await page.evaluate(() => window.__tempo.play.getState().orientation);
    results.steps.flip = flipped;
    results.ok = results.ok && flipped === 'black';
    await page.keyboard.press('f');
    await page.keyboard.press('h');
    await page.waitForTimeout(150);
    const hint = await page.evaluate(() => ({
      arrows: document.querySelectorAll('.board2d-arrows polygon').length,
      coach: document.querySelector('.coach-text')?.textContent || '',
    }));
    results.steps.hint = hint;
    results.ok = results.ok && hint.arrows > 0 && /coach:/i.test(hint.coach);
    const beforeTakeback = await page.evaluate(() => window.__tempo.play.getState());
    await page.keyboard.press('u');
    await page.waitForTimeout(150);
    const afterTakeback = await page.evaluate(() => window.__tempo.play.getState());
    results.steps.takeback = { before: beforeTakeback.moves, after: afterTakeback.moves, left: afterTakeback.takebackLeft };
    results.ok = results.ok && afterTakeback.moves === beforeTakeback.moves - 2 && afterTakeback.takebackLeft === beforeTakeback.takebackLeft - 1;

    // Command palette via Ctrl+K and jump to Settings with the keyboard.
    await page.keyboard.press('Control+k');
    await page.waitForSelector('.palette-dialog', { timeout: 3000 });
    await page.waitForFunction(() => document.activeElement?.classList?.contains('palette-input'), null, { timeout: 3000 });
    await page.keyboard.type('settings');
    await page.waitForTimeout(100);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    const routeAfterPalette = await page.evaluate(() => window.__tempo.app.route);
    results.steps.paletteRoute = routeAfterPalette;
    results.ok = results.ok && routeAfterPalette === '/settings';

    // ? opens the shortcuts sheet; Escape closes it.
    await page.keyboard.press('?');
    await page.waitForSelector('.shortcuts-dialog', { timeout: 3000 });
    results.steps.shortcutsRows = await page.locator('.shortcut-table tr').count();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    results.steps.shortcutsClosed = (await page.locator('.shortcuts-dialog').count()) === 0;
    results.ok = results.ok && results.steps.shortcutsRows >= 8 && results.steps.shortcutsClosed;

    // 1-7 destination shortcuts.
    await page.keyboard.press('1');
    await page.waitForTimeout(250);
    const route1 = await page.evaluate(() => window.__tempo.app.route);
    await page.keyboard.press('2');
    await page.waitForTimeout(350);
    const route2 = await page.evaluate(() => window.__tempo.app.route);
    results.steps.digitRoutes = { one: route1, two: route2 };
    results.ok = results.ok && route1 === '/' && route2 === '/play';
    results.steps.consoleErrors = consoleErrors;
    results.ok = results.ok && consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  if (!results.ok) results.errors.push('keyboard flow assertions failed');
  await context.close();
  return results;
}

async function promotionKeyboardTest(browser, base) {
  const results = { name: 'keyboard-promotion', ok: true, errors: [], steps: {} };
  const context = await browser.newContext({ viewport: VIEWPORTS.mobile, colorScheme: 'dark', deviceScaleFactor: 1 });
  const page = await context.newPage();
  try {
    await page.goto(`${base}/?mock=1&scenario=promotion&dialog=0&latency=0#/play`, { waitUntil: 'load' });
    await waitForPlay(page);
    await page.locator('[data-square="b7"]').focus();
    await page.keyboard.press('ArrowUp');
    const onB8 = await page.evaluate(() => document.activeElement?.getAttribute('data-square'));
    results.steps.focusB8 = onB8;
    await page.keyboard.press('Enter');
    await page.waitForSelector('.promo-dialog', { timeout: 4000 });
    await page.waitForTimeout(120);
    const focusInDialog = await page.evaluate(() => ({
      inDialog: Boolean(document.activeElement?.closest('.promo-dialog')),
      promotion: document.activeElement?.getAttribute('data-promotion') || null,
    }));
    results.steps.dialogFocus = focusInDialog;
    results.ok = results.ok && onB8 === 'b8' && focusInDialog.inDialog === true;

    // Focus trap: Tab four times should stay inside the dialog.
    let stayed = true;
    for (let i = 0; i < 5; i += 1) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('.promo-dialog')));
      stayed = stayed && inside;
    }
    results.steps.focusTrap = stayed;
    results.ok = results.ok && stayed;

    // Escape cancels and returns focus to the board.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    const cancelled = await page.evaluate(() => ({
      dialog: Boolean(document.querySelector('.promo-dialog')),
      moves: window.__tempo.play.getState().moves,
      focusSquare: document.activeElement?.getAttribute('data-square') || null,
    }));
    results.steps.cancel = cancelled;
    results.ok = results.ok && cancelled.dialog === false && cancelled.moves === 0 && (cancelled.focusSquare === 'b7' || cancelled.focusSquare === 'b8');

    // Re-open and promote with the 'n' key.
    await page.keyboard.press('Enter');
    await page.waitForSelector('.promo-dialog', { timeout: 4000 });
    await page.waitForTimeout(80);
    await page.keyboard.press('n');
    await page.waitForTimeout(250);
    const promoted = await page.evaluate(() => ({
      fen: window.__tempo.play.getState().fen,
      dialog: Boolean(document.querySelector('.promo-dialog')),
      moves: window.__tempo.play.getState().moves,
      firstSan: document.querySelector('.mv-row .mv-san')?.textContent || '',
    }));
    results.steps.promoted = promoted;
    results.ok = results.ok && promoted.fen.startsWith('1N6/6k1/') && promoted.dialog === false && promoted.firstSan === 'b8=N';
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function noWebGLTest(browser, base) {
  const results = { name: '2d-without-webgl', ok: true, errors: [], steps: {} };
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop, colorScheme: 'dark', deviceScaleFactor: 1 });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e.message || e)));
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function patched(type, ...rest) {
      if (String(type).startsWith('webgl')) return null;
      return original.call(this, type, ...rest);
    };
  });
  try {
    await page.goto(`${base}/?mock=1&demo=1&view=3d&latency=0#/play`, { waitUntil: 'load' });
    await waitForPlay(page);
    await page.waitForTimeout(400);
    const state = await page.evaluate(() => ({
      play: window.__tempo.play.getState(),
      noteVisible: !document.querySelector('.view-note')?.hidden,
      noteText: document.querySelector('.view-note')?.textContent || '',
      canvasHidden: document.querySelector('.board3d-canvas')?.hidden,
      cols: document.querySelectorAll('.board2d [role="gridcell"]').length,
      boardVisible: document.querySelector('.board2d')?.getClientRects().length > 0,
    }));
    results.steps.state = state;
    results.ok = results.ok && state.play.view === '2d' && state.noteVisible && state.canvasHidden === true && state.cols === 64 && state.boardVisible;
    results.ok = results.ok && /webgl2 is off/i.test(state.noteText);
    results.steps.consoleErrors = consoleErrors;
    results.ok = results.ok && consoleErrors.length === 0;
    const shot = path.join(SHOTS, 'play-3d-no-webgl.png');
    await page.screenshot({ path: shot, fullPage: false });
    results.screenshot = path.relative(OUT, shot);
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function engineRecoveryTest(browser, base) {
  const results = { name: 'engine-recovery', ok: true, errors: [], steps: {} };
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop, colorScheme: 'dark', deviceScaleFactor: 1 });
  const page = await context.newPage();
  try {
    // Starting -> recover.
    await page.goto(`${base}/?mock=1&demo=1&engine=starting&latency=0#/play`, { waitUntil: 'load' });
    await waitForPlay(page);
    const startingBefore = await page.evaluate(() => ({
      status: window.__tempo.play.getState().status,
      banner: !document.querySelector('.play-banner')?.hidden,
      disabled: document.querySelector('.board2d-grid')?.getAttribute('aria-disabled'),
    }));
    await page.locator('.play-banner .btn').click();
    await page.waitForFunction(() => window.__tempo.play.getState().status === 'playing', null, { timeout: 4000 });
    await page.waitForTimeout(150);
    const startingAfter = await page.evaluate(() => ({
      status: window.__tempo.play.getState().status,
      banner: !document.querySelector('.play-banner')?.hidden,
      disabled: document.querySelector('.board2d-grid')?.getAttribute('aria-disabled'),
    }));
    results.steps.starting = { before: startingBefore, after: startingAfter };
    results.ok = results.ok && startingBefore.status === 'engine_starting' && startingBefore.banner && startingBefore.disabled === 'true';
    results.ok = results.ok && startingAfter.status === 'playing' && startingAfter.banner === false && startingAfter.disabled === 'false';

    // Error -> restart keeps position.
    await page.goto(`${base}/?mock=1&demo=1&engine=error&latency=0#/play`, { waitUntil: 'load' });
    await waitForPlay(page);
    const errorBefore = await page.evaluate(() => ({
      status: window.__tempo.play.getState().status,
      fen: window.__tempo.play.getState().fen,
      toast: document.querySelectorAll('.toast').length,
      restart: document.querySelector('.play-banner .btn')?.textContent || '',
    }));
    await page.locator('.play-banner .btn').click();
    await page.waitForFunction(() => window.__tempo.play.getState().status === 'playing', null, { timeout: 4000 });
    await page.waitForTimeout(150);
    const errorAfter = await page.evaluate(() => ({
      status: window.__tempo.play.getState().status,
      fen: window.__tempo.play.getState().fen,
      banner: !document.querySelector('.play-banner')?.hidden,
    }));
    results.steps.error = { before: errorBefore, after: errorAfter };
    results.ok = results.ok && errorBefore.status === 'engine_error' && errorBefore.fen === errorAfter.fen && errorBefore.toast > 0 && /restart/i.test(errorBefore.restart);
    results.ok = results.ok && errorAfter.status === 'playing' && errorAfter.banner === false;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function controlsTest(browser, base) {
  const results = { name: 'controls-and-dialogs', ok: true, errors: [], steps: {} };
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop, colorScheme: 'dark', deviceScaleFactor: 1 });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e.message || e)));
  try {
    await page.goto(`${base}/?mock=1&demo=1&latency=0#/play`, { waitUntil: 'load' });
    await waitForPlay(page);

    // Strength controls: Skill/Elo segmented + slider + presets.
    const presetCount = await page.locator('.preset-btn').count();
    await page.getByRole('button', { name: 'Elo target' }).click();
    await page.locator('[data-preset="2400"]').click();
    await page.waitForTimeout(80);
    const eloState = await page.evaluate(() => ({
      level: window.__tempo.play.getState().level,
      sliderMin: document.querySelector('.range').min,
      sliderMax: document.querySelector('.range').max,
      valueText: document.querySelector('.engine-card .level-value')?.textContent || '',
      meta: document.querySelector('.player-strip--opponent .strip-meta')?.textContent || '',
    }));
    await page.locator('[data-preset="800"]').click();
    await page.waitForTimeout(80);
    const skillState = await page.evaluate(() => ({
      level: window.__tempo.play.getState().level,
      valueText: document.querySelector('.engine-card .level-value')?.textContent || '',
      meta: document.querySelector('.player-strip--opponent .strip-meta')?.textContent || '',
    }));
    results.steps.strength = { presetCount, eloState, skillState };
    results.ok = results.ok && presetCount === 6;
    results.ok = results.ok && eloState.level.mode === 'elo' && eloState.level.value === 2400;
    results.ok = results.ok && eloState.sliderMin === '1320' && eloState.sliderMax === '3190';
    results.ok = results.ok && eloState.valueText === 'Elo 2400' && /Elo target 2400/.test(eloState.meta);
    results.ok = results.ok && skillState.level.mode === 'skill' && skillState.level.value === 2;
    results.ok = results.ok && /Skill 2/.test(skillState.valueText) && /approx\. 1000 Elo/.test(skillState.meta);

    // Time control presets + custom dialog.
    await page.locator('[data-time="5+3"]').click();
    await page.waitForTimeout(100);
    const tcPreset = await page.evaluate(() => ({
      timeControl: window.__tempo.play.getState().timeControl,
      note: document.querySelector('.time-card .card-note')?.textContent || '',
      toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
    }));
    results.steps.timePreset = tcPreset;
    results.ok = results.ok && tcPreset.timeControl.id === '5+3' && /increment 3s/.test(tcPreset.note);
    results.ok = results.ok && /next new game/.test(tcPreset.toast);

    await page.getByRole('button', { name: 'Custom' }).click();
    await page.waitForSelector('.custom-time-form', { timeout: 3000 });
    await page.locator('#custom-minutes').fill('20');
    await page.locator('#custom-increment').fill('5');
    await page.getByRole('button', { name: 'Apply custom time' }).click();
    await page.waitForTimeout(150);
    const tcCustom = await page.evaluate(() => ({
      timeControl: window.__tempo.play.getState().timeControl,
      note: document.querySelector('.time-card .card-note')?.textContent || '',
      customLabel: document.querySelector('.time-card .card-head-action')?.textContent || '',
    }));
    results.steps.timeCustom = tcCustom;
    results.ok = results.ok && tcCustom.timeControl.label === '20+5' && tcCustom.timeControl.custom === true;
    results.ok = results.ok && /increment 5s/.test(tcCustom.note) && /Custom · 20\+5/.test(tcCustom.customLabel);

    // Options switches.
    const evalSwitch = page.locator('.options-card [role="switch"]').nth(0);
    const hintSwitch = page.locator('.options-card [role="switch"]').nth(1);
    const takebackSwitch = page.locator('.options-card [role="switch"]').nth(2);
    await evalSwitch.click();
    await hintSwitch.click();
    await takebackSwitch.click();
    await page.waitForTimeout(100);
    const offState = await page.evaluate(() => ({
      options: window.__tempo.play.getState().options,
      evalHidden: document.querySelector('.eval-wrap')?.hidden,
      coachOff: document.querySelector('.coach-hint')?.classList.contains('is-off'),
      takebackChip: document.querySelector('.player-strip--me .strip-chip-text')?.textContent || '',
    }));
    await evalSwitch.click();
    await hintSwitch.click();
    await takebackSwitch.click();
    await page.waitForTimeout(100);
    const onState = await page.evaluate(() => window.__tempo.play.getState().options);
    results.steps.options = { offState, onState };
    results.ok = results.ok && offState.options.evalBar === false && offState.options.hints === false && offState.options.takebackEnabled === false;
    results.ok = results.ok && offState.evalHidden === true && offState.coachOff === true && offState.takebackChip === 'Takeback · off';
    results.ok = results.ok && onState.evalBar === true && onState.hints === true && onState.takebackEnabled === true;

    // Flip + hint button.
    await page.locator('.board-toolbar button[title^="Flip"]').click();
    const flipped = await page.evaluate(() => window.__tempo.play.getState().orientation);
    await page.locator('.board-toolbar button[title^="Flip"]').click();
    const unflipped = await page.evaluate(() => window.__tempo.play.getState().orientation);
    await page.locator('.board-toolbar button[title^="Hint"]').click();
    await page.waitForTimeout(150);
    const hint = await page.evaluate(() => ({
      coach: document.querySelector('.coach-text')?.textContent || '',
      arrows: document.querySelectorAll('.board2d-arrows polygon').length,
    }));
    results.steps.flipHint = { flipped, unflipped, hint };
    results.ok = results.ok && flipped === 'black' && unflipped === 'white' && /12\. Bg5/.test(hint.coach) && hint.arrows > 0;

    // New game confirm -> reset uses the selected 20+5 custom time control.
    await page.locator('.board-toolbar button[title="Start a new game"]').click();
    await page.waitForSelector('.dialog-overlay', { timeout: 3000 });
    const confirmTitle = await page.locator('.dialog-title').innerText();
    await page.getByRole('button', { name: 'Start new game' }).click();
    await page.waitForTimeout(200);
    const fresh = await page.evaluate(() => window.__tempo.play.getState());
    results.steps.newGame = { confirmTitle, moves: fresh.moves, timeControl: fresh.timeControl, clocks: fresh.clocks, level: fresh.level };
    results.ok = results.ok && /Start a new game/i.test(confirmTitle) && fresh.moves === 0;
    results.ok = results.ok && fresh.timeControl.label === '20+5' && fresh.clocks.w === 20 * 60000 && fresh.clocks.winc === 5000;
    results.ok = results.ok && fresh.level.mode === 'skill' && fresh.level.value === 2;

    // Resign -> result dialog -> review board -> new game.
    await page.locator('.board-toolbar button[title^="Resign"]').click();
    await page.waitForSelector('.dialog-overlay', { timeout: 3000 });
    await page.locator('.dialog-actions .btn--danger').click();
    await page.waitForSelector('.result-dialog', { timeout: 3000 });
    const resultInfo = await page.evaluate(() => ({
      title: document.querySelector('.result-dialog .dialog-title')?.textContent || '',
      status: window.__tempo.play.getState().status,
      outcome: window.__tempo.play.getState().result?.outcome,
      actions: [...document.querySelectorAll('.result-dialog .dialog-actions button')].map((b) => b.textContent.trim()),
    }));
    await page.locator('.result-dialog .dialog-actions .btn--ghost').click();
    await page.waitForTimeout(120);
    const afterReview = await page.evaluate(() => ({ dialog: Boolean(document.querySelector('.dialog-overlay')), status: window.__tempo.play.getState().status }));
    await page.locator('.board-toolbar button[title="Start a new game"]').click();
    await page.waitForTimeout(200);
    const afterReset = await page.evaluate(() => window.__tempo.play.getState());
    results.steps.resignResult = { resultInfo, afterReview, afterReset: { moves: afterReset.moves, result: afterReset.result, status: afterReset.status } };
    results.ok = results.ok && /You resigned/i.test(resultInfo.title) && resultInfo.status === 'over' && resultInfo.outcome === '0-1';
    results.ok = results.ok && resultInfo.actions.some((a) => /Analyze game/i.test(a)) && resultInfo.actions.some((a) => /New game/i.test(a));
    results.ok = results.ok && afterReview.dialog === false && afterReview.status === 'over';
    results.ok = results.ok && afterReset.moves === 0 && afterReset.result === null && afterReset.status === 'playing';

    results.steps.consoleErrors = consoleErrors;
    results.ok = results.ok && consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function mobileSheetTest(browser, base) {
  const results = { name: 'mobile-bottom-sheet', ok: true, errors: [], steps: {} };
  const context = await browser.newContext({ viewport: VIEWPORTS.mobile, colorScheme: 'dark', deviceScaleFactor: 1 });
  const page = await context.newPage();
  try {
    await page.goto(`${base}/?mock=1&demo=1&latency=0#/play`, { waitUntil: 'load' });
    await waitForPlay(page);
    const compactVisible = await page.locator('.mobile-sheet').isVisible();
    await page.locator('.tb-mobile').click();
    await page.waitForTimeout(180);
    const open = await page.evaluate(() => ({
      sheetOpen: document.querySelector('.play-screen')?.classList.contains('sheet-open'),
      panelVisible: document.querySelector('.play-panel')?.getClientRects().length > 0,
      role: document.querySelector('.play-panel')?.getAttribute('role'),
      modal: document.querySelector('.play-panel')?.getAttribute('aria-modal'),
      backdropVisible: document.querySelector('.sheet-backdrop')?.hidden === false,
      focusInside: Boolean(document.activeElement?.closest('.play-panel')),
    }));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(180);
    const closed = await page.evaluate(() => ({
      sheetOpen: document.querySelector('.play-screen')?.classList.contains('sheet-open'),
      backdropHidden: document.querySelector('.sheet-backdrop')?.hidden,
    }));
    results.steps = { compactVisible, open, closed };
    results.ok = compactVisible && open.sheetOpen && open.panelVisible && open.role === 'dialog' && open.modal === 'true' && open.backdropVisible && open.focusInside;
    results.ok = results.ok && closed.sheetOpen === false && closed.backdropHidden === true;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}


async function openTestPage(browser, options = {}) {
  const context = await browser.newContext({
    viewport: options.viewport || VIEWPORTS.desktop,
    deviceScaleFactor: 1,
    colorScheme: options.colorScheme || 'dark',
    reducedMotion: options.reducedMotion || 'no-preference',
    locale: 'en-GB',
    timezoneId: 'UTC',
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e.message || e)));
  return { context, page, consoleErrors };
}

async function focusBoardSquare(page, target) {
  for (let guard = 0; guard < 48; guard += 1) {
    const info = await page.evaluate(() => ({
      sq: document.activeElement?.getAttribute?.('data-square') || null,
      orientation: document.querySelector('.board2d-grid')?.dataset.orientation || 'white',
    }));
    if (info.sq === target) return true;
    if (!info.sq) return false;
    const f = info.sq.charCodeAt(0) - 97;
    const r = Number(info.sq[1]);
    const tf = target.charCodeAt(0) - 97;
    const tr = Number(target[1]);
    const flipped = info.orientation === 'black';
    if (f !== tf) await page.keyboard.press((flipped ? f > tf : f < tf) ? 'ArrowRight' : 'ArrowLeft');
    else if (r !== tr) await page.keyboard.press((flipped ? r > tr : r < tr) ? 'ArrowUp' : 'ArrowDown');
  }
  return false;
}

async function keyboardPuzzlesTest(browser, base) {
  const results = { name: 'keyboard-puzzles', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0#/puzzles`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/puzzles' });
    await page.evaluate(() => {
      window.__announcements = [];
      for (const id of ['live-polite', 'live-assertive']) {
        const region = document.getElementById(id);
        if (region) new MutationObserver(() => { if (region.textContent) window.__announcements.push(region.textContent); }).observe(region, { childList: true, characterData: true, subtree: true });
      }
    });
    let tabs = 0;
    let active = null;
    while (tabs < 80) {
      await page.keyboard.press('Tab');
      tabs += 1;
      active = await page.evaluate(() => ({ square: document.activeElement?.getAttribute?.('data-square') || null }));
      if (active.square) break;
    }
    results.steps.tabsToBoard = tabs;
    results.steps.firstSquare = active;
    if (!active?.square) throw new Error('Tab never reached a board square');
    if (!(await focusBoardSquare(page, 'f5'))) throw new Error('Arrow keys could not reach f5');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(120);
    let st = await page.evaluate(() => window.__tempo.puzzles.getState());
    results.steps.selected = st.selected;
    if (st.selected !== 'f5') throw new Error(`Expected f5 selected, got ${st.selected}`);
    await page.keyboard.press('h');
    await page.waitForFunction(() => window.__tempo.puzzles.getState().hintsUsed >= 1, null, { timeout: 4000 });
    const hintText = await page.locator('.w2-hint-text').innerText();
    results.steps.hint = hintText.slice(0, 60);
    if (!/fork|move|knight/i.test(hintText)) throw new Error('Hint text missing');
    if (!(await focusBoardSquare(page, 'g3'))) throw new Error('Arrow keys could not reach g3');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__tempo.puzzles.getState().movesPlayed.length >= 1, null, { timeout: 6000 });
    await page.waitForTimeout(180);
    st = await page.evaluate(() => window.__tempo.puzzles.getState());
    results.steps.afterFirst = { movesPlayed: st.movesPlayed, status: st.status };
    if (st.movesPlayed[0] !== 'f5g3') throw new Error('First keyboard move was not f5g3');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    const secondSelected = await page.evaluate(() => window.__tempo.puzzles.getState().selected);
    results.steps.secondSelected = secondSelected;
    if (secondSelected !== 'g3') throw new Error(`Second move selection was ${secondSelected}, expected g3`);
    if (!(await focusBoardSquare(page, 'h1'))) throw new Error('Arrow keys could not reach h1');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'solved', null, { timeout: 8000 });
    await page.waitForTimeout(200);
    st = await page.evaluate(() => window.__tempo.puzzles.getState());
    results.steps.solved = { status: st.status, delta: st.delta, movesPlayed: st.movesPlayed };
    if (st.status !== 'solved' || !(st.delta > 0)) throw new Error('Keyboard solve did not register');
    const announcements = await page.evaluate(() => window.__announcements || []);
    results.steps.announcements = announcements.slice(-6);
    if (!announcements.some((a) => /Solved/i.test(a))) throw new Error('Solved announcement missing from live region');
    const beforeId = st.puzzleId;
    await page.keyboard.press('Enter');
    await page.waitForFunction((prev) => {
      const cur = window.__tempo.puzzles.getState();
      return cur.puzzleId !== prev && cur.status === 'solving';
    }, beforeId, { timeout: 7000 });
    results.steps.nextPuzzle = await page.evaluate(() => window.__tempo.puzzles.getState().puzzleId);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    results.steps.escapeToast = await page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Session paused/i.test(t.textContent)));
    if (!results.steps.escapeToast) throw new Error('Escape did not pause session');
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function keyboardAnalysisTest(browser, base) {
  const results = { name: 'keyboard-analysis', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0#/analyze/demo-italian`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/analyze/demo-italian' });
    await page.evaluate(() => document.activeElement?.blur());
    const plyNow = () => page.evaluate(() => window.__tempo.analyze.getState().ply);
    await page.keyboard.press(']');
    await page.waitForTimeout(120);
    const afterClose = await plyNow();
    await page.keyboard.press('n');
    await page.waitForTimeout(120);
    const afterN = await plyNow();
    await page.keyboard.press('[');
    await page.keyboard.press('p');
    await page.waitForTimeout(150);
    const backToStart = await plyNow();
    results.steps.stepping = { afterClose, afterN, backToStart };
    if (afterClose !== 1 || afterN !== 2 || backToStart !== 0) throw new Error('Keyboard ply stepping failed');
    await page.keyboard.press('f');
    await page.waitForTimeout(120);
    const orientation = await page.evaluate(() => document.querySelector('.board2d-grid')?.dataset.orientation);
    await page.keyboard.press('f');
    results.steps.flip = orientation;
    if (orientation !== 'black') throw new Error('F did not flip the board');

    // Tab to a move button and select it with Enter.
    let tabs = 0;
    let onMove = false;
    while (tabs < 180) {
      await page.keyboard.press('Tab');
      tabs += 1;
      const info = await page.evaluate(() => ({ cls: document.activeElement?.className || '', ply: document.activeElement?.getAttribute?.('data-ply') || null, text: document.activeElement?.textContent || '' }));
      if (info.ply === '5') { onMove = true; break; }
    }
    results.steps.tabsToMove = tabs;
    if (!onMove) throw new Error('Tab could not reach move button for ply 5');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    results.steps.plyAfterEnter = await plyNow();
    if (results.steps.plyAfterEnter !== 5) throw new Error('Enter on move button did not select ply 5');

    // Tab to Export PGN and activate with Enter.
    tabs = 0;
    let onExport = false;
    while (tabs < 90) {
      await page.keyboard.press('Tab');
      tabs += 1;
      const text = await page.evaluate(() => document.activeElement?.textContent || '');
      if (/Export PGN/i.test(text)) { onExport = true; break; }
    }
    results.steps.tabsToExport = tabs;
    if (!onExport) throw new Error('Tab could not reach Export PGN');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__tempo.analyze.getState().exported > 0, null, { timeout: 4000 });
    results.steps.exported = await page.evaluate(() => window.__tempo.analyze.getState().exported);
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function keyboardOpeningsTest(browser, base) {
  const results = { name: 'keyboard-openings', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0#/openings`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/openings' });
    const dueBefore = await page.evaluate(() => Number(window.__tempo.openings.getState().dueText) || 0);
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('h');
    await page.waitForTimeout(120);
    const hint = await page.locator('.w2-hint-text.is-hint').innerText().catch(() => '');
    results.steps.hint = hint.slice(0, 70);
    if (!/Move the|from/i.test(hint)) throw new Error('H shortcut did not show a hint');
    let tabs = 0;
    let focusedGrade = false;
    while (tabs < 220) {
      await page.keyboard.press('Tab');
      tabs += 1;
      const info = await page.evaluate(() => ({ cls: document.activeElement?.className || '', grade: document.activeElement?.getAttribute?.('data-grade') || null }));
      if (info.cls.includes('w2-grade-btn') && info.grade === 'good') { focusedGrade = true; break; }
    }
    results.steps.tabsToGrade = tabs;
    if (!focusedGrade) throw new Error('Tab could not reach the Good grade button');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__tempo.openings.getState().reviewed >= 1, null, { timeout: 6000 });
    await page.waitForTimeout(250);
    const after = await page.evaluate(() => window.__tempo.openings.getState());
    results.steps.afterGrade = { reviewed: after.reviewed, dueText: after.dueText, dueBefore };
    results.steps.toast = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
    if (!/Good|3 days/i.test(results.steps.toast)) throw new Error('Grade confirmation toast missing');
    if (Number(after.dueText) >= dueBefore) throw new Error(`Due count did not decrease (${dueBefore} -> ${after.dueText})`);
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function puzzlesFlowTest(browser, base) {
  const results = { name: 'puzzles-flow', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0#/puzzles`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/puzzles' });
    // Wrong move + retry
    await page.evaluate(() => window.__tempo.puzzles.playWrong());
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'wrong', null, { timeout: 4000 });
    const wrong = await page.evaluate(() => window.__tempo.puzzles.getState());
    results.steps.wrong = { status: wrong.status, reset: wrong.fen === wrong.startFen, feedback: wrong.feedback };
    if (wrong.fen !== wrong.startFen) throw new Error('Board did not reset after wrong move');
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'solving', null, { timeout: 4000 });
    // Hints
    await page.getByRole('button', { name: 'Hint' }).click();
    await page.waitForFunction(() => window.__tempo.puzzles.getState().hintsUsed >= 1, null, { timeout: 4000 });
    const hint1 = await page.locator('.w2-hint-text').innerText();
    await page.getByRole('button', { name: 'Hint' }).click();
    await page.waitForFunction(() => window.__tempo.puzzles.getState().hintsUsed >= 2, null, { timeout: 4000 });
    await page.waitForTimeout(100);
    const hint2 = await page.locator('.w2-hint-text').innerText();
    results.steps.hints = [hint1.slice(0, 50), hint2.slice(0, 50)];
    if (!/Move the/i.test(hint2)) throw new Error('Second hint did not give piece guidance');
    // Reveal solution and retry
    await page.getByRole('button', { name: 'Show solution' }).click();
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'revealed', null, { timeout: 5000 });
    const revealed = await page.evaluate(() => window.__tempo.puzzles.getState());
    results.steps.revealed = { status: revealed.status, delta: revealed.delta, feedback: revealed.feedback };
    if (!(revealed.delta < 0)) throw new Error('Revealed solution did not apply a negative rating delta');
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'solving' && window.__tempo.puzzles.getState().hintsUsed === 0, null, { timeout: 4000 });
    // Solve and next
    const ratingBefore = await page.evaluate(() => window.__tempo.puzzles.getState().rating);
    await page.evaluate(() => window.__tempo.puzzles.solve());
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'solved', null, { timeout: 6000 });
    const solved = await page.evaluate(() => window.__tempo.puzzles.getState());
    results.steps.solved = { status: solved.status, ratingBefore, rating: solved.rating, delta: solved.delta };
    if (!(solved.rating > ratingBefore)) throw new Error('Solved puzzle did not increase rating');
    const prevId = solved.puzzleId;
    await page.getByRole('button', { name: 'Next puzzle' }).click();
    await page.waitForFunction((prev) => window.__tempo.puzzles.getState().puzzleId !== prev, prevId, { timeout: 6000 });
    results.steps.nextPuzzle = await page.evaluate(() => window.__tempo.puzzles.getState().puzzleId);
    // Custom FEN: invalid then valid + board editor
    await page.getByRole('group', { name: 'Puzzle mode' }).getByRole('button', { name: 'Custom', exact: true }).click();
    await page.waitForFunction(() => window.__tempo.puzzles.getState().mode === 'custom', null, { timeout: 4000 });
    await page.locator('#puzzle-custom-fen').fill('8/8/8/8/8/8/8 w - - 0 1');
    await page.getByRole('button', { name: 'Load FEN' }).click();
    await page.waitForSelector('.w2-inline-error:not([hidden])', { timeout: 3000 });
    const invalid = await page.evaluate(() => ({ invalid: document.getElementById('puzzle-custom-fen')?.getAttribute('aria-invalid'), focused: document.activeElement?.id, error: document.querySelector('.w2-inline-error:not([hidden])')?.textContent || '' }));
    results.steps.customInvalid = invalid;
    if (invalid.invalid !== 'true' || invalid.focused !== 'puzzle-custom-fen' || invalid.error.length < 6) throw new Error('Custom FEN error state invalid');
    await page.locator('#puzzle-custom-fen').fill('8/8/8/8/8/6K1/4Q3/7k w - - 0 1');
    await page.getByRole('button', { name: 'Load FEN' }).click();
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'solving' && window.__tempo.puzzles.getState().custom === true, null, { timeout: 4000 });
    await page.evaluate(() => window.__tempo.puzzles.playUci('e2g2'));
    await page.waitForFunction(() => window.__tempo.puzzles.getState().status === 'solved', null, { timeout: 5000 });
    results.steps.customSolved = await page.evaluate(() => window.__tempo.puzzles.getState().status);
    // Board editor
    await page.getByRole('button', { name: 'Open board editor' }).click();
    await page.waitForSelector('.editor-dialog', { timeout: 3000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    if (await page.locator('.editor-dialog').count()) throw new Error('Editor did not close on Escape');
    await page.getByRole('button', { name: 'Open board editor' }).click();
    await page.waitForSelector('.editor-dialog', { timeout: 3000 });
    const editorFocus = await page.evaluate(() => Boolean(document.activeElement?.closest('.editor-dialog')));
    await page.locator('.w2-palette-btn[data-piece="wQ"]').click();
    await page.locator('.w2-editor-sq[data-square="e4"]').click();
    await page.getByRole('button', { name: 'Apply position' }).click();
    await page.waitForFunction(() => !document.querySelector('.editor-dialog'), null, { timeout: 4000 });
    const editedFen = await page.locator('#puzzle-custom-fen').inputValue();
    results.steps.editor = { focusInDialog: editorFocus, fen: editedFen.slice(0, 40) };
    if (!editorFocus || !editedFen.includes('4Q3')) throw new Error('Board editor did not apply the position');
    // Endgames mode with tablebase
    await page.evaluate(() => { window.location.hash = '#/puzzles?mode=endgames'; });
    await page.waitForFunction(() => {
      const st = window.__tempo.puzzles.getState();
      return st.mode === 'endgames' && st.status === 'solving' && st.tablebaseAvailable === true;
    }, null, { timeout: 8000 });
    const tbText = await page.locator('.w2-tablebase-card').innerText();
    results.steps.endgames = { puzzle: await page.evaluate(() => window.__tempo.puzzles.getState().puzzleId), tablebase: tbText.includes('Qg2#') };
    if (!tbText.includes('Qg2#')) throw new Error('Endgame tablebase hint missing Qg2#');
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}


async function libraryFlowTest(browser, base) {
  const results = { name: 'library-flow', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0#/library`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/library' });
    const state = () => page.evaluate(() => window.__tempo.library.getState());
    const initial = await state();
    results.steps.initial = { total: initial.total, filtered: initial.filtered };
    if (initial.total < 4) throw new Error('Mock library did not seed demo games');
    await page.locator('#lib-search').fill('sicilian');
    await page.waitForFunction(() => window.__tempo.library.getState().filtered === 1, null, { timeout: 4000 });
    results.steps.searchFilter = await page.evaluate(() => window.__tempo.library.getState().filtered);
    await page.locator('#lib-search').fill('');
    await page.waitForFunction((n) => window.__tempo.library.getState().filtered === n, initial.total, { timeout: 4000 });
    await page.getByRole('group', { name: 'Filter by source' }).getByRole('button', { name: 'Lichess', exact: true }).click();
    await page.waitForFunction(() => window.__tempo.library.getState().source === 'lichess', null, { timeout: 4000 });
    results.steps.sourceFilter = await page.evaluate(() => window.__tempo.library.getState().filtered);
    if (results.steps.sourceFilter < 1) throw new Error('Lichess source filter found nothing');
    await page.getByRole('group', { name: 'Filter by source' }).getByRole('button', { name: 'All', exact: true }).click();
    // Import sample PGN
    await page.getByRole('group', { name: 'Import source' }).getByRole('button', { name: 'FEN / PGN', exact: true }).click();
    await page.waitForSelector('#lib-pgn', { timeout: 3000 });
    await page.getByRole('button', { name: 'Load sample PGN' }).first().click();
    const sample = await page.locator('#lib-pgn').inputValue();
    if (!sample.includes('Sample game')) throw new Error('Sample PGN was not loaded');
    await page.getByRole('button', { name: 'Import PGN' }).click();
    await page.waitForFunction((n) => { const st = window.__tempo.library.getState(); return st.total === n + 1 && st.importSummary && st.importSummary.imported && st.importSummary.imported.length === 1; }, initial.total, { timeout: 6000 });
    results.steps.pgnImport = await page.evaluate(() => ({ total: window.__tempo.library.getState().total, summary: window.__tempo.library.getState().importSummary.imported[0].duplicate }));
    if (results.steps.pgnImport.summary !== false) throw new Error('Fresh PGN flagged as duplicate');
    // Duplicate import
    await page.getByRole('button', { name: 'Load sample PGN' }).first().click();
    await page.getByRole('button', { name: 'Import PGN' }).click();
    await page.waitForFunction(() => { const st = window.__tempo.library.getState(); return st.importSummary && st.importSummary.imported && st.importSummary.imported[0] && st.importSummary.imported[0].duplicate === true; }, null, { timeout: 6000 });
    results.steps.duplicate = await page.evaluate(() => ({ total: window.__tempo.library.getState().total }));
    if (results.steps.duplicate.total !== initial.total + 1) throw new Error('Duplicate import changed the game count');
    // Remote Lichess import (fast mock)
    await page.getByRole('group', { name: 'Import source' }).getByRole('button', { name: 'Lichess', exact: true }).click();
    await page.locator('#lib-lichess-user').fill('StudyProfile');
    await page.getByRole('button', { name: 'Fetch recent games' }).click();
    await page.waitForFunction((n) => { const st = window.__tempo.library.getState(); return !st.importing && st.total > n && st.importSummary && st.importSummary.kind === 'lichess'; }, initial.total + 1, { timeout: 8000 });
    results.steps.lichess = await page.evaluate(() => ({ total: window.__tempo.library.getState().total, history: window.__tempo.library.getState().history }));
    // Row menu + Escape returns focus
    const menuBtn = page.locator('.w2-row-menu-btn').first();
    await menuBtn.click();
    await page.waitForSelector('.dialog-overlay', { timeout: 3000 });
    const menuButtons = await page.locator('.w2-menu-btn').allInnerTexts();
    results.steps.rowMenu = menuButtons;
    if (!menuButtons.some((t) => /Analyze/.test(t)) || !menuButtons.some((t) => /Export PGN/.test(t)) || !menuButtons.some((t) => /Delete/.test(t))) throw new Error('Row menu missing actions');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    const focusRestored = await page.evaluate(() => Boolean(document.activeElement?.classList?.contains('w2-row-menu-btn')));
    results.steps.focusRestored = focusRestored;
    if (!focusRestored) throw new Error('Row menu did not restore focus');
    // Analyse selected
    await page.locator('#lib-search').fill('Caro');
    await page.waitForFunction(() => window.__tempo.library.getState().filtered >= 1 && Boolean(document.querySelector('tr[data-game-id="demo-caro-kann"]')), null, { timeout: 4000 });
    await page.locator('tr[data-game-id="demo-caro-kann"] input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Analyse selected' }).click();
    await page.waitForFunction(async () => {
      const game = await window.__tempo.api.getGame('demo-caro-kann');
      return Boolean(game.analyzed);
    }, null, { timeout: 8000 });
    results.steps.analysed = true;
    // Delete selected via confirm
    const totalBeforeDelete = (await state()).total;
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.waitForSelector('.dialog-actions .btn--danger', { timeout: 3000 });
    await page.locator('.dialog-actions .btn--danger').click();
    await page.waitForFunction((n) => window.__tempo.library.getState().total === n - 1, totalBeforeDelete, { timeout: 6000 });
    results.steps.deleted = { total: (await state()).total };
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function openingsFlowTest(browser, base) {
  const results = { name: 'openings-flow', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0&offline=1#/openings`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/openings' });
    const state = () => page.evaluate(() => window.__tempo.openings.getState());
    let st = await state();
    results.steps.offline = { explorerAvailable: st.explorerAvailable, localMatched: st.localMatched };
    if (st.explorerAvailable !== false || st.localMatched !== true) throw new Error('Offline local fallback not active');
    if (!(await page.locator('.w2-explorer-body').innerText()).includes('Offline CC0 opening name')) throw new Error('Local CC0 opening notice missing');
    if (!(await page.locator('.w2-explorer-table tbody tr').count())) throw new Error('Offline cached explorer rows missing');
    await page.getByRole('group', { name: 'Opening explorer source' }).getByRole('button', { name: 'Lichess', exact: true }).click();
    await page.waitForFunction(() => window.__tempo.openings.getState().tab === 'lichess', null, { timeout: 4000 });
    await page.waitForTimeout(150);
    if (!(await page.locator('.w2-explorer-body').innerText()).toLowerCase().includes('offline')) throw new Error('Lichess tab did not show offline state');
    await page.getByRole('group', { name: 'Opening explorer source' }).getByRole('button', { name: 'Local', exact: true }).click();
    await page.waitForFunction(() => window.__tempo.openings.getState().tab === 'local', null, { timeout: 4000 });
    await page.waitForTimeout(150);
    results.steps.localTab = await page.locator('.w2-explorer-body').innerText().then((t) => t.includes('Offline CC0'));
    // SRS review updates due count
    const dueBefore = Number((await state()).dueText);
    await page.locator('.w2-grade-btn[data-grade="again"]').click();
    await page.waitForFunction(() => window.__tempo.openings.getState().reviewed >= 1, null, { timeout: 6000 });
    await page.waitForTimeout(300);
    st = await state();
    results.steps.review = { dueBefore, dueAfter: Number(st.dueText), reviewed: st.reviewed };
    if (Number(st.dueText) >= dueBefore) throw new Error('SRS review did not decrease due count');
    // Add repertoire via dialog
    await page.locator('.w2-families-card .link-btn', { hasText: 'Add' }).click();
    await page.waitForSelector('.dialog-overlay', { timeout: 3000 });
    await page.locator('#rep-new-name').fill('Test Sicilian');
    await page.locator('#rep-new-moves').fill('e4 c5 Nf3 d6');
    await page.getByRole('button', { name: 'Create repertoire' }).click();
    await page.waitForFunction(() => !document.querySelector('.dialog-overlay'), null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('.w2-families-card')?.textContent.includes('Test Sicilian'), null, { timeout: 5000 });
    const totalReps = await page.evaluate(() => window.__tempo.api.listRepertoire().then((r) => r.total));
    results.steps.addRepertoire = totalReps;
    if (totalReps < 4) throw new Error('Repertoire was not created');
    // Notes edit persists
    await page.locator('.w2-notes-card .link-btn', { hasText: 'Edit' }).click();
    await page.waitForSelector('#rep-notes', { timeout: 3000 });
    await page.locator('#rep-notes').fill('Remember the d6 break and castle short.');
    await page.getByRole('button', { name: 'Save notes' }).click();
    await page.waitForFunction(() => (document.querySelector('.w2-notes-card')?.textContent || '').includes('Remember the d6 break'), null, { timeout: 5000 });
    results.steps.notesSaved = true;
    // Reveal + Explain + grade
    await page.getByRole('button', { name: 'Reveal move' }).click();
    await page.waitForFunction(() => window.__tempo.openings.getState().status === 'revealed', null, { timeout: 4000 });
    await page.waitForTimeout(120);
    const arrows = await page.locator('.board2d-arrows polygon').count();
    results.steps.revealArrows = arrows;
    if (!arrows) throw new Error('Reveal did not draw the move arrow');
    await page.getByRole('button', { name: 'Explain' }).click();
    await page.waitForSelector('.dialog-overlay', { timeout: 3000 });
    const explainTitle = await page.locator('.dialog-title').innerText();
    results.steps.explainTitle = explainTitle;
    if (!/Why/i.test(explainTitle)) throw new Error('Explain dialog missing');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    await page.locator('.w2-grade-btn[data-grade="good"]').click();
    await page.waitForFunction(() => window.__tempo.openings.getState().reviewed >= 1 && /Good|3 days/i.test([...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' ')), null, { timeout: 6000 });
    results.steps.secondReview = await state();
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function analyzeFlowTest(browser, base) {
  const results = { name: 'analyze-flow', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0#/analyze/demo-italian`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/analyze/demo-italian' });
    const state = () => page.evaluate(() => window.__tempo.analyze.getState());
    await page.locator('.w2-move-btn[data-ply="19"]').click();
    await page.waitForFunction(() => window.__tempo.analyze.getState().ply === 19, null, { timeout: 4000 });
    const seededComment = await page.locator('#analysis-comment').inputValue();
    results.steps.seeded = { comment: seededComment.slice(0, 40), variations: (await state()).variations };
    if (!seededComment.includes('Re1')) throw new Error('Seeded annotation comment missing');
    if (results.steps.seeded.variations < 1) throw new Error('Seeded variation chip missing');
    // Save comment
    await page.locator('#analysis-comment').fill('QA review note: keep the knight central.');
    await page.getByRole('button', { name: 'Save comment' }).click();
    await page.waitForFunction(() => window.__tempo.analyze.getState().comment.startsWith('QA review note'), null, { timeout: 5000 });
    results.steps.commentSaved = true;
    await page.getByRole('group', { name: 'Moves and annotations panel' }).getByRole('button', { name: 'Comments', exact: true }).click();
    await page.waitForSelector('.w2-comment-list', { timeout: 3000 });
    const commentsText = await page.locator('.w2-comment-list').innerText();
    if (!commentsText.includes('QA review note')) throw new Error('Saved comment not shown in Comments tab');
    await page.getByRole('group', { name: 'Moves and annotations panel' }).getByRole('button', { name: 'Moves', exact: true }).click();
    // Add variation
    await page.locator('#analysis-variation').fill('h3');
    await page.getByRole('button', { name: 'Add variation' }).click();
    await page.waitForFunction(() => window.__tempo.analyze.getState().variations >= 2, null, { timeout: 5000 });
    results.steps.variationAdded = (await state()).variations;
    // Engine line tabs
    await page.getByRole('group', { name: 'Engine line view' }).getByRole('button', { name: 'WDL', exact: true }).click();
    await page.waitForSelector('.w2-wdl-line', { timeout: 3000 });
    results.steps.wdlLines = await page.locator('.w2-wdl-line').count();
    await page.getByRole('group', { name: 'Engine line view' }).getByRole('button', { name: 'Tablebase', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.w2-lines-card')?.textContent.match(/Tablebase|More than 7 pieces|unavailable/i), null, { timeout: 5000 });
    await page.getByRole('group', { name: 'Engine line view' }).getByRole('button', { name: 'MultiPV 3', exact: true }).click();
    await page.waitForSelector('.w2-engine-line', { timeout: 3000 });
    results.steps.multipvLines = await page.locator('.w2-engine-line').count();
    // Full report dialog + focus restore
    const fullBtn = page.getByRole('button', { name: 'Full report' });
    await fullBtn.click();
    await page.waitForSelector('.dialog-overlay', { timeout: 3000 });
    results.steps.fullReportTitle = await page.locator('.dialog-title').innerText();
    if (results.steps.fullReportTitle !== 'Full game report') throw new Error('Full report dialog missing');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    results.steps.focusRestored = await page.evaluate(() => (document.activeElement?.textContent || '').includes('Full report'));
    // Export PGN + Copy FEN
    await page.getByRole('button', { name: 'Export PGN' }).first().click();
    await page.waitForFunction(() => window.__tempo.analyze.getState().exported > 0, null, { timeout: 4000 });
    results.steps.exported = (await state()).exported;
    await page.getByRole('button', { name: 'Copy FEN' }).first().click();
    await page.waitForTimeout(200);
    results.steps.copyToast = await page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /copied|copy/i.test(t.textContent)));
    // Promote variation to mainline
    await page.locator('.w2-variation-row .link-btn', { hasText: 'Use as mainline' }).first().click();
    await page.waitForFunction(() => window.__tempo.analyze.getState().moves !== 22, null, { timeout: 6000 });
    results.steps.promotedMoves = (await state()).moves;
    // Unanalysed game: run analysis
    await page.evaluate(() => { window.location.hash = '#/analyze/demo-caro-kann'; });
    await page.waitForFunction(() => { const st = window.__tempo.analyze?.getState?.(); return st && st.gameId === 'demo-caro-kann' && st.status === 'ready'; }, null, { timeout: 10000 });
    await page.waitForTimeout(200);
    await page.getByRole('button', { name: 'Analyse game' }).click();
    await page.waitForFunction(() => { const st = window.__tempo.analyze.getState(); return st.status === 'ready' && st.classified > 0; }, null, { timeout: 8000 });
    const analysed = await state();
    results.steps.analysed = { classified: analysed.classified, accuracy: analysed.accuracy.overall };
    if (!(analysed.accuracy.overall > 0)) throw new Error('Analysis did not compute accuracy');
    // Running scenario + cancel + re-analyse
    await page.evaluate(() => { window.location.hash = '#/analyze/demo-italian?scenario=running'; });
    await page.waitForFunction(() => { const st = window.__tempo.analyze?.getState?.(); return st && st.gameId === 'demo-italian' && st.status === 'running'; }, null, { timeout: 10000 });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.waitForFunction(() => { const st = window.__tempo.analyze.getState(); return st.status === 'ready' && st.partial === true; }, null, { timeout: 5000 });
    results.steps.cancelledPartial = true;
    await page.locator('.w2-analysis-summary .btn--primary').click();
    await page.waitForFunction(() => { const st = window.__tempo.analyze.getState(); return st.status === 'ready' && st.partial === false; }, null, { timeout: 8000 });
    results.steps.reanalysed = true;
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function toolboxSettingsFlowTest(browser, base) {
  const results = { name: 'toolbox-settings-flow', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0#/tools`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/tools' });
    const toolsState = () => page.evaluate(() => window.__tempo.tools.getState());
    // FEN valid / invalid
    await page.locator('#tool-fen').fill('8/8/8/8/8/6K1/4Q3/7k w - - 0 1');
    await page.getByRole('button', { name: 'Validate FEN' }).click();
    await page.waitForFunction(() => window.__tempo.tools.getState().fen && window.__tempo.tools.getState().fen.valid === true, null, { timeout: 5000 });
    const fenText = await page.locator('.w2-tools-grid').innerText();
    results.steps.fenValid = fenText.includes('Legal moves');
    await page.locator('#tool-fen').fill('8/8/8/8/8/8/8 w - - 0 1');
    await page.getByRole('button', { name: 'Validate FEN' }).click();
    await page.waitForFunction(() => document.getElementById('tool-fen')?.getAttribute('aria-invalid') === 'true', null, { timeout: 4000 });
    results.steps.fenInvalid = await page.evaluate(() => ({ focused: document.activeElement?.id, error: document.querySelector('#tool-fen-note')?.textContent || '' }));
    if (results.steps.fenInvalid.focused !== 'tool-fen' || !results.steps.fenInvalid.error) throw new Error('FEN error state not accessible');
    // Tablebase prefilled
    await page.getByRole('button', { name: 'Look up position' }).click();
    await page.waitForFunction(() => window.__tempo.tools.getState().tablebase?.available === true, null, { timeout: 5000 });
    results.steps.tablebase = (await page.locator('.w2-tools-grid').innerText()).includes('Qg2#');
    if (!results.steps.tablebase) throw new Error('Tablebase result missing Qg2#');
    // PGN validate + convert
    await page.getByRole('button', { name: 'Load sample PGN' }).click();
    await page.getByRole('button', { name: 'Run PGN tool' }).click();
    await page.waitForFunction(() => window.__tempo.tools.getState().pgn?.valid === true, null, { timeout: 5000 });
    await page.getByRole('group', { name: 'PGN action' }).getByRole('button', { name: 'Convert', exact: true }).click();
    await page.getByRole('button', { name: 'Run PGN tool' }).click();
    await page.waitForFunction(() => window.__tempo.tools.getState().pgn?.action === 'convert', null, { timeout: 5000 });
    results.steps.pgnConvert = await page.evaluate(() => window.__tempo.tools.getState().pgn.games[0].moves.length);
    if (results.steps.pgnConvert !== 7) throw new Error('PGN convert did not emit 7 plies');
    // Board editor open/close
    await page.getByRole('button', { name: 'Open board editor' }).click();
    await page.waitForSelector('.editor-dialog', { timeout: 3000 });
    results.steps.editorFocus = await page.evaluate(() => Boolean(document.activeElement?.closest('.editor-dialog')));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    // Command palette
    await page.keyboard.press('Control+k');
    await page.waitForSelector('.palette-dialog', { timeout: 3000 });
    await page.waitForFunction(() => document.activeElement?.classList?.contains('palette-input'), null, { timeout: 3000 });
    const options = await page.locator('.palette-option').allInnerTexts();
    results.steps.paletteHasWave2 = options.some((o) => /Analyse latest game/i.test(o)) && options.some((o) => /Open board editor/i.test(o));
    await page.keyboard.type('board editor');
    await page.waitForTimeout(120);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.editor-dialog', { timeout: 6000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    results.steps.paletteRoute = await page.evaluate(() => window.__tempo.app.route);
    if (results.steps.paletteRoute !== '/tools') throw new Error('Palette did not navigate to toolbox');
    // Shortcuts sheet includes puzzle section
    await page.keyboard.press('?');
    await page.waitForSelector('.shortcuts-dialog', { timeout: 3000 });
    const shortcutText = await page.locator('.shortcuts-dialog').innerText();
    results.steps.shortcuts = { puzzle: /\bPuzzle\b/i.test(shortcutText), rows: await page.locator('.shortcut-table tr').count() };
    if (!results.steps.shortcuts.puzzle) throw new Error('Shortcuts sheet missing puzzle shortcuts');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    // About route via palette
    await page.keyboard.press('Control+k');
    await page.waitForSelector('.palette-dialog', { timeout: 3000 });
    await page.keyboard.type('about');
    await page.waitForTimeout(120);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.screen--about .w2-about-card', { timeout: 5000 });
    results.steps.aboutCards = await page.locator('.w2-about-card').count();
    if (results.steps.aboutCards < 2) throw new Error('About screen missing cards');
    // Settings flow
    await page.evaluate(() => { window.location.hash = '#/settings'; });
    await page.waitForSelector('.screen--settings .w2-settings-sections', { timeout: 6000 });
    const reduceSwitch = page.getByRole('switch', { name: 'Reduced motion' });
    await reduceSwitch.click();
    await page.waitForFunction(() => document.documentElement.dataset.reducedMotion === 'true', null, { timeout: 3000 });
    results.steps.reducedMotion = await reduceSwitch.getAttribute('aria-checked');
    await page.locator('[data-board-theme="tidal"]').click();
    await page.waitForFunction(() => document.querySelector('[data-board-theme="tidal"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 3000 });
    await page.getByRole('group', { name: 'Colour theme' }).getByRole('button', { name: 'Light', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 });
    const saved = await page.evaluate(() => window.__tempo.api.getSettings().then((p) => p.settings));
    results.steps.settingsSaved = { boardTheme: saved.boardTheme, reducedMotion: saved.reducedMotion, theme: saved.theme };
    if (saved.boardTheme !== 'tidal' || saved.reducedMotion !== true || saved.theme !== 'light') throw new Error('Settings did not persist through the API');
    await page.getByRole('switch', { name: 'Large text (125%)' }).click();
    await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--text-scale') === '1.25', null, { timeout: 3000 });
    results.steps.largeText = true;
    await page.getByRole('button', { name: 'Open shortcuts sheet' }).click();
    await page.waitForSelector('.shortcuts-dialog', { timeout: 3000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    // Dashboard normal + empty
    await page.evaluate(() => { window.location.hash = '#/'; });
    await page.waitForSelector('.w2-dash-hero', { timeout: 6000 });
    results.steps.dashboardPlan = await page.locator('.w2-plan-row').count();
    if (results.steps.dashboardPlan < 3) throw new Error('Dashboard plan rows missing');
    await page.goto(`${base}/?mock=1&latency=0&empty=1#/`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('.w2-dash-empty', { timeout: 8000 });
    const welcome = await page.locator('.w2-dash-empty').innerText();
    results.steps.emptyDashboard = /Play your first game/i.test(welcome) && /Import a PGN/i.test(welcome);
    if (!results.steps.emptyDashboard) throw new Error('Empty dashboard welcome missing');
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function importCancelTest(browser, base) {
  const results = { name: 'import-cancel', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser);
  try {
    await page.goto(`${base}/?mock=1&latency=0&import=running#/library`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/library' });
    const before = await page.evaluate(() => window.__tempo.library.getState().total);
    await page.getByRole('group', { name: 'Import source' }).getByRole('button', { name: 'Lichess', exact: true }).click();
    await page.locator('#lib-lichess-user').fill('StudyProfile');
    await page.getByRole('button', { name: 'Fetch recent games' }).click();
    await page.waitForSelector('.w2-import-progress', { timeout: 6000 });
    await page.waitForFunction(() => window.__tempo.library.getState().importing === true && window.__tempo.library.getState().importProgress.pct >= 20, null, { timeout: 6000 });
    results.steps.progress = await page.evaluate(() => window.__tempo.library.getState().importProgress);
    await page.locator('.w2-import-progress button', { hasText: 'Cancel' }).click();
    await page.waitForFunction(() => { const st = window.__tempo.library.getState(); return st.importing === false && st.importError === 'Import cancelled.'; }, null, { timeout: 6000 });
    await page.waitForTimeout(150);
    const after = await page.evaluate(() => ({ state: window.__tempo.library.getState(), progressNodes: document.querySelectorAll('.w2-import-progress').length, live: document.getElementById('live-polite')?.textContent || '' }));
    results.steps.cancelled = { total: after.state.total, progressNodes: after.progressNodes, live: after.live };
    if (after.state.total !== before) throw new Error('Cancelled import changed library count');
    if (after.progressNodes !== 0) throw new Error('Import progress row did not clear after cancel');
    if (!/cancel/i.test(after.live)) throw new Error('Cancel announcement missing');
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function mobileTabsTest(browser, base) {
  const results = { name: 'mobile-tabs', ok: true, errors: [], steps: {} };
  const { context, page, consoleErrors } = await openTestPage(browser, { viewport: VIEWPORTS.mobile });
  try {
    await page.goto(`${base}/?mock=1&latency=0#/`, { waitUntil: 'load', timeout: 30000 });
    await waitForRoute(page, { route: '#/' });
    const tabs = await page.locator('.mobile-tabbar .mobile-tab').count();
    const names = await page.locator('.mobile-tabbar .mobile-tab').allInnerTexts();
    results.steps.tabs = names;
    if (tabs !== 5) throw new Error(`Expected 5 mobile tabs, got ${tabs}`);
    await page.locator('.mobile-tabbar a[href="#/puzzles"]').click();
    await page.waitForFunction(() => window.__tempo.app.route === '/puzzles', null, { timeout: 5000 });
    await waitForRoute(page, { route: '#/puzzles' });
    results.steps.route = await page.evaluate(() => window.__tempo.app.route);
    results.steps.consoleErrors = consoleErrors;
    results.ok = consoleErrors.length === 0;
  } catch (error) {
    results.ok = false;
    results.errors.push(String(error.message || error));
  }
  await context.close();
  return results;
}

async function main() {
  const playwright = loadPlaywright();
  const chromiumPath = findChromium();
  log(`playwright-core ready, chromium: ${chromiumPath}`);
  const port = args.port || await freePort();
  const server = await startServer(port);
  log(`server healthy on ${server.base} (${JSON.stringify(server.health)})`);
  let browser;
  const report = {
    schema: 'tempo.visual-qa.report.v1',
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      chromium: chromiumPath,
      playwrightCore: (() => {
        try {
          return JSON.parse(fs.readFileSync(path.join(HERE, 'node_modules/playwright-core/package.json'), 'utf8')).version;
        } catch {
          return 'unknown';
        }
      })(),
      server: `python3 -m server.app --host 127.0.0.1 --port ${port}`,
      health: server.health,
      viewports: VIEWPORTS,
      modes: ['mock network layer for deterministic states', 'cached chromium_headless_shell-1148'],
    },
    acceptanceSource: fs.existsSync(ACCEPTANCE) ? path.relative(ROOT, ACCEPTANCE) : null,
    states: [],
    functional: [],
    baseline: {},
    summary: {},
  };
  let failed = false;
  try {
    browser = await playwright.chromium.launch({
      executablePath: chromiumPath,
      headless: true,
      env: { ...process.env, DISPLAY: '' },
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--enable-unsafe-swiftshader',
        '--use-angle=swiftshader',
        '--ignore-gpu-blocklist',
        '--force-color-profile=srgb',
        '--font-render-hinting=none',
      ],
    });

    for (const state of STATES) {
      log(`capturing ${state.id} (${state.viewport} ${state.theme})…`);
      const res = await captureState(browser, server.base, state);
      report.states.push(res);
      if (!res.ok) {
        failed = true;
        log(`  FAIL ${state.id}: ${res.errors.join('; ')}`);
      } else {
        log(`  ok ${state.id}`);
      }
    }

    log('running keyboard-only play test…');
    const kb = await keyboardTest(browser, server.base);
    report.functional.push(kb);
    if (!kb.ok) {
      failed = true;
      log(`  FAIL keyboard-only-play: ${kb.errors.join('; ')}`);
    } else log('  ok keyboard-only-play');

    log('running keyboard promotion test…');
    const promo = await promotionKeyboardTest(browser, server.base);
    report.functional.push(promo);
    if (!promo.ok) {
      failed = true;
      log(`  FAIL keyboard-promotion: ${promo.errors.join('; ')}`);
    } else log('  ok keyboard-promotion');

    log('running 2D-without-WebGL test…');
    const nw = await noWebGLTest(browser, server.base);
    report.functional.push(nw);
    if (!nw.ok) {
      failed = true;
      log(`  FAIL 2d-without-webgl: ${nw.errors.join('; ')}`);
    } else log('  ok 2d-without-webgl');

    log('running engine recovery test…');
    const rec = await engineRecoveryTest(browser, server.base);
    report.functional.push(rec);
    if (!rec.ok) {
      failed = true;
      log(`  FAIL engine-recovery: ${rec.errors.join('; ')}`);
    } else log('  ok engine-recovery');

    log('running controls and dialogs test…');
    const controls = await controlsTest(browser, server.base);
    report.functional.push(controls);
    if (!controls.ok) {
      failed = true;
      log(`  FAIL controls-and-dialogs: ${controls.errors.join('; ')}`);
    } else log('  ok controls-and-dialogs');

    log('running mobile bottom sheet test…');
    const mobileSheet = await mobileSheetTest(browser, server.base);
    report.functional.push(mobileSheet);
    if (!mobileSheet.ok) {
      failed = true;
      log(`  FAIL mobile-bottom-sheet: ${mobileSheet.errors.join('; ')}`);
    } else log('  ok mobile-bottom-sheet');

    const extraTests = [
      ['keyboard-puzzles', keyboardPuzzlesTest],
      ['keyboard-analysis', keyboardAnalysisTest],
      ['keyboard-openings', keyboardOpeningsTest],
      ['puzzles-flow', puzzlesFlowTest],
      ['library-flow', libraryFlowTest],
      ['openings-flow', openingsFlowTest],
      ['analyze-flow', analyzeFlowTest],
      ['toolbox-settings-flow', toolboxSettingsFlowTest],
      ['import-cancel', importCancelTest],
      ['mobile-tabs', mobileTabsTest],
    ];
    for (const [name, fn] of extraTests) {
      log(`running ${name} test…`);
      const res2 = await fn(browser, server.base);
      report.functional.push(res2);
      if (!res2.ok) {
        failed = true;
        log(`  FAIL ${name}: ${res2.errors.join('; ')}`);
      } else log(`  ok ${name}`);
    }

    report.threeD = {
      fpsTargets: { desktop: 60, mobile: 30, compact: 30 },
      renderer: 'headless chromium WebGL2 (SwiftShader software rasterizer); physical LAN phone confirmation remains an operator step (see scripts/visual/perf_3d.mjs)',
      drawCallContract: 40,
      targetStates: report.states.filter((st) => /^play-3d/.test(st.id)).map((st) => ({
        id: st.id,
        viewport: st.viewport,
        view: st.threeD?.view ?? st.checks.layout?.play?.view ?? null,
        fps: st.threeD?.fps ?? st.checks.fps ?? null,
        reportedFps: st.threeD?.reportedFps ?? null,
        minWindowFps: st.threeD?.minWindowFps ?? null,
        drawCalls: st.threeD?.drawCalls ?? null,
        triangles: st.threeD?.triangles ?? null,
        pieces: st.threeD?.pieces ?? null,
        full32: st.threeD?.full32 ?? false,
        targetFps: st.threeD?.targetFps ?? null,
        targetMet: st.threeD?.targetMet ?? null,
        atLeast30: st.threeD?.atLeast30 ?? null,
        drawCallsWithinContract: st.threeD?.drawCallsWithinContract ?? null,
        renderer: st.threeD?.renderer ?? null,
      })),
      fallback: (() => {
        const st = report.states.find((x) => x.id === 'play-3d-fallback');
        return st ? {
          id: st.id,
          contextLossHandled: st.checks.contextLossHandled ?? false,
          positionKept: st.checks.positionKept ?? false,
          view2d: st.checks.view2d ?? false,
          retryButton: st.checks.retryButton ?? false,
          toastVisible: st.checks.toastVisible ?? false,
        } : null;
      })(),
      contextLossLog: report.states.filter((st) => st.id === 'play-3d-fallback').map((st) => ({ id: st.id, ok: st.ok, checks: { contextLossHandled: st.checks.contextLossHandled, positionKept: st.checks.positionKept } })),
    };

    // Baseline hashes.
    const current = {};
    for (const s of report.states) {
      if (s.screenshot && s.screenshotSha256) current[s.id] = { sha256: s.screenshotSha256, bytes: s.screenshotBytes, viewport: s.viewport, theme: s.theme };
    }
    const baselineToUse = fs.existsSync(REPO_BASELINE) ? REPO_BASELINE : path.join(OUT, 'baseline.json');
    let previous = null;
    if (fs.existsSync(baselineToUse)) {
      try {
        previous = JSON.parse(fs.readFileSync(baselineToUse, 'utf8'));
      } catch {
        previous = null;
      }
    }
    const compare = { baselineFile: path.relative(ROOT, baselineToUse), status: 'no-baseline', identical: [], changed: [], added: [], removed: [] };
    if (previous && previous.states) {
      compare.status = 'compared';
      for (const [id, info] of Object.entries(current)) {
        if (!previous.states[id]) compare.added.push(id);
        else if (previous.states[id].sha256 === info.sha256) compare.identical.push(id);
        else compare.changed.push(id);
      }
      for (const id of Object.keys(previous.states)) if (!current[id]) compare.removed.push(id);
    } else {
      compare.status = 'no-baseline';
      compare.added = Object.keys(current);
    }
    const baselineDoc = { schema: 'tempo.visual-qa.baseline.v1', generatedAt: new Date().toISOString(), states: current };
    fs.writeFileSync(path.join(OUT, 'baseline.json'), JSON.stringify(baselineDoc, null, 1) + '\n');
    if (args.updateBaseline) {
      fs.writeFileSync(REPO_BASELINE, JSON.stringify(baselineDoc, null, 1) + '\n');
      compare.baselineFile = path.relative(ROOT, REPO_BASELINE);
    }
    report.baseline = compare;
    if (args.strictBaseline && (compare.changed.length || compare.added.length || compare.removed.length)) {
      failed = true;
      log('  FAIL strict baseline: changed/added/removed screenshots');
    }

    // Summary.
    const axeSerious = report.states.reduce((n, s) => n + (s.axe?.counts.serious || 0), 0);
    const axeCritical = report.states.reduce((n, s) => n + (s.axe?.counts.critical || 0), 0);
    report.summary = {
      ok: !failed,
      states: report.states.length,
      statesPassed: report.states.filter((s) => s.ok).length,
      functional: report.functional.length,
      functionalPassed: report.functional.filter((s) => s.ok).length,
      screenshots: report.states.filter((s) => s.screenshot).length,
      axeSerious,
      axeCritical,
      axeModerate: report.states.reduce((n, s) => n + (s.axe?.counts.moderate || 0), 0),
      axeMinor: report.states.reduce((n, s) => n + (s.axe?.counts.minor || 0), 0),
      consoleErrors: report.states.reduce((n, s) => n + (s.consoleErrors?.length || 0), 0),
      pageErrors: report.states.reduce((n, s) => n + (s.pageErrors?.length || 0), 0),
      remoteRequests: [...new Set(report.states.flatMap((s) => s.remoteRequests || []))],
      threeDFps: (report.threeD?.targetStates || []).map((t) => ({ id: t.id, viewport: t.viewport, fps: t.fps, drawCalls: t.drawCalls, pieces: t.pieces, targetFps: t.targetFps, targetMet: t.targetMet, atLeast30: t.atLeast30 })),
      threeDFallback: report.threeD?.fallback || null,
      matrix: {
        viewports: VIEWPORTS,
        statesByViewport: Object.fromEntries(Object.keys(VIEWPORTS).map((vp) => [vp, report.states.filter((st) => st.viewport === vp).length])),
        forcedColorsStates: report.states.filter((st) => st.theme === 'forced-colors').length,
        reducedMotionStates: report.states.filter((st) => (st.checks?.reducedMotionInfo !== undefined)).length,
      },
    };
  } catch (error) {
    failed = true;
    report.summary = { ok: false, error: String(error.stack || error) };
    log('harness error:', error.message || error);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (!args.keepServer) server.stop();
  }

  const reportPath = path.join(OUT, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 1) + '\n');
  log(`wrote ${path.relative(ROOT, reportPath)}`);
  console.log(JSON.stringify(report.summary, null, 2));
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('[qa] fatal:', error);
  process.exit(1);
});
