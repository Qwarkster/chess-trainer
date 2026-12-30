import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const sha256 = (rel) => {
  const h = createHash('sha256');
  h.update(fs.readFileSync(path.join(ROOT, rel)));
  return h.digest('hex');
};

test('asset provenance manifest verifies every copied file', () => {
  assert.ok(exists('web/assets/manifest.json'));
  const manifest = JSON.parse(read('web/assets/manifest.json'));
  assert.equal(manifest.schema, 'tempo.assets.v1');
  assert.ok(manifest.entries.length >= 110);
  assert.equal(manifest.counts.total, manifest.entries.length);
  for (const entry of manifest.entries) {
    assert.ok(exists(entry.path), `missing ${entry.path}`);
    assert.equal(fs.statSync(path.join(ROOT, entry.path)).size, entry.bytes, `size ${entry.path}`);
    assert.equal(sha256(entry.path), entry.sha256, `sha256 ${entry.path}`);
    assert.ok(entry.licence, `licence missing for ${entry.path}`);
    assert.ok(entry.source, `source missing for ${entry.path}`);
  }
});

test('original artwork, boards, 3D models and fonts are present', () => {
  const pieces = fs.readdirSync(path.join(ROOT, 'web/assets/pieces/2d')).filter((f) => f.endsWith('.svg'));
  assert.equal(pieces.length, 12);
  for (const code of ['wK', 'wQ', 'wR', 'wB', 'wN', 'wP', 'bK', 'bQ', 'bR', 'bB', 'bN', 'bP']) {
    assert.ok(pieces.includes(`${code}.svg`), `missing piece ${code}`);
  }
  const icons = fs.readdirSync(path.join(ROOT, 'web/assets/icons')).filter((f) => f.endsWith('.svg'));
  assert.equal(icons.length, 52);
  for (const icon of ['play', 'analyze', 'settings', 'cube', 'hint', 'undo', 'flip', 'flag', 'bolt', 'sun', 'moon']) {
    assert.ok(icons.includes(`${icon}.svg`), `missing icon ${icon}`);
  }
  for (const brand of ['tempo-mark.svg', 'tempo-logo-dark.svg', 'tempo-logo-light.svg', 'app-icon-512.png']) {
    assert.ok(exists(`web/assets/brand/${brand}`), `missing brand ${brand}`);
  }
  for (const theme of ['midnight', 'linen', 'contour', 'tidal']) {
    for (const ext of ['svg', 'png']) {
      assert.ok(exists(`web/assets/board-themes/board-${theme}.${ext}`), `missing board texture ${theme}.${ext}`);
    }
  }
  for (const glb of ['web/assets/3d/board.glb', ...['pawn', 'rook', 'knight', 'bishop', 'queen', 'king'].map((p) => `web/assets/3d/pieces/${p}.glb`)]) {
    assert.ok(exists(glb), `missing 3D model ${glb}`);
  }
  for (const font of ['Inter', 'Montserrat', 'Merriweather', 'JetBrainsMono']) {
    assert.ok(exists(`web/fonts/${font}-latin.woff2`), `missing font ${font}`);
    assert.ok(exists(`web/fonts/licenses/${font}-OFL.txt`), `missing OFL licence ${font}`);
    const licence = read(`web/fonts/licenses/${font}-OFL.txt`);
    assert.match(licence, /SIL OPEN FONT LICENSE/i);
  }
});

test('vendored libraries are pinned with licences', () => {
  assert.ok(read('web/vendor/chess.js/VERSION').includes('1.4.0'));
  assert.match(read('web/vendor/chess.js/LICENSE'), /BSD|Redistribution and use/i);
  assert.ok(read('web/vendor/chess.js/chess.js').includes('export {'));
  assert.ok(read('web/vendor/three/VERSION').includes('0.188.0'));
  assert.match(read('web/vendor/three/LICENSE'), /MIT License/i);
  assert.ok(read('web/vendor/three/three.module.js').includes('./three.core.js'));
  const gltf = read('web/vendor/three/addons/loaders/GLTFLoader.js');
  assert.ok(gltf.includes("from 'three'"));
  assert.ok(gltf.includes('SkeletonUtils.js'));
  assert.ok(exists('web/vendor/three/addons/utils/SkeletonUtils.js'));
  assert.ok(exists('scripts/visual/vendor/axe.min.js'));
  assert.match(read('scripts/visual/vendor/axe-core-LICENSE.txt'), /Mozilla Public License|MPL/i);
  const pkg = JSON.parse(read('scripts/visual/package.json'));
  assert.equal(pkg.dependencies['playwright-core'], '1.49.1');
});

test('no remote fonts, images or scripts are referenced by the app', () => {
  const files = ['web/index.html', 'web/styles/main.css', ...fs.readdirSync(path.join(ROOT, 'web/app')).filter((f) => f.endsWith('.js')).map((f) => `web/app/${f}`)];
  for (const rel of files) {
    const text = read(rel);
    const remote = [...text.matchAll(/https?:\/\/[^\s'"`)]+/g)]
      .map((m) => m[0])
      .filter((url) => !url.startsWith('http://www.w3.org/')); // XML namespace, not a fetch
    assert.deepEqual(remote, [], `${rel} references remote URLs: ${remote.join(', ')}`);
  }
  const html = read('web/index.html');
  assert.match(html, /<title>Tempo/);
  assert.ok(html.includes('/styles/tokens.css'));
  assert.ok(html.includes('type="importmap"'));
  assert.ok(html.includes('/app/main.js'));
  // Local asset paths resolve.
  const cssUrls = [...read('web/styles/main.css').matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(cssUrls.length >= 4);
  for (const url of cssUrls) {
    assert.ok(url.startsWith('/'), `expected local url, got ${url}`);
    assert.ok(exists(`web${url}`), `missing css asset web${url}`);
  }
});

test('no GitHub Actions workflows are present', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.deepEqual(files, []);
});

test('web package is a no-build ES module tree', () => {
  const pkg = JSON.parse(read('web/package.json'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.private, true);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.scripts, undefined);
  assert.ok(exists('web/data/board-themes.json'));
  assert.ok(exists('web/data/move-classification.json'));
  assert.ok(exists('web/data/keyboard-map.json'));
});
