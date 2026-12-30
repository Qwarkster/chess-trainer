/**
 * Dashboard / progress: what to study right now plus proof of progress.
 * Data comes from /api/progress, /api/games and /api/puzzles/next.
 */
import { h, svg, icon, announce, openDialog } from './ui.js';
import {
  panel,
  emptyState,
  miniBoard,
  progressBar,
  ringGauge,
  resultChip,
  noteRow,
} from './wave2-ui.js';
import {
  formatDateLong,
  planMeta,
  sparklinePoints,
  heatmapText,
  sourceLabel,
  formatDateShort,
  themeLabel,
  filterPuzzleThemes,
  formatRatingDelta,
} from './wave2-model.js';
import { DEMO_FEN } from './game-model.js';

function buildSparkline(sparkline, label) {
  const points = sparklinePoints(sparkline, 132, 36);
  const aria = `Puzzle rating trend: ${sparkline.map((p) => `${p.date} ${p.rating}`).join(', ')}`;
  return h('div', { class: 'w2-spark' },
    svg('svg', {
      viewBox: '0 0 132 36',
      width: 132,
      height: 36,
      role: 'img',
      'aria-label': aria,
      class: 'w2-spark-svg',
    },
    svg('line', { x1: 2, y1: 30, x2: 130, y2: 30, class: 'w2-spark-base' }),
    points ? svg('polyline', { points, fill: 'none', class: 'w2-spark-line', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }) : null,
    ),
    h('span', { class: 'sr-only' }, label),
  );
}

function buildHeatmap(heatmap) {
  const days = heatmap?.days || [];
  const label = heatmapText(heatmap);
  const grid = h('div', { class: 'w2-heatmap-grid', role: 'img', 'aria-label': label },
    ...days.map((day) => h('span', {
      class: `w2-heat-cell level-${Math.max(0, Math.min(4, day.level ?? 0))}`,
      'data-date': day.date,
      title: `${day.date}: ${day.count} session${day.count === 1 ? '' : 's'}`,
    })),
  );
  const table = h('table', { class: 'w2-table w2-heatmap-table' },
    h('caption', { class: 'sr-only' }, 'Activity by day for the last 12 weeks'),
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Date'), h('th', { scope: 'col' }, 'Sessions'))),
    h('tbody', null, ...days.map((day) => h('tr', null, h('td', null, day.date), h('td', { class: 'tnum' }, String(day.count))))),
  );
  return h('div', { class: 'w2-heatmap' },
    grid,
    h('div', { class: 'w2-heatmap-scale', 'aria-hidden': 'true' },
      h('span', null, 'Less'),
      h('span', { class: 'w2-heat-cell level-0' }),
      h('span', { class: 'w2-heat-cell level-1' }),
      h('span', { class: 'w2-heat-cell level-2' }),
      h('span', { class: 'w2-heat-cell level-3' }),
      h('span', { class: 'w2-heat-cell level-4' }),
      h('span', null, 'More'),
    ),
    h('p', { class: 'w2-muted w2-heatmap-summary' }, label),
    h('details', { class: 'w2-details' }, h('summary', null, 'Show activity as a table'), table),
  );
}

