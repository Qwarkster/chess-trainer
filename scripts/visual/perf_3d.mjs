#!/usr/bin/env node
/**
 * Tempo 3D performance probe (32-piece start position).
 *
 *   node scripts/visual/perf_3d.mjs [--out DIR] [--url BASE_URL] [--label NAME] [--throttle N]
 *
 * - Without --url, starts the local Python server on a free loopback port with a
 *   temporary CHESS_DATA_DIR (same pattern as run_qa.mjs).
 * - With --url, measures an already-running server (for example the LAN host
 *   http://192.168.100.204:8791) from the same headless Chromium.
 * - Profiles: desktop 1600x1000 @1x (target 60 fps), mobile 390x844 @2x,
 *   compact 320x568 @2x (target 30 fps), and a CPU-throttled phone proxy
 *   (4x slowdown, diagnostic — SwiftShader software WebGL is slower than a real phone GPU).
 * - Contract checks: 32 pieces rendered, <= 40 draw calls, fps target met.
 * - Writes perf-3d.json (schema tempo.perf3d.v1) + one screenshot per profile.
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

function parseArgs(argv) {
  const args = { out: path.join(HERE, 'out'), url: null, label: null, throttle: 4 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') args.out = argv[++i];
    else if (a === '--url') args.url = argv[++i];
    else if (a === '--label') args.label = argv[++i];
    else if (a === '--throttle') args.throttle = Number(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/visual/perf_3d.mjs [--out DIR] [--url BASE_URL] [--label NAME] [--throttle N]');
      process.exit(0);
    }
  }
  args.out = path.resolve(ROOT, args.out);
  return args;
}

const args = parseArgs(process.argv.slice(2));
fs.mkdirSync(args.out, { recursive: true });

function log(...parts) {
  console.log('[perf3d]', ...parts);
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
  throw new Error('No cached Chromium found (chromium_headless_shell-1148 or CHROMIUM_EXECUTABLE).');
}

function loadPlaywright() {
  const lib = path.join(HERE, 'node_modules', 'playwright-core');
  if (!fs.existsSync(lib)) throw new Error('playwright-core not installed; run node scripts/visual/run_qa.mjs once or npm install --prefix scripts/visual.');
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
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
  });
}

async function startServer() {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tempo-perf3d-data-'));
  const child = spawn('python3', ['-m', 'server.app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: ROOT,
    env: { ...process.env, CHESS_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await httpGet(`${base}/healthz`);
      if (res.status === 200) {
        return {
          base,
          health: JSON.parse(res.body),
          stop() {
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
          },
        };
      }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  throw new Error('server did not become healthy');
}

const PROFILES = [
  { id: 'desktop-1600x1000', viewport: { width: 1600, height: 1000 }, dpr: 1, targetFps: 60, required: true, note: 'desktop LAN browser' },
  { id: 'mobile-390x844@2x', viewport: { width: 390, height: 844 }, dpr: 2, targetFps: 30, required: true, mobile: true, note: 'phone viewport, 2x pixel ratio' },
  { id: 'compact-320x568@2x', viewport: { width: 320, height: 568 }, dpr: 2, targetFps: 30, required: true, mobile: true, note: 'small phone viewport, 2x pixel ratio' },
  { id: 'phone-390x844@2x-cpu4x', viewport: { width: 390, height: 844 }, dpr: 2, targetFps: 30, required: false, mobile: true, throttle: args.throttle, note: `CPU throttled ${args.throttle}x software WebGL proxy (diagnostic; a real phone GPU is faster than SwiftShader)` },
];

const sha256File = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function measureProfile(browser, base, profile) {
  const context = await browser.newContext({
    viewport: profile.viewport,
    deviceScaleFactor: profile.dpr,
    colorScheme: 'dark',
    hasTouch: Boolean(profile.mobile),
    isMobile: Boolean(profile.mobile),
    locale: 'en-GB',
    timezoneId: 'UTC',
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/net::ERR_NETWORK_CHANGED/.test(msg.text())) consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err.message || err)));
  page.on('requestfailed', (req) => failedRequests.push({ url: req.url(), error: req.failure()?.errorText || 'failed' }));
  const result = { id: profile.id, profile, ok: true, errors: [], checks: {}, consoleErrors, pageErrors, failedRequests };
  try {
    if (profile.throttle) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.throttle });
    }
    const t0 = Date.now();
    let loaded = false;
    for (let attempt = 1; attempt <= 3 && !loaded; attempt += 1) {
      consoleErrors.length = 0;
      pageErrors.length = 0;
      failedRequests.length = 0;
      try {
        await page.goto(`${base}/?mock=1&view=3d&latency=0&attempt=${attempt}#/play`, { waitUntil: 'load', timeout: 25000 });
        await page.waitForFunction(() => {
          const st = window.__tempo?.play?.getState?.();
          return st && st.view === '3d' && st.stats3d && st.stats3d.drawCalls > 0 && st.stats3d.fps > 0 && st.stats3d.pieces === 32;
        }, null, { timeout: 20000 });
        loaded = true;
      } catch (error) {
        if (attempt === 3) throw error;
        log(`  retrying ${profile.id} after transient load failure (attempt ${attempt}): ${error.message}`);
        await page.waitForTimeout(900);
      }
    }
    result.loadMs = Date.now() - t0;
    await page.waitForTimeout(2500);
    result.measurement = await page.evaluate(async () => {
      const samples = [];
      const start = performance.now();
      let frames = 0;
      await new Promise((resolve) => {
        const loop = (ts) => {
          frames += 1;
          const st = window.__tempo?.play?.getState?.();
          if (st?.stats3d) samples.push({ fps: st.stats3d.fps, drawCalls: st.stats3d.drawCalls, triangles: st.stats3d.triangles, pieces: st.stats3d.pieces });
          if (ts - start >= 4000) resolve();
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
        canvas = el ? { width: el.width, height: el.height, cssWidth: el.clientWidth, cssHeight: el.clientHeight } : null;
        const gl = el?.getContext('webgl2');
        if (gl) {
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        }
      } catch { /* ignore */ }
      const fpsValues = samples.map((s) => s.fps).filter((n) => Number.isFinite(n) && n > 0);
      return {
        frames,
        elapsedMs: Math.round(elapsed),
        measuredFps: Math.round((frames * 1000) / elapsed),
        minWindowFps: fpsValues.length ? Math.min(...fpsValues) : null,
        maxWindowFps: fpsValues.length ? Math.max(...fpsValues) : null,
        reportedFps: st?.stats3d?.fps ?? null,
        drawCalls: st?.stats3d?.drawCalls ?? null,
        triangles: st?.stats3d?.triangles ?? null,
        pieces: st?.stats3d?.pieces ?? null,
        renderer,
        devicePixelRatio: window.devicePixelRatio,
        hardwareConcurrency: navigator.hardwareConcurrency ?? null,
        canvas,
      };
    });
    const m = result.measurement;
    result.checks.pieces32 = m.pieces === 32;
    result.checks.drawCallsWithinContract = m.drawCalls > 0 && m.drawCalls <= 40;
    result.checks.fpsTargetMet = m.measuredFps >= profile.targetFps;
    result.checks.minWindowFpsTargetMet = (m.minWindowFps ?? 0) >= profile.targetFps;
    result.checks.noConsoleErrors = consoleErrors.length === 0 && pageErrors.length === 0;
    const shot = path.join(args.out, `perf-3d-${profile.id.replace(/[^a-z0-9@._-]/gi, '_')}.png`);
    await page.screenshot({ path: shot, fullPage: false });
    result.screenshot = path.relative(ROOT, shot);
    result.screenshotSha256 = sha256File(shot);
    for (const key of ['pieces32', 'drawCallsWithinContract', 'noConsoleErrors']) {
      if (result.checks[key] === false) result.errors.push(`check failed: ${key}`);
    }
    if (result.checks.fpsTargetMet === false) result.errors.push(`fps ${m.measuredFps} below target ${profile.targetFps}`);
    if (result.checks.minWindowFpsTargetMet === false && profile.required) result.errors.push(`min window fps ${m.minWindowFps} below target ${profile.targetFps}`);
    if (profile.required && result.errors.length) result.ok = false;
    else result.ok = true;
  } catch (error) {
    result.ok = false;
    result.errors.push(String(error.message || error));
    try {
      const shot = path.join(args.out, `perf-3d-${profile.id.replace(/[^a-z0-9@._-]/gi, '_')}-error.png`);
      await page.screenshot({ path: shot, fullPage: false });
      result.screenshot = path.relative(ROOT, shot);
    } catch { /* ignore */ }
  }
  await context.close();
  return result;
}

