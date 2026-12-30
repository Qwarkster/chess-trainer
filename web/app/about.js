/**
 * About screen: version, licences, engine GPL note, data provenance and the
 * not-affiliated notice. Read-only and fully offline.
 */
import { h, icon } from './ui.js';
import { panel, noteRow } from './wave2-ui.js';
import { formatBytes, relativeTime } from './wave2-model.js';

const APP_LICENCE = 'GPL-3.0-or-later';

const LICENCE_ROWS = [
  {
    name: 'Tempo (this application)',
    licence: 'GPL-3.0-or-later',
    note: 'Free software: you may run, study, share and modify it; distributed modifications stay under the same licence. Full LICENSE and NOTICE ship with the source tree.',
  },
  {
    name: 'Stockfish 19',
    licence: 'GPL-3.0-or-later',
    note: 'Separate local UCI process started by the server — not linked into Tempo. Corresponding source pointer is in NOTICE.',
  },
  {
    name: 'chess.js 1.4.0',
    licence: 'BSD-2-Clause',
    note: 'Move rules and PGN parsing, vendored locally at /vendor/chess.js/ with its LICENSE.',
  },
  {
    name: 'three.js 0.188.0 + GLTFLoader',
    licence: 'MIT',
    note: 'Optional 3D play view, vendored locally at /vendor/three/ with its LICENSE.',
  },
  {
    name: 'Inter, JetBrains Mono, Merriweather, Montserrat',
    licence: 'SIL OFL 1.1',
    note: 'Bundled latin subsets under /fonts/; licence texts under /fonts/licenses/.',
  },
  {
    name: 'Tempo artwork and 3D models',
    licence: 'GPL-3.0-or-later',
    note: 'Original 2D pieces, board themes, icons, brand marks and Tempo Monolith GLBs, generated with org tooling. Hashes are listed in /assets/manifest.json and assets/provenance.json.',
  },
  {
    name: 'axe-core (QA harness only)',
    licence: 'MPL-2.0',
    note: 'Vendored under scripts/visual/vendor/ for local accessibility checks; it is not shipped in the app.',
  },
];

const FONT_LICENCES = [
  ['Inter', 'Inter'],
  ['JetBrains Mono', 'JetBrainsMono'],
  ['Merriweather', 'Merriweather'],
  ['Montserrat', 'Montserrat'],
];

