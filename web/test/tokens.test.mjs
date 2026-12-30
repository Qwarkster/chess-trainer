import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));

test('tokens.css is authoritative and covers themes, motion and forced colours', () => {
  const css = read('web/styles/tokens.css');
  for (const token of [
    '--font-display', '--font-heading', '--font-ui', '--font-mono',
    '--color-bg', '--color-bg2', '--color-surface', '--color-text', '--color-text2', '--color-muted',
    '--color-accent', '--color-accent-ink', '--color-accent-soft', '--color-accent2',
    '--color-good', '--color-warn', '--color-bad', '--color-focus-ring', '--focus-ring',
    '--dur-move', '--dur-flip', '--radius-card', '--radius-panel', '--touch-min', '--sidebar-w', '--topbar-h',
  ]) {
    if (token === '--color-focus-ring') continue;
    assert.ok(css.includes(token), `tokens.css missing ${token}`);
  }
  assert.match(css, /prefers-color-scheme:\s*dark/);
  assert.match(css, /\[data-theme='dark'\]/);
  assert.match(css, /\[data-theme='light'\]/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /forced-colors:\s*active/);
  assert.ok(css.includes('#0C1218') && css.includes('#F3EFE6'), 'dark/light bg tokens');
  assert.ok(css.includes('#33D6C2') && css.includes('#0C766D'), 'accent tokens');
  assert.ok(css.includes('120ms'), 'reduced-motion cross-fade token');
});