async function main() {
  const playwright = loadPlaywright();
  const chromiumPath = findChromium();
  const server = args.url ? { base: args.url.replace(/\/$/, ''), health: null, stop() {} } : await startServer();
  let health = server.health;
  if (!health) {
    try {
      const res = await httpGet(`${server.base}/healthz`);
      if (res.status === 200) health = JSON.parse(res.body);
    } catch {
      try {
        const curl = spawnSync('curl', ['-sS', '-m', '5', `${server.base}/healthz`], { encoding: 'utf8' });
        if (curl.status === 0) health = JSON.parse(curl.stdout);
      } catch { /* leave null */ }
    }
  }
  log(`base ${server.base} (${health ? `status=${health.status} version=${health.version}` : 'health unavailable'})`);
  let browser;
  const report = {
    schema: 'tempo.perf3d.v1',
    generatedAt: new Date().toISOString(),
    label: args.label || (args.url ? 'lane-url' : 'local-tree'),
    baseUrl: server.base,
    target: '3D full 32-piece start position (Tempo Monolith)',
    rendererNote: 'Headless Chromium WebGL2 via SwiftShader (software) unless a GPU is available; physical LAN phone measurement is the operator step documented in docs/ACCESSIBILITY-AUDIT.md.',
    environment: {
      node: process.version,
      platform: process.platform,
      chromium: chromiumPath,
      hardwareConcurrency: os.cpus().length,
      server: args.url ? `existing server ${server.base}` : 'python3 -m server.app (ephemeral loopback port, temp CHESS_DATA_DIR)',
      health: health ? { status: health.status, version: health.version, db: health.db, schema: health.db_detail?.schema_version ?? null, engine: health.engine?.ok ?? null } : null,
    },
    contract: { pieces: 32, maxDrawCalls: 40, fpsTargets: { desktop: 60, phone: 30 } },
    profiles: [],
    summary: {},
  };
  let failed = false;
  try {
    const proxyServer = process.env.HTTP_PROXY || process.env.http_proxy || null;
    const remoteTarget = args.url && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(args.url);
    const launchOptions = {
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
    };
    if (remoteTarget && proxyServer) launchOptions.proxy = { server: proxyServer };
    browser = await playwright.chromium.launch(launchOptions);
    // Warm up Chromium/SwiftShader with a plain 2D page first: the first navigation in a
    // fresh browser can hit a transient network-namespace reset in headless sandboxes.
    try {
      const warmCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
      const warmPage = await warmCtx.newPage();
      await warmPage.goto(`${server.base}/?mock=1&latency=0#/`, { waitUntil: 'load', timeout: 20000 });
      await warmPage.waitForTimeout(1200);
      await warmCtx.close();
    } catch { /* best effort warm-up */ }
    for (const profile of PROFILES) {
      log(`measuring ${profile.id}…`);
      const res = await measureProfile(browser, server.base, profile);
      report.profiles.push(res);
      if (!res.ok) failed = true;
      if (res.ok) log(`  ok ${profile.id}: ${res.measurement?.measuredFps} fps, ${res.measurement?.drawCalls} draw calls, ${res.measurement?.pieces} pieces`);
      else log(`  FAIL ${profile.id}: ${res.errors.join('; ')}`);
    }
    const required = report.profiles.filter((p) => p.profile.required);
    report.summary = {
      ok: !failed,
      requiredProfiles: required.length,
      requiredPassed: required.filter((p) => p.ok).length,
      desktopFps: report.profiles.find((p) => p.id.startsWith('desktop'))?.measurement?.measuredFps ?? null,
      phoneFps: report.profiles.find((p) => p.id.startsWith('mobile'))?.measurement?.measuredFps ?? null,
      compactFps: report.profiles.find((p) => p.id.startsWith('compact'))?.measurement?.measuredFps ?? null,
      throttledFps: report.profiles.find((p) => p.profile.throttle)?.measurement?.measuredFps ?? null,
      drawCalls: report.profiles.find((p) => p.id.startsWith('desktop'))?.measurement?.drawCalls ?? null,
      pieces: report.profiles.find((p) => p.id.startsWith('desktop'))?.measurement?.pieces ?? null,
      triangles: report.profiles.find((p) => p.id.startsWith('desktop'))?.measurement?.triangles ?? null,
    };
  } catch (error) {
    failed = true;
    report.summary = { ok: false, error: String(error.stack || error) };
    log('error:', error.message || error);
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.stop();
  }
  const outPath = path.join(args.out, 'perf-3d.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 1) + '\n');
  log(`wrote ${path.relative(ROOT, outPath)}`);
  console.log(JSON.stringify(report.summary, null, 2));
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('[perf3d] fatal:', error);
  process.exit(1);
});
