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
};

const STATES = [
  { id: 'play-start-dark', viewport: 'desktop', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true },
  { id: 'play-start-light', viewport: 'desktop', theme: 'light', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true },
  { id: 'play-mobile-dark', viewport: 'mobile', theme: 'dark', route: '#/play', query: 'mock=1&demo=1&latency=0', axe: true, mobile: true },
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
];

function urlFor(base, state) {
  const route = state.route.startsWith('#') ? state.route : `#${state.route}`;
  const themeParam = state.theme === 'light' || state.theme === 'dark' ? `&theme=${state.theme}` : '';
  return `${base}/?${state.query}${themeParam}${route}`;
}

async function waitForPlay(page) {
  await page.waitForFunction(() => Boolean(window.__tempo?.play?.getState), null, { timeout: 15000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(200);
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
    const play = window.__tempo?.play?.getState?.() || null;
    const active = document.activeElement;
    const focusStyle = active ? getComputedStyle(active) : null;
    return {
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      scrollHeight: doc.scrollHeight,
      innerHeight: window.innerHeight,
      boardWidth: boardRect ? Math.round(boardRect.width * 10) / 10 : null,
      sidebarWidth: sidebarRect ? Math.round(sidebarRect.width * 10) / 10 : null,
      topbarHeight: topbarRect ? Math.round(topbarRect.height * 10) / 10 : null,
      tabbarHeight: tabbarRect && tabbarRect.height > 0 ? Math.round(tabbarRect.height * 10) / 10 : null,
      toolbarButtons,
      play,
      activeTag: active?.tagName || null,
      activeSquare: active?.getAttribute?.('data-square') || null,
      focus: focusStyle ? { width: focusStyle.outlineWidth, style: focusStyle.outlineStyle, offset: focusStyle.outlineOffset } : null,
      boardTheme: document.querySelector('.board2d')?.dataset.theme || null,
      shapeCues: document.querySelector('.board2d')?.dataset.shapeCues || null,
      themeAttr: document.documentElement.dataset.theme || null,
      bannerVisible: !document.querySelector('.play-banner')?.hidden,
      viewNoteVisible: !document.querySelector('.view-note')?.hidden,
      viewNoteText: document.querySelector('.view-note')?.textContent || '',
      dialogOpen: Boolean(document.querySelector('.dialog-overlay')),
      dialogTitle: document.querySelector('.dialog-title')?.textContent || null,
      toastTexts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
      engineChip: document.querySelector('.engine-chip-text')?.textContent || null,
      gridDisabled: document.querySelector('.board2d-grid')?.getAttribute('aria-disabled') || null,
    };
  });

  checks.noHorizontalScroll = layout.scrollWidth <= layout.innerWidth + 1;
  checks.layout = layout;
  if (state.viewport === 'desktop') {
    checks.desktopBoard = state.id.includes('3d') ? true : Math.abs((layout.boardWidth || 0) - 621) <= 12;
    checks.sidebar232 = Math.abs((layout.sidebarWidth || 0) - 232) <= 1;
    checks.topbar80 = Math.abs((layout.topbarHeight || 0) - 80) <= 1;
  } else {
    checks.mobileBoard358 = Math.abs((layout.boardWidth || 0) - 358) <= 2;
    checks.tabbar66 = Math.abs((layout.tabbarHeight || 0) - 66) <= 1;
    checks.touchTargets44 = layout.toolbarButtons.length >= 4 && layout.toolbarButtons.every((b) => b.height >= 44 && b.width >= 44);
  }
  if (state.theme === 'dark' || state.theme === 'light') {
    checks.themeApplied = layout.themeAttr === state.theme;
  }
  return { layout };
}