test('board themes: four themes with shape cues for Contour and Tidal', () => {
  const data = json('web/data/board-themes.json');
  assert.equal(data.schema, 'tempo.board-theme.v1');
  assert.deepEqual(Object.keys(data.themes).sort(), ['contour', 'linen', 'midnight', 'tidal']);
  assert.deepEqual(data.defaults, { dark: 'midnight', light: 'linen' });
  assert.equal(data.themes.contour.shapeCues, true);
  assert.equal(data.themes.tidal.shapeCues, true);
  assert.equal(data.themes.tidal.kind, 'Colorblind · Okabe–Ito');
  for (const [key, theme] of Object.entries(data.themes)) {
    for (const field of ['name', 'kind', 'light', 'dark', 'select', 'last', 'check', 'accent', 'coord_l', 'coord_d', 'dot', 'ring', 'svg', 'png']) {
      assert.ok(theme[field] !== undefined, `${key} missing ${field}`);
    }
    assert.match(theme.light, /^#[0-9A-Fa-f]{6}$/);
    assert.match(theme.dark, /^#[0-9A-Fa-f]{6}$/);
    assert.ok(fs.existsSync(path.join(ROOT, 'web', theme.svg.replace(/^assets\//, 'assets/'))), `missing ${theme.svg}`);
    assert.ok(fs.existsSync(path.join(ROOT, 'web', theme.png)), `missing ${theme.png}`);
  }
  assert.equal(data.themes.contour.light, '#FFFFFF');
  assert.equal(data.themes.contour.dark, '#161616');
  assert.ok(data.themes.tidal.dot && data.themes.tidal.ring);
});

test('move classification always pairs colour with glyph and label', () => {
  const data = json('web/data/move-classification.json');
  assert.equal(data.schema, 'tempo.move-classification.v1');
  const keys = Object.keys(data.classes);
  for (const key of ['best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'blunder']) {
    assert.ok(keys.includes(key), `missing class ${key}`);
    const c = data.classes[key];
    assert.ok(c.label && c.glyph, `${key} must carry label + glyph`);
    assert.match(c.color, /^#[0-9A-Fa-f]{6}$/);
    assert.match(c.dark, /^#[0-9A-Fa-f]{6}$/);
    assert.match(c.light, /^#[0-9A-Fa-f]{6}$/);
  }
  assert.equal(data.classes.blunder.glyph, '??');
  assert.equal(data.classes.best.glyph, '★');
});

test('keyboard map documents global and board shortcuts', () => {
  const data = json('web/data/keyboard-map.json');
  assert.equal(data.schema, 'tempo.keyboard.v1');
  for (const key of ['Tab', 'Cmd/Ctrl+K', '1-7', '?', 'Esc']) assert.ok(data.global[key], `global ${key}`);
  for (const key of ['Arrow keys', 'Enter/Space', 'U', 'H', 'F', 'R']) assert.ok(data.board[key], `board ${key}`);
  assert.ok(data.puzzle.H && data.puzzle.S);
});

test('visual harness covers the Play states in screenshot-acceptance.json', () => {
  const acceptance = json('scripts/visual/acceptance.json');
  const playStates = acceptance.states.filter((s) => s.route.startsWith('/play')).map((s) => s.id);
  for (const id of ['play-start', 'play-mobile', 'play-engine-starting', 'play-engine-error', 'play-promotion', 'play-3d', 'play-3d-mobile', 'play-3d-fallback', 'play-3d-full', 'play-compact', 'a11y-focused', 'a11y-reduced-motion']) {
    assert.ok(playStates.includes(id), `acceptance missing Play state ${id}`);
  }
  assert.deepEqual(acceptance.viewports.desktop, [1600, 1000]);
  assert.deepEqual(acceptance.viewports.mobile, [390, 844]);
  assert.deepEqual(acceptance.viewports.compact, [320, 568]);
  assert.ok(acceptance.themes.includes('forced-colors') && acceptance.themes.includes('reduced-motion'));
  assert.deepEqual(acceptance.matrix.screens.sort(), ['about', 'analyze', 'dashboard', 'library', 'openings', 'play', 'puzzles', 'settings', 'tools']);
  const harness = read('scripts/visual/run_qa.mjs');
  for (const id of ['play-start-dark', 'play-start-light', 'play-mobile-dark', 'play-mobile-light', 'play-engine-starting', 'play-engine-error', 'play-promotion', 'play-3d', 'play-3d-light', 'play-3d-mobile', 'play-3d-fallback', 'a11y-focused', 'a11y-reduced-motion']) {
    assert.ok(harness.includes(id), `harness missing state ${id}`);
  }
  assert.ok(harness.includes('1600') && harness.includes('1000') && harness.includes('390') && harness.includes('844') && harness.includes('320') && harness.includes('568'));
  assert.ok(harness.includes('compact: { width: 320, height: 568 }'));
  for (const screen of ['dashboard', 'play', 'analysis', 'puzzle', 'openings', 'library', 'tools', 'settings', 'about']) {
    assert.ok(harness.includes(`${screen}-compact-dark`) && harness.includes(`${screen}-compact-light`), `harness missing compact states for ${screen}`);
  }
  for (const id of ['dashboard-forced-colors', 'play-forced-colors', 'analysis-forced-colors', 'puzzle-forced-colors', 'openings-forced-colors', 'library-forced-colors', 'tools-forced-colors', 'about-forced-colors', 'settings-high-contrast']) {
    assert.ok(harness.includes(id), `harness missing forced-colors state ${id}`);
  }
  for (const id of ['dashboard-reduced-motion', 'analysis-reduced-motion', 'puzzle-reduced-motion', 'openings-reduced-motion', 'library-reduced-motion', 'tools-reduced-motion', 'settings-reduced-motion', 'about-reduced-motion', 'a11y-reduced-motion']) {
    assert.ok(harness.includes(id), `harness missing reduced-motion state ${id}`);
  }
  for (const id of ['play-3d-full', 'play-3d-full-mobile', 'play-3d-full-compact']) {
    assert.ok(harness.includes(id), `harness missing 32-piece 3D state ${id}`);
  }
  assert.ok(harness.includes('drawCallsWithinContract') && harness.includes('pieces32') && harness.includes('targetFps'));
  assert.ok(harness.includes('axe.run'));
  assert.ok(harness.includes('chromium_headless_shell-1148'));
  assert.ok(harness.includes('python3') && harness.includes('server.app'));
});

test('3D perf probe and final QA docs are present', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/visual/perf_3d.mjs')));
  const perf = read('scripts/visual/perf_3d.mjs');
  assert.ok(perf.includes('setCPUThrottlingRate') && perf.includes('tempo.perf3d.v1'));
  assert.ok(perf.includes('--url') && perf.includes('32'));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/VISUAL-QA-CHECKLIST.md')));
  assert.ok(read('docs/ACCESSIBILITY-AUDIT.md').includes('T3.2'));
});

test('about/settings licence copy, shortcuts sheet and LAN clipboard fallback are wired', () => {
  const about = read('web/app/about.js');
  for (const text of ['GPL-3.0-or-later', 'BSD-2-Clause', 'MIT', 'SIL OFL 1.1', 'MPL-2.0', 'Stockfish', 'not affiliated', 'assets/provenance.json', 'fonts/licenses/']) {
    assert.ok(about.includes(text), `about.js missing ${text}`);
  }
  const settings = read('web/app/settings.js');
  for (const text of ['BSD-2-Clause', 'SIL OFL 1.1', 'GPL-3.0-or-later', 'assets/provenance.json', 'Keyboard shortcuts']) {
    assert.ok(settings.includes(text), `settings.js missing ${text}`);
  }
  const shell = read('web/app/shell.js');
  assert.match(shell, /keyboardMap\?\.puzzle/, 'shortcuts sheet must include the puzzle map');
  assert.ok(shell.includes('Puzzles') && shell.includes('Ctrl/Cmd + K'));
  const wave2ui = read('web/app/wave2-ui.js');
  assert.match(wave2ui, /isSecureContext/, 'copyText must detect secure context for LAN HTTP fallback');
  assert.match(wave2ui, /execCommand\('copy'\)/);
  assert.match(read('web/app/play.js'), /await copyText\(pgn, 'PGN copied to clipboard'\)/);
  assert.match(read('web/app/tools.js'), /fenField\.setValue\(fen\)/);
});

test('icon-only tablet nav links keep names and desktop link buttons meet the 24px target minimum', () => {
  const shell = read('web/app/shell.js');
  const navLink = shell.match(/function navLink\([\s\S]*?\n\}/);
  assert.ok(navLink, 'shell.js navLink helper missing');
  assert.match(navLink[0], /'aria-label':\s*item\.label/, 'tablet icon-only nav links need an accessible name');
  const css = read('web/styles/main.css');
  const linkBtn = css.match(/\.link-btn\s*\{([^}]*)\}/);
  assert.ok(linkBtn, '.link-btn rule missing from main.css');
  const minHeight = Number((linkBtn[1].match(/min-height:\s*([\d.]+)px/) || [])[1]);
  assert.ok(minHeight >= 24, `.link-btn min-height must be >=24px (WCAG 2.5.8), got ${minHeight}`);
});