export async function mountAbout(root, ctx) {
  const api = ctx.api;
  let about = null;
  let info = null;
  try {
    [about, info] = await Promise.all([api.toolboxAbout(), api.toolboxInfo()]);
  } catch {
    about = null;
    info = null;
  }
  const name = about?.name || 'Tempo';
  const version = about?.version || ctx.health?.version || '0.1.0';
  const licence = about?.licence || APP_LICENCE;

  const attributionCard = panel({ title: `${name} ${version}`, iconName: 'info', desc: 'A quiet, local/LAN chess study workspace. Everything stays on this device.', className: 'w2-about-card' },
    h('dl', { class: 'about-list' },
      h('div', null, h('dt', null, 'Application'), h('dd', null, `${name} ${version} · ${licence}`)),
      h('div', null, h('dt', null, 'Engine'), h('dd', null, `${about?.engine?.name || 'Stockfish 19'} · ${about?.engine?.licence || 'GPL-3.0-or-later'} · ${about?.engine?.note || 'separate local UCI process'}`)),
      h('div', null, h('dt', null, 'Rules'), h('dd', null, 'chess.js 1.4.0 · BSD-2-Clause (vendored locally)')),
      h('div', null, h('dt', null, '3D view'), h('dd', null, 'three.js 0.188.0 + GLTFLoader · MIT (vendored locally)')),
      h('div', null, h('dt', null, 'Fonts'), h('dd', null, 'Merriweather, Montserrat, Inter, JetBrains Mono · SIL OFL 1.1')),
      h('div', null, h('dt', null, 'Artwork'), h('dd', null, 'Original Tempo artwork, Tempo Geometric 2D pieces and Tempo Monolith 3D models, generated with org tooling')),
      h('div', null, h('dt', null, 'Licence'), h('dd', null, `${licence} — full LICENSE and NOTICE ship with the source tree.`)),
    ),
    noteRow('In plain words: Tempo is free software under GPL-3.0-or-later. Stockfish is a separate program under GPL-3.0-or-later run as a local process; Tempo does not link its code. Artwork and 3D models are original to this project, and every shipped asset hash is recorded in the asset manifest and assets/provenance.json.', 'info'),
  );

  const licenceRows = LICENCE_ROWS.map((row) => h('li', null,
    h('span', { class: 'w2-source-name' }, row.name),
    h('span', { class: 'chip chip--neutral' }, row.licence),
    h('span', { class: 'w2-muted' }, row.note),
  ));
  const fontLinks = h('p', { class: 'card-note' }, 'Font licence texts (local): ',
    ...FONT_LICENCES.flatMap(([label, file], index) => [
      index ? ' · ' : '',
      h('a', { href: `/fonts/licenses/${file}-OFL.txt` }, label),
    ]),
  );

  const licenceCard = panel({ title: 'Licences', iconName: 'lock', desc: 'Every component, its licence and where to read the full text.', className: 'w2-about-card' },
    h('ul', { class: 'w2-source-list' }, ...licenceRows),
    fontLinks,
  );

  const dataCard = panel({ title: 'Data sources', iconName: 'library', desc: 'Local CC0 data subsets ship with the app; online lookups are optional and cached.', className: 'w2-about-card' },
    h('ul', { class: 'w2-source-list' },
      ...(about?.data_sources || []).map((src) => h('li', null,
        h('span', { class: 'w2-source-name' }, src.name),
        h('span', { class: 'chip chip--neutral' }, src.licence),
        h('span', { class: 'w2-muted' }, src.usage),
      )),
    ),
    noteRow(about?.not_affiliated || 'Tempo is not affiliated with, endorsed by or sponsored by Chess.com or Lichess.', 'info'),
    about?.trademarks ? h('p', { class: 'card-note' }, about.trademarks) : null,
  );

  const runtimeCard = panel({ title: 'This installation', iconName: 'toolbox', className: 'w2-about-card' },
    info
      ? h('dl', { class: 'w2-kv-list' },
        h('div', { class: 'w2-kv' }, h('dt', null, 'Data directory'), h('dd', null, info.data?.data_dir || '—')),
        h('div', { class: 'w2-kv' }, h('dt', null, 'Database'), h('dd', null, `${formatBytes(info.data?.db_bytes || 0)} · schema v${info.data?.schema_version ?? 3} · ${info.data?.journal_mode?.toUpperCase?.() || 'WAL'}`)),
        h('div', { class: 'w2-kv' }, h('dt', null, 'Engine binary'), h('dd', null, info.engine?.binary || '—')),
        h('div', { class: 'w2-kv' }, h('dt', null, 'Latest backup'), h('dd', null, info.data?.backups?.latest_snapshot ? relativeTime(info.data.backups.latest_snapshot) : '—')),
        h('div', { class: 'w2-kv' }, h('dt', null, 'Openings / puzzles'), h('dd', null, `${info.data?.openings?.available ? 'installed' : 'missing'} / ${info.data?.puzzles?.available ? 'installed' : 'missing'}`)),
      )
      : noteRow('Runtime information is unavailable in offline mock mode.', 'warn'),
    h('div', { class: 'w2-actions-row' },
      h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => ctx.showShortcuts?.() }, icon('keyboard', { size: 18 }), 'Keyboard shortcuts'),
      h('a', { class: 'btn btn--secondary', href: '#/tools' }, icon('toolbox', { size: 18 }), 'Open toolbox'),
      h('a', { class: 'btn btn--secondary', href: '#/settings' }, icon('settings', { size: 18 }), 'Open settings'),
    ),
  );

  root.append(h('div', { class: 'screen screen--about screen--w2' },
    h('div', { class: 'w2-about-grid' }, attributionCard, licenceCard, dataCard, runtimeCard),
  ));
  return () => {};
}