async function captureState(browser, base, state) {
  const viewport = VIEWPORTS[state.viewport];
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    colorScheme: state.theme === 'light' ? 'light' : 'dark',
    reducedMotion: state.reducedMotion ? 'reduce' : 'no-preference',
    locale: 'en-GB',
    timezoneId: 'UTC',
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const requests = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err.message || err)));
  page.on('request', (req) => requests.push(req.url()));

  const url = urlFor(base, state);
  let result = { id: state.id, viewport: state.viewport, theme: state.theme, url: url.replace(base, ''), checks: {}, ok: true, errors: [] };
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    await waitForPlay(page);

    if (state.action === 'threeD') {
      await page.waitForFunction(() => {
        const s = window.__tempo?.play?.getState?.();
        return s && (s.view === '3d' || !document.querySelector('.view-note')?.hidden);
      }, null, { timeout: 20000 });
      await page.waitForFunction(() => {
        const s = window.__tempo?.play?.getState?.();
        return s && s.stats3d && s.stats3d.drawCalls > 0;
      }, null, { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(700);
    } else if (state.action === 'threeDFallback') {
      await page.waitForFunction(() => window.__tempo?.play?.getState?.().view === '3d', null, { timeout: 20000 });
      await page.waitForTimeout(700);
      const beforeFen = await page.evaluate(() => window.__tempo.play.getState().fen);
      await page.evaluate(() => window.__tempo.play.lose3DContext());
      await page.waitForFunction(() => {
        const s = window.__tempo.play.getState();
        return s.view === '2d' && !document.querySelector('.view-note')?.hidden;
      }, null, { timeout: 8000 });
      await page.waitForTimeout(300);
      const afterFen = await page.evaluate(() => window.__tempo.play.getState().fen);
      result.checks.positionKept = beforeFen === afterFen;
    } else if (state.action === 'promotion') {
      await page.waitForSelector('.promo-dialog', { timeout: 5000 });
      await page.waitForTimeout(150);
      result.checks.dialogOpen = await page.evaluate(() => Boolean(document.querySelector('.dialog-overlay')));
      result.checks.dialogFocusInDialog = await page.evaluate(() => Boolean(document.activeElement?.closest('.promo-dialog')));
    } else if (state.action === 'engineStarting') {
      await page.waitForTimeout(150);
    } else if (state.action === 'engineError') {
      await page.waitForTimeout(150);
    } else if (state.action === 'tidal' || state.action === 'contour') {
      await page.waitForTimeout(150);
    }

    const { layout } = await evaluateLayout(page, state, result.checks);
    // Action-specific assertions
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
      result.checks.view3d = layout.play?.view === '3d';
      result.checks.hudVisible = await page.locator('.board3d-hud').isVisible().catch(() => false);
      result.checks.budgetCardVisible = await page.locator('.budget-card').isVisible().catch(() => false);
      result.checks.cameraPresets = await page.locator('.hud-btn').count();
      result.checks.drawCallsWithinBudget = Boolean(stats && stats.drawCalls > 0 && stats.drawCalls <= 48);
      result.checks.fps = stats?.fps ?? 0;
      result.checks.fpsPositive = Boolean(stats && stats.fps > 0);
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
        return { transitionDuration: dur, boardTransform: transform };
      });
      result.checks.reducedMotionInfo = rm;
      result.checks.reducedMotionEvalCrossFade = rm.transitionDuration === '0.12s' || rm.transitionDuration.includes('0.12s');
      result.checks.reducedMotionNoBoardTransform = rm.boardTransform === 'none';
    }
    if (state.id === 'a11y-focused') {
      result.checks.focusOutline = layout.focus;
      result.checks.focusVisible = Boolean(layout.focus && layout.focus.style !== 'none' && parseFloat(layout.focus.width) >= 3);
      result.checks.squareAnnounced = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || '');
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
      if (result.checks.desktopBoard === false) result.errors.push(`board width ${layout.boardWidth} not ~621`);
    } else {
      if (!result.checks.mobileBoard358) result.errors.push(`mobile board width ${layout.boardWidth} != 358`);
      if (!result.checks.tabbar66) result.errors.push(`mobile tab bar height ${layout.tabbarHeight} != 66`);
      if (!result.checks.touchTargets44) result.errors.push('mobile toolbar targets below 44px');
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
      modes: ['mock network layer (API not merged yet)', 'cached chromium_headless_shell-1148'],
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