export async function mountDashboard(root, ctx) {
  const api = ctx.api;
  const params = ctx.params;
  const state = { progress: null, games: [], puzzle: null, error: null };

  let progress;
  let gamesPayload;
  let puzzle = null;
  try {
    [progress, gamesPayload] = await Promise.all([
      api.getProgress({ tz_offset_minutes: 0 }),
      api.listGames({ limit: 5 }),
    ]);
  } catch (error) {
    root.append(emptyState({
      iconName: 'info',
      title: 'Dashboard could not load',
      text: error?.message || 'The local service did not answer.',
      actions: [h('button', { type: 'button', class: 'btn btn--primary btn--lg', onclick: () => window.location.reload() }, icon('refresh', { size: 18 }), 'Reload')],
    }));
    return () => {};
  }
  try {
    puzzle = await api.puzzlesNext({ source: 'local' });
  } catch {
    puzzle = null;
  }
  state.progress = progress;
  state.games = gamesPayload?.games || [];
  state.puzzle = puzzle;

  const games = state.games;
  const isEmpty = Boolean(params.get('empty') === '1' || progress?.empty || (!games.length && !progress?.plan?.length));

  window.__tempo = window.__tempo || {};
  window.__tempo.dashboard = {
    getState: () => ({ empty: isEmpty, games: games.length, rating: progress?.puzzle?.rating ?? null }),
  };

  if (isEmpty) {
    const welcome = h('section', { class: 'card w2-dash-empty' },
      h('div', { class: 'w2-dash-empty-copy' },
        h('span', { class: 'overline' }, 'WELCOME TO TEMPO'),
        h('h2', { class: 'hero-title' }, 'A quiet place to study chess'),
        h('p', { class: 'hero-text' }, 'Play a game against Stockfish, solve local tactics, drill openings and review your mistakes — everything stays on this device.'),
        h('div', { class: 'hero-actions' },
          h('a', { class: 'btn btn--primary btn--lg', href: '#/play' }, icon('play', { size: 18 }), 'Play your first game'),
          h('a', { class: 'btn btn--secondary btn--lg', href: '#/library' }, icon('upload', { size: 18 }), 'Import a PGN'),
          h('a', { class: 'btn btn--secondary btn--lg', href: '#/puzzles' }, icon('puzzle', { size: 18 }), 'Solve a puzzle'),
        ),
      ),
      h('div', { class: 'hero-art', 'aria-hidden': 'true' },
        miniBoard(DEMO_FEN, { className: 'w2-hero-mini' }),
      ),
    );
    const starters = h('div', { class: 'w2-dash-starters' },
      ...[
        { href: '#/play', icon: 'play', title: 'Play vs engine', text: 'Skill or Elo opponents with full keyboard support and an optional 3D board.' },
        { href: '#/puzzles', icon: 'puzzle', title: 'Puzzles & endgames', text: 'Local CC0 tactics with hints, retries and rating tracking.' },
        { href: '#/openings', icon: 'openings', title: 'Openings & SRS', text: 'Build a repertoire and drill it with spaced repetition.' },
        { href: '#/library', icon: 'library', title: 'Library & import', text: 'Bring in PGN, Lichess or Chess.com games and analyze them.' },
      ].map((card) => h('a', { class: 'card w2-starter-card', href: card.href },
        h('span', { class: 'placeholder-icon' }, icon(card.icon, { size: 22 })),
        h('h2', null, card.title),
        h('p', null, card.text),
      )),
    );
    root.append(h('div', { class: 'screen screen--dashboard screen--w2' }, welcome, starters));
    return () => {};
  }

  const dateLabel = formatDateLong(new Date());
  const duePlan = (progress.plan || []).filter((item) => item.due);
  const resumeItem = duePlan[0] || { id: 'daily-puzzle', href: '#/puzzles', count: 1 };
  const resumeMeta = planMeta(resumeItem.id);
  const lastGame = games[0];
  const streak = progress.streak || { current_days: 0, longest_days: 0 };
  const goal = progress.weekly_goal || { target_days: 5, completed_days: 0, ratio: 0 };
  const puzzleStats = progress.puzzle || { rating: 1200, delta_7d: 0, sparkline: [], attempts: 0, solved: 0, accuracy: null };
  const recentDays = (progress.heatmap?.days || []).slice(-7);

  /* ---------------------------------------------------------- hero */

  const hero = h('section', { class: 'card w2-dash-hero' },
    h('div', { class: 'w2-dash-hero-copy' },
      h('span', { class: 'overline' }, `${dateLabel.toUpperCase()} · ${progress.streak?.current_days || 0}-DAY STREAK`),
      h('h2', { class: 'hero-title' }, `Continue: ${resumeMeta.title}`),
      h('p', { class: 'hero-text' },
        resumeItem.id === 'opening-drill'
          ? `${resumeItem.count ?? 0} opening lines are due for review. A 5-minute spaced-repetition drill keeps them fresh.`
          : resumeItem.id === 'review-last-game'
            ? 'Your last game has mistakes waiting to be reviewed with engine lines and annotations.'
            : 'A fresh daily puzzle is waiting — keep the streak alive and sharpen your tactics.'),
      h('p', { class: 'w2-hero-note' }, 'Auto-saved locally in SQLite · LAN only'),
      h('div', { class: 'hero-actions' },
        h('a', { class: 'btn btn--primary btn--lg', href: resumeItem.href || '#/puzzles' }, icon('play', { size: 18 }), 'Resume'),
        lastGame
          ? h('a', { class: 'btn btn--secondary btn--lg', href: `#/analyze/${lastGame.id}` }, icon('analyze', { size: 18 }), 'Review last game')
          : null,
      ),
    ),
    h('div', { class: 'w2-dash-hero-art' },
      miniBoard(lastGame?.final_fen || DEMO_FEN, { className: 'w2-hero-mini' }),
      h('span', { class: 'w2-mini-caption' }, lastGame ? `${lastGame.white} vs ${lastGame.black}` : 'Study position'),
    ),
  );

  /* ---------------------------------------------------------- stats */

  const statRow = h('div', { class: 'w2-dash-stats' },
    h('section', { class: 'card w2-stat-card' },
      h('div', { class: 'w2-stat-head' }, icon('target', { size: 20 }), h('h2', null, 'Puzzle rating')),
      h('div', { class: 'w2-stat-main' },
        h('span', { class: 'w2-stat-value tnum' }, String(puzzleStats.rating)),
        h('span', { class: `chip ${puzzleStats.delta_7d >= 0 ? 'w2-chip-good' : 'w2-chip-bad'}` }, formatRatingDelta(puzzleStats.delta_7d).replace(' rating', ' in 7 days')),
      ),
      buildSparkline(puzzleStats.sparkline || [], `Rating ${puzzleStats.rating}; ${puzzleStats.delta_7d >= 0 ? 'up' : 'down'} ${Math.abs(puzzleStats.delta_7d)} over 7 days`),
      h('span', { class: 'w2-muted' }, `${puzzleStats.solved ?? 0} solved of ${puzzleStats.attempts ?? 0} attempts${puzzleStats.accuracy != null ? ` · ${puzzleStats.accuracy}% accuracy` : ''}`),
    ),
    h('section', { class: 'card w2-stat-card' },
      h('div', { class: 'w2-stat-head' }, icon('flame', { size: 20 }), h('h2', null, 'Study streak')),
      h('div', { class: 'w2-stat-main' },
        h('span', { class: 'w2-stat-value tnum' }, `${streak.current_days}`),
        h('span', { class: 'w2-muted' }, streak.current_days === 1 ? 'day' : 'days'),
      ),
      h('div', { class: 'w2-streak-dots', 'aria-hidden': 'true' },
        ...recentDays.map((day) => h('span', { class: `w2-streak-dot ${day.count > 0 ? 'is-on' : ''}`, title: `${day.date}: ${day.count}` })),
      ),
      h('span', { class: 'w2-muted' }, `Best streak ${streak.longest_days ?? 0} days · ${recentDays.filter((d) => d.count > 0).length} of 7 days active`),
    ),
    h('section', { class: 'card w2-stat-card' },
      h('div', { class: 'w2-stat-head' }, icon('bolt', { size: 20 }), h('h2', null, 'Weekly goal')),
      h('div', { class: 'w2-goal-row' },
        ringGauge(goal.ratio ?? 0, { label: 'Weekly study goal', text: `${goal.completed_days ?? 0}/${goal.target_days ?? 5}` }),
        h('div', { class: 'w2-goal-copy' },
          h('span', { class: 'w2-stat-value tnum' }, `${goal.completed_days ?? 0} / ${goal.target_days ?? 5}`),
          h('span', { class: 'w2-muted' }, goal.met ? 'Goal met — nice work!' : `${Math.max(0, (goal.target_days ?? 5) - (goal.completed_days ?? 0))} more study day${(goal.target_days ?? 5) - (goal.completed_days ?? 0) === 1 ? '' : 's'} this week`),
        ),
      ),
    ),
  );

  /* ---------------------------------------------------------- plan */

  function openEditPlan() {
    const rules = h('ul', { class: 'w2-rule-list' },
      h('li', null, 'Daily puzzle — one fresh local tactic each day.'),
      h('li', null, 'Opening drill — lines whose spaced-repetition due time has passed.'),
      h('li', null, 'Review last game — mistakes from your most recent analyzed game.'),
      h('li', null, 'Endgame practice — tablebase drills when your accuracy drops.'),
    );
    openDialog({
      title: "Edit today's plan",
      description: 'The plan is generated from due work, so nothing is lost if you skip a day. Finish a row to mark it done.',
      body: h('div', { class: 'w2-dialog-note' },
        rules,
        noteRow('Plan ordering follows due counts and your last activity. Edit weekly goal days in Settings.', 'info'),
      ),
      footer: [
        h('a', { class: 'btn btn--secondary', href: '#/settings' }, 'Open settings'),
        h('button', { type: 'button', class: 'btn btn--primary', onclick: () => document.querySelector('.dialog-overlay .dialog-x')?.click() }, 'Done'),
      ],
    });
  }

  const planList = h('div', { class: 'w2-plan-list' },
    ...(progress.plan || []).map((item) => {
      const meta = planMeta(item.id);
      return h('div', { class: `w2-plan-row${item.due ? ' is-due' : ''}` },
        h('span', { class: 'w2-plan-icon' }, icon(meta.icon, { size: 20 })),
        h('div', { class: 'w2-plan-text' },
          h('span', { class: 'w2-plan-title' }, meta.title),
          h('span', { class: 'w2-muted' }, item.due ? `${item.count ?? 1} due · ${meta.meta}` : meta.meta),
        ),
        item.due ? h('span', { class: 'chip chip--accent' }, icon('check', { size: 14 }), 'Due') : h('span', { class: 'chip chip--neutral' }, 'Up to date'),
        h('a', { class: 'btn btn--soft btn--sm', href: item.href || meta.href, 'aria-label': `Start ${meta.title}` }, 'Start', icon('chevron_right', { size: 16 })),
      );
    }),
  );
  if (!(progress.plan || []).length) {
    planList.append(h('p', { class: 'w2-muted' }, 'Nothing due right now — pick any activity from the sidebar.'));
  }
  const planCard = panel({
    title: "Today's plan",
    iconName: 'check',
    action: h('button', { type: 'button', class: 'link-btn', onclick: openEditPlan }, 'Edit plan'),
    className: 'w2-plane-card',
  }, planList);

  /* ---------------------------------------------------------- recent games */

  const recentTable = h('table', { class: 'w2-table' },
    h('caption', { class: 'sr-only' }, 'Recent games with result, opening, accuracy and date'),
    h('thead', null,
      h('tr', null,
        h('th', { scope: 'col' }, 'Result'),
        h('th', { scope: 'col' }, 'Players'),
        h('th', { scope: 'col' }, 'Opening'),
        h('th', { scope: 'col' }, 'Accuracy'),
        h('th', { scope: 'col' }, 'Date'),
        h('th', { scope: 'col' }, h('span', { class: 'sr-only' }, 'Actions')),
      ),
    ),
    h('tbody', null, ...games.map((game) => h('tr', null,
      h('td', null, resultChip(game.result)),
      h('td', null,
        h('div', { class: 'w2-table-primary' }, `${game.white || 'White'} vs ${game.black || 'Black'}`),
        h('div', { class: 'w2-muted' }, sourceLabel(game.source)),
      ),
      h('td', null,
        h('div', { class: 'w2-table-primary' }, game.opening_name || 'Unknown opening'),
        h('div', { class: 'w2-muted' }, game.opening_eco || '—'),
      ),
      h('td', { class: 'tnum' }, game.accuracy != null ? `${Number(game.accuracy).toFixed(1)}%` : game.analyzed ? 'Analysed' : 'Not analysed'),
      h('td', { class: 'tnum' }, formatDateShort(game.played_at || game.created_at)),
      h('td', null, h('a', { class: 'btn btn--ghost btn--sm', href: `#/analyze/${game.id}`, 'aria-label': `Analyze ${game.white || 'White'} vs ${game.black || 'Black'}` }, 'Analyze', icon('chevron_right', { size: 16 }))),
    ))),
  );
  const recentCard = panel({
    title: 'Recent games',
    iconName: 'history',
    action: h('a', { class: 'link-btn', href: '#/library' }, 'View library'),
    className: 'w2-recent-card',
  },
  h('div', { class: 'w2-table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Recent games table' }, recentTable),
  );

  /* ---------------------------------------------------------- daily puzzle */

  const puzzleThemes = filterPuzzleThemes(puzzle?.themes || []);
  const dailyCard = panel({ title: 'Daily puzzle', iconName: 'puzzle', className: 'w2-daily-card' },
    puzzle
      ? h('div', { class: 'w2-daily-body' },
        miniBoard(puzzle.position_fen || puzzle.fen, { className: 'w2-daily-board', label: 'Daily puzzle position' }),
        h('div', { class: 'w2-daily-meta' },
          h('span', { class: 'chip chip--accent' }, `${(puzzle.position_fen || puzzle.fen).split(' ')[1] === 'b' ? 'Black' : 'White'} to move`),
          h('span', { class: 'chip chip--neutral' }, puzzleThemes[0] ? themeLabel(puzzleThemes[0]) : 'Tactics'),
          h('span', { class: 'w2-muted' }, `Rating ${puzzle.rating} · ${puzzle.nb_plays ?? 0} plays`),
        ),
        h('a', { class: 'btn btn--primary btn--lg w2-full', href: '#/puzzles' }, icon('play', { size: 18 }), 'Solve daily puzzle'),
      )
      : h('p', { class: 'w2-muted' }, 'No local puzzle data is installed. Add puzzles under data/puzzles/ to enable the daily puzzle.'),
  );

  /* ---------------------------------------------------------- focus + activity */

  const focusCard = panel({ title: 'Training focus', iconName: 'target', className: 'w2-focus-card' },
    h('div', { class: 'w2-focus-list' },
      ...(progress.focus || []).map((item) => h('div', { class: 'w2-focus-row' },
        h('div', { class: 'w2-focus-head' }, h('span', { class: 'w2-focus-label' }, item.label), h('span', { class: 'w2-muted tnum' }, `${item.value} / ${item.max}`)),
        progressBar(item.value, item.max, item.label),
      )),
    ),
  );

  const activityCard = panel({ title: 'Activity', iconName: 'bolt', desc: 'Last 12 weeks of study sessions.', className: 'w2-activity-card' },
    buildHeatmap(progress.heatmap),
  );

  const mainGrid = h('div', { class: 'w2-dash-grid' },
    h('div', { class: 'w2-dash-main' }, planCard, recentCard),
    h('div', { class: 'w2-dash-rail' }, dailyCard, focusCard, activityCard),
  );

  root.append(h('div', { class: 'screen screen--dashboard screen--w2' },
    hero,
    statRow,
    mainGrid,
  ));

  return () => {
    if (window.__tempo) delete window.__tempo.dashboard;
  };
}
