/**
 * Deterministic in-browser mock of the Tempo Wave 2 API contract.
 *
 * Used when the SPA runs with ?mock=1 (including the visual QA harness) so the
 * UI can be developed and screenshotted without a live engine, network or
 * database. Shapes mirror server/API_CONTRACT_WAVE2.md so screens work the
 * same against the real server.
 */
import { Chess } from '../vendor/chess.js/chess.js';
import { DEMO_SAN } from './game-model.js';
import {
  START_FEN,
  applyUci,
  moveToUci,
  validateFen,
  classFromCpLoss,
  moveAccuracy,
  formatInterval,
  formatWdl,
  themeLabel,
  findMateInOne,
  sanListFromUci,
  classificationInfo,
  CLASS_ORDER,
} from './wave2-model.js';

export class MockError extends Error {
  constructor(code, message, details = null) {
    if (typeof code === 'number') {
      const status = code;
      const realCode = String(message || 'error');
      const realMessage = typeof details === 'string' && details ? details : (details?.message || realCode);
      super(realMessage);
      this.name = 'MockError';
      this.status = status;
      this.code = realCode;
      this.details = details && typeof details === 'object' ? details : null;
    } else {
      super(message || code || 'Request failed');
      this.name = 'MockError';
      this.code = code || 'error';
      this.details = details;
    }
  }
}

const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));
const DAY = 86400000;
const HOUR = 3600000;

function hashText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function dateAt(now, offsetMs) {
  return new Date(now + offsetMs).toISOString();
}

function localDate(now, offsetMs = 0) {
  return new Date(now + offsetMs).toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ demo data */

const DEMO_PUZZLES = [
  {
    id: '00Rcs',
    fen: '3k4/ppp2p1r/4p2P/5n2/3Pp1N1/2P2K2/P1P3P1/7R w - - 0 30',
    moves: 'f3e4 f5g3 e4f4 g3h1'.split(' '),
    rating: 869,
    rating_deviation: 77,
    popularity: 95,
    nb_plays: 2170,
    themes: ['crushing', 'endgame', 'fork', 'short'],
    game_url: 'lichess.org/game/J12UnEgz#65',
    opening_tags: [],
    source: 'local',
  },
  {
    id: '050MU',
    fen: 'r3kb1r/ppp2p2/2p3p1/3PPq1p/2B5/2N1Q3/PPP2PPP/2KR4 w kq - 0 15',
    moves: 'd5c6 f8h6 e3h6 h8h6'.split(' '),
    rating: 1235,
    rating_deviation: 84,
    popularity: 92,
    nb_plays: 3189,
    themes: ['crushing', 'master', 'middlegame', 'pin', 'short'],
    game_url: 'lichess.org/game/SIA7DMyn#29',
    opening_tags: ['Russian_Game'],
    source: 'local',
  },
  {
    id: '00t3g',
    fen: 'r2q1rk1/pp1n3p/2p3pQ/5Nb1/2P1p3/1P2P1P1/PB3PBP/R2R2K1 b - - 0 19',
    moves: 'g5h6 f5h6'.split(' '),
    rating: 837,
    rating_deviation: 92,
    popularity: 93,
    nb_plays: 1460,
    themes: ['kingsideAttack', 'master', 'mate', 'mateIn1', 'middlegame', 'oneMove'],
    game_url: 'lichess.org/game/cnDFUHV0/black#38',
    opening_tags: [],
    source: 'local',
  },
  {
    id: '007mr',
    fen: '5k2/p2r3p/1p4pP/3r1q2/3Rp3/2P5/PP3PQ1/K3R3 w - - 0 33',
    moves: 'd4e4 d5d1 e1d1 d7d1'.split(' '),
    rating: 623,
    rating_deviation: 77,
    popularity: 100,
    nb_plays: 2170,
    themes: ['backRankMate', 'endgame', 'mate', 'mateIn2', 'short'],
    game_url: 'lichess.org/game/J12UnEgz#65',
    opening_tags: [],
    source: 'local',
  },
  {
    id: '00OR6',
    fen: '2r4k/5Q1p/p7/1pq5/4p2N/2P3bP/PP4P1/4R2K b - - 0 34',
    moves: 'g3e1 f7f6 h8g8 h4f5 c5f5 f6f5'.split(' '),
    rating: 2281,
    rating_deviation: 79,
    popularity: 81,
    nb_plays: 1210,
    themes: ['advantage', 'endgame', 'long', 'quietMove'],
    game_url: 'lichess.org/game/kMLJ7GPV/black#68',
    opening_tags: [],
    source: 'local',
  },
  {
    id: 'endgame-kqk',
    fen: '8/8/p7/8/8/6K1/4Q3/7k b - - 0 1',
    moves: 'a6a5 e2g2'.split(' '),
    rating: 1400,
    rating_deviation: 60,
    popularity: 99,
    nb_plays: 12000,
    themes: ['endgame', 'mate', 'mateIn1', 'oneMove', 'backRankMate'],
    game_url: 'lichess.org/training',
    opening_tags: [],
    source: 'local',
    endgame: true,
  },
];

const OPENING_LINES = [
  { prefix: 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d4', eco: 'C50', name: 'Italian Game: Giuoco Pianissimo' },
  { prefix: 'e4 e5 Nf3 Nc6 Bc4', eco: 'C53', name: 'Italian Game: Giuoco Piano' },
  { prefix: 'e4 e5 Nf3 Nc6 Bb5', eco: 'C60', name: 'Ruy Lopez' },
  { prefix: 'e4 e5 Nf3 Nc6 d4', eco: 'C44', name: 'Scotch Game' },
  { prefix: 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6', eco: 'B90', name: 'Sicilian Defense: Najdorf Variation' },
  { prefix: 'e4 c5', eco: 'B20', name: 'Sicilian Defense' },
  { prefix: 'e4 c6', eco: 'B10', name: 'Caro-Kann Defense' },
  { prefix: 'e4 e6', eco: 'C00', name: 'French Defense' },
  { prefix: 'e4 e5', eco: 'C20', name: "King's Pawn Game" },
  { prefix: 'd4 d5 c4 e6', eco: 'D30', name: "Queen's Gambit Declined" },
  { prefix: 'd4 d5 c4', eco: 'D06', name: "Queen's Gambit" },
  { prefix: 'd4 Nf6 c4 g6', eco: 'E60', name: "King's Indian Defense" },
  { prefix: 'd4 Nf6', eco: 'A45', name: 'Indian Game' },
  { prefix: 'e4', eco: 'B00', name: "King's Pawn Opening" },
  { prefix: 'd4', eco: 'A40', name: "Queen's Pawn Opening" },
];

const OPENING_FENS = {
  [START_FEN]: { eco: 'A00', name: 'Starting position', matched: true, source: 'chess-openings-cc0' },
};

const DEMO_ANALYSIS = {
  'demo-italian': {
    evals: [20, 20, 20, 20, 20, 20, 20, 30, 34, 52, 52, 64, 64, 95, 360, 350, 340, 385, 400, 310, 332, 450, 650],
    bookPlies: new Set([1, 2, 3, 4, 5, 6]),
    alternatives: { 14: 'b8c6', 19: 'a2a3', 22: 'f6e5' },
    comments: {
      14: 'Nxe4 drops a piece to the pin on the c-file — Black had to defend the fork square.',
      19: 'Re1 walks into the discovered attack; 19. Nf3 kept the advantage.',
      22: '12... d6 is a mistake: 12... Ne7 held the balance.',
    },
    variations: {
      19: { moves: [{ uci: 'h2h3', san: 'h3' }] },
      22: { moves: [{ uci: 'g8e7', san: 'Ne7' }, { uci: 'f3g5', san: 'Ng5' }] },
    },
  },
};

const DEMO_GAME_FIXTURES = [
  {
    id: 'demo-italian',
    source: 'play',
    headers: {
      Event: 'Tempo study game',
      Site: 'Local LAN',
      Date: '2026.12.29',
      Round: '1',
      White: 'Study profile',
      Black: 'Stockfish 19',
      Result: '1-0',
      TimeControl: '600',
      Opening: 'Italian Game: Giuoco Piano',
      ECO: 'C53',
    },
    san: DEMO_SAN,
    result: '1-0',
    createdOffset: -2 * HOUR,
    analyzed: true,
    accuracy: 85.6,
  },
  {
    id: 'demo-caro-kann',
    source: 'lichess',
    headers: {
      Event: 'Lichess rated blitz',
      Site: 'Lichess',
      Date: '2026.12.27',
      Round: '1',
      White: 'Study profile',
      Black: 'CaroFriend',
      Result: '0-1',
      TimeControl: '300+3',
      Opening: 'Caro-Kann Defense: Advance Variation',
      ECO: 'B12',
    },
    san: 'e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 Be3 cxd4 Nxd4 Nc6 O-O Nge7 c4 Nxd4 Bxd4 Nc6 Be3 Be7'.split(' '),
    result: '0-1',
    createdOffset: -2 * DAY,
    analyzed: false,
  },
  {
    id: 'demo-sicilian',
    source: 'upload',
    headers: {
      Event: 'Club championship',
      Site: 'Local PGN',
      Date: '2026.12.24',
      Round: '4',
      White: 'Alpha',
      Black: 'Beta',
      Result: '1/2-1/2',
      TimeControl: '900+10',
      Opening: 'Sicilian Defense: Najdorf Variation',
      ECO: 'B90',
    },
    san: 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7 Qd2 O-O O-O-O Nbd7'.split(' '),
    result: '1/2-1/2',
    createdOffset: -5 * DAY,
    analyzed: true,
    accuracy: 78.2,
  },
  {
    id: 'demo-chesscom',
    source: 'chesscom',
    headers: {
      Event: 'Chess.com daily',
      Site: 'Chess.com',
      Date: '2026.12.21',
      Round: '1',
      White: 'RivalPlayer',
      Black: 'Study profile',
      Result: '0-1',
      TimeControl: '1800',
      Opening: "Queen's Gambit Declined",
      ECO: 'D30',
    },
    san: 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4 b6'.split(' '),
    result: '0-1',
    createdOffset: -9 * DAY,
    analyzed: false,
  },
];

const OPENING_MOVES_EXPLORER = {
  white: 3420000,
  draws: 1100000,
  black: 980000,
  moves: [
    { uci: 'f1c4', san: 'Bc4', averageRating: 2460, white: 1250000, draws: 430000, black: 360000, opening: { eco: 'C53', name: 'Italian Game: Giuoco Piano' } },
    { uci: 'b1c3', san: 'Nc3', averageRating: 2410, white: 610000, draws: 260000, black: 230000, opening: { eco: 'C44', name: 'Four Knights Game' } },
    { uci: 'd2d4', san: 'd4', averageRating: 2430, white: 520000, draws: 210000, black: 190000, opening: { eco: 'C44', name: 'Scotch Game' } },
    { uci: 'f1b5', san: 'Bb5', averageRating: 2470, white: 480000, draws: 220000, black: 150000, opening: { eco: 'C60', name: 'Ruy Lopez' } },
  ],
};

function buildGame(fixture, now, index) {
  const chess = new Chess();
  const moves = [];
  let initialFen = chess.fen();
  for (let i = 0; i < fixture.san.length; i += 1) {
    const before = chess.fen();
    let move;
    try {
      move = chess.move(fixture.san[i]);
    } catch {
      move = null;
    }
    if (!move) break;
    moves.push({
      ply: i + 1,
      uci: moveToUci(move),
      san: move.san,
      fen_before: before,
      fen_after: chess.fen(),
      clock_ms: null,
      eval_cp: null,
      eval_mate: null,
      bestmove_uci: null,
      classification: null,
      cp_loss: null,
    });
  }
  const analysis = DEMO_ANALYSIS[fixture.id];
  if (analysis) {
    initialFen = new Chess().fen();
    for (const move of moves) {
      const before = analysis.evals[move.ply - 1];
      const after = analysis.evals[move.ply];
      move.eval_cp = after;
      const moverWhite = move.ply % 2 === 1;
      const cpLoss = Math.max(0, moverWhite ? before - after : after - before);
      move.cp_loss = cpLoss;
      const isBook = analysis.bookPlies.has(move.ply);
      let cls;
      if (isBook) cls = 'book';
      else if (cpLoss === 0) cls = 'best';
      else cls = classFromCpLoss(cpLoss);
      move.classification = cls;
      move.bestmove_uci = analysis.alternatives[move.ply] || move.uci;
      if (!isBook && cpLoss > 0) move.bestmove_uci = analysis.alternatives[move.ply] || move.uci;
    }
  }
  const pgnBody = moves.length ? chess.pgn({ maxWidth: 80 }) : '';
  const headerLines = Object.entries(fixture.headers).map(([k, v]) => `[${k} "${v}"]`).join('\n');
  const pgn = `${headerLines}\n\n${pgnBody}\n`;
  return {
    id: fixture.id,
    sha256: hashText(pgn),
    source: fixture.source,
    source_url: fixture.source === 'lichess' ? 'lichess.org/' : null,
    white: fixture.headers.White,
    black: fixture.headers.Black,
    result: fixture.result,
    played_at: fixture.headers.Date,
    time_control: fixture.headers.TimeControl,
    opening_eco: fixture.headers.ECO,
    opening_name: fixture.headers.Opening,
    final_fen: chess.fen(),
    analyzed: Boolean(fixture.analyzed),
    created_at: dateAt(now, fixture.createdOffset ?? -(index + 1) * DAY),
    moves_count: moves.length,
    headers: { ...fixture.headers },
    pgn,
    moves,
    accuracy: fixture.accuracy ?? null,
    annotations: [],
  };
}

/* ------------------------------------------------------------------ mock backend */

export function createMockBackend(options = {}) {
  const now = options.now ?? Date.now();
  const flags = {
    empty: Boolean(options.empty),
    offline: Boolean(options.offline),
    slowImport: Boolean(options.slowImport),
    analysisRunning: Boolean(options.analysisRunning),
  };
  let seq = 100;
  let userRating = 1245;
  let currentPuzzleId = null;
  let lastRatingDelta = 0;
  let importedCount = 0;
  let annSeq = 1;
  let importController = null;
  const importHistory = [
    { id: 1, source: 'lichess', detail: 'Study profile · 12 games', status: 'completed', created_at: dateAt(now, -6 * HOUR), finished_at: dateAt(now, -6 * HOUR + 4000) },
    { id: 2, source: 'pgn', detail: 'club-championship.pgn · 8 games', status: 'completed', created_at: dateAt(now, -5 * DAY), finished_at: dateAt(now, -5 * DAY + 2000) },
  ];

  const games = flags.empty ? [] : DEMO_GAME_FIXTURES.map((fixture, index) => buildGame(fixture, now, index));
  const defaultAnnotations = new Map();
  if (!flags.empty) {
    const demo = games.find((g) => g.id === 'demo-italian');
    const analysis = DEMO_ANALYSIS['demo-italian'];
    if (demo) {
      const annotations = [];
      for (const [plyStr, comment] of Object.entries(analysis.comments)) {
        const ply = Number(plyStr);
        const move = demo.moves[ply - 1];
        const variation = analysis.variations[ply] ? { moves: analysis.variations[ply].moves.map((m) => ({ ...m })) } : null;
        annotations.push({
          id: annSeq++,
          game_id: demo.id,
          ply,
          comment,
          nags: [],
          variations: variation ? [variation] : [],
          created_at: dateAt(now, -HOUR),
          updated_at: dateAt(now, -HOUR),
          move_san: move?.san || '',
        });
      }
      demo.annotations = annotations;
      for (const ann of annotations) defaultAnnotations.set(`${demo.id}:${ann.ply}`, clone(ann));
    }
  }
  const annotations = new Map(); // `${gameId}:${ply}` -> annotation

  const settings = {
    theme: 'system',
    accent: 'teal',
    boardTheme: 'midnight',
    coordinates: true,
    animateMoves: true,
    confirmResign: true,
    use3d: false,
    pieceScale: 92,
    highlightLegal: true,
    evalBar: true,
    coachHints: true,
    autoAnalyze: true,
    defaultLevel: { mode: 'skill', value: 8 },
    defaultTimeControl: '10+0',
    reducedMotion: false,
    colorblindCues: false,
    largeText: false,
    focusRings: true,
    sound: false,
  };
  const profile = {
    id: 1,
    display_name: 'Study profile',
    puzzle_rating: userRating,
    engine_tier: 'club',
    settings: { ...settings },
    created_at: dateAt(now, -30 * DAY),
  };

  const repertoireSeed = flags.empty
    ? []
    : [
      {
        id: 1,
        color: 'white',
        eco: 'C53',
        name: 'Italian Game',
        moves_uci: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'f8c5', 'c2c3', 'g8f6', 'd2d4', 'e5d4', 'c3d4', 'f8b4'],
        notes: 'Develop quickly, castle short and keep the centre tension. Watch for ...Nxe4 tricks.',
        created_at: dateAt(now, -20 * DAY),
        updated_at: dateAt(now, -DAY),
      },
      {
        id: 2,
        color: 'black',
        eco: 'B20',
        name: 'Sicilian Defense',
        moves_uci: ['e2e4', 'c7c5', 'g1f3', 'd7d6', 'd2d4', 'c5d4', 'f3d4', 'g8f6', 'b1c3', 'a7a6'],
        notes: 'Aim for ...d6/...e5 and pressure the d4 knight.',
        created_at: dateAt(now, -14 * DAY),
        updated_at: dateAt(now, -2 * DAY),
      },
      {
        id: 3,
        color: 'black',
        eco: 'B10',
        name: 'Caro-Kann Defense',
        moves_uci: ['e2e4', 'c7c6', 'd2d4', 'd7d5', 'b1c3', 'd5e4', 'c3e4', 'c8f5'],
        notes: 'Trade the light-squared bishop and play ...Nd7 without hurrying.',
        created_at: dateAt(now, -10 * DAY),
        updated_at: dateAt(now, -3 * DAY),
      },
    ];

  const repertoires = repertoireSeed.map((r) => ({ ...r, cards: [] }));
  let cardSeq = 1;
  const dueAtFor = (index, repIndex) => {
    if (repIndex === 0) return dateAt(now, -HOUR);
    if (repIndex === 1) return index < 6 ? dateAt(now, -index * 60000) : dateAt(now, 3 * DAY + index * HOUR);
    return index < 2 ? dateAt(now, -index * 60000) : dateAt(now, 4 * DAY + index * HOUR);
  };
  for (let ri = 0; ri < repertoires.length; ri += 1) {
    const rep = repertoires[ri];
    const { san, fens } = sanListFromUci(START_FEN, rep.moves_uci);
    rep.moves_san = san;
    for (let i = 0; i < rep.moves_uci.length; i += 1) {
      const card = {
        id: cardSeq++,
        repertoire_id: rep.id,
        ply_index: i,
        fen: fens[i],
        expected_uci: rep.moves_uci[i],
        expected_san: san[i] || '',
        interval_min: (i % 4 + 1) * 1440,
        ease: 2.5,
        due_at: dueAtFor(i, ri),
        reviews: ri === 0 ? 2 + (i % 3) : i % 2,
        lapses: i % 3 === 0 ? 1 : 0,
        last_grade: i % 2 ? 'good' : 'again',
      };
      rep.cards.push(card);
    }
  }
  const reviews = [];

  function findGame(id) {
    const game = games.find((g) => g.id === id);
    if (!game) throw new MockError(404, 'game_not_found', `game not found: ${id}`);
    return game;
  }

  function findRepertoire(id) {
    const rep = repertoires.find((r) => String(r.id) === String(id));
    if (!rep) throw new MockError(404, 'repertoire_not_found', `repertoire not found: ${id}`);
    return rep;
  }

  function repSummary(rep) {
    const due = rep.cards.filter((c) => Date.parse(c.due_at) <= now).length;
    const reviewsCount = rep.cards.reduce((n, c) => n + (c.reviews || 0), 0);
    const lapses = rep.cards.reduce((n, c) => n + (c.lapses || 0), 0);
    return {
      id: rep.id,
      color: rep.color,
      eco: rep.eco,
      name: rep.name,
      moves_uci: [...rep.moves_uci],
      moves_san: [...(rep.moves_san || [])],
      notes: rep.notes || '',
      card_count: rep.cards.length,
      due_count: due,
      reviews: reviewsCount,
      lapses,
      retention: reviewsCount ? Math.max(0.4, Math.min(0.98, 1 - lapses / (reviewsCount + 4))) : 0.82,
      created_at: rep.created_at,
      updated_at: rep.updated_at,
    };
  }

  function allCardsWithRepertoire() {
    return repertoires.flatMap((rep) => rep.cards.map((card) => ({ ...card, repertoire_name: rep.name, color: rep.color })));
  }

  function statsPayload() {
    const cards = allCardsWithRepertoire();
    const dueCards = cards.filter((c) => Date.parse(c.due_at) <= now);
    const learned = cards.filter((c) => c.reviews > 0 || Date.parse(c.due_at) > now);
    const reviewsCount = reviews.length + cards.reduce((n, c) => n + (c.reviews || 0), 0);
    const lapses = cards.reduce((n, c) => n + (c.lapses || 0), 0);
    const retention = reviewsCount ? Math.max(0.4, Math.min(0.98, 1 - lapses / (reviewsCount + 6))) : 0;
    return {
      total_cards: cards.length,
      due_cards: dueCards.length,
      learned_cards: learned.length,
      learned_ratio: cards.length ? Math.round((learned.length / cards.length) * 100) / 100 : 0,
      reviews: reviewsCount,
      retention: Math.round(retention * 100) / 100,
      avg_moves_kept: cards.length ? Math.round((cards.reduce((n, c) => n + Math.max(1, Math.min(6, c.reviews + 1)), 0) / cards.length) * 10) / 10 : 0,
      grades: { again: 6, hard: 4, good: 28, easy: 12 },
      intervals: { again: 1, hard: 6, good: 4320, easy: 10080 },
    };
  }

  function progressPayload() {
    const today = localDate(now);
    const gamesRecent = games.slice(0, 4).map((g) => ({
      id: g.id,
      white: g.white,
      black: g.black,
      result: g.result,
      opening: g.opening_name,
      eco: g.opening_eco,
      source: g.source,
      analyzed: g.analyzed,
      accuracy: g.accuracy ?? null,
      created_at: g.created_at,
      played_at: g.played_at,
    }));
    const days = [];
    const start = now - 83 * DAY;
    for (let i = 0; i < 84; i += 1) {
      const date = localDate(start + i * DAY);
      const weekday = new Date(start + i * DAY).getUTCDay();
      const count = flags.empty ? 0 : (i % 7 === 2 || i % 11 === 5 ? 2 : i % 5 === 1 && weekday !== 0 ? 1 : 0);
      if (date === today && !flags.empty) days[days.length - 1].count = 3;
      days.push({
        date,
        count: date === today && !flags.empty ? 3 : count,
        level: Math.min(4, date === today && !flags.empty ? 3 : count),
      });
    }
    const activeDays = days.filter((d) => d.count > 0).length;
    const totalActivity = days.reduce((n, d) => n + d.count, 0);
    const heatmap = {
      weeks: 12,
      start: localDate(start),
      end: today,
      days,
      active_days: activeDays,
      total_activity: totalActivity,
      text: `${activeDays} active days in the last 12 weeks · ${totalActivity} sessions`,
    };
    if (flags.empty) {
      return {
        generated_at: dateAt(now, 0),
        timezone_offset_minutes: 0,
        empty: true,
        puzzle: { rating: 1200, delta_7d: 0, sparkline: [], attempts: 0, solved: 0, accuracy: null },
        streak: { current_days: 0, longest_days: 0, last_active_date: null },
        weekly_goal: { target_days: 5, completed_days: 0, ratio: 0, met: false, week_start: localDate(now - 3 * DAY), week_end: localDate(now + 3 * DAY), unit: 'days' },
        plan: [],
        recent_games: [],
        focus: [],
        heatmap,
        stats: { games: { total: 0, analyzed: 0 }, puzzles: { attempts: 0, solved: 0, accuracy: null }, analysis: { games_analyzed: 0, reports: 0, accuracy_trend: [], average_accuracy: null }, openings: { repertoires: 0, cards: 0, due: 0, reviews: 0, retention: 0 } },
      };
    }
    const sparkline = [];
    for (let i = 13; i >= 0; i -= 1) {
      sparkline.push({ date: localDate(now - i * DAY), rating: Math.round(userRating - 18 + Math.sin(i * 0.9) * 14 + (13 - i) * 1.3) });
    }
    sparkline[sparkline.length - 1].rating = userRating;
    const totalGames = games.length;
    const analyzedGames = games.filter((g) => g.analyzed);
    const avgAcc = analyzedGames.length
      ? Math.round((analyzedGames.reduce((n, g) => n + (g.accuracy || 80), 0) / analyzedGames.length) * 10) / 10
      : null;
    const repStats = statsPayload();
    return {
      generated_at: dateAt(now, 0),
      timezone_offset_minutes: 0,
      empty: false,
      puzzle: { rating: userRating, delta_7d: 18 + lastRatingDelta, sparkline, attempts: 42, solved: 34, accuracy: 81 },
      streak: { current_days: 4, longest_days: 9, last_active_date: today },
      weekly_goal: { target_days: 5, completed_days: 3, ratio: 0.6, met: false, week_start: localDate(now - 2 * DAY), week_end: localDate(now + 4 * DAY), unit: 'days' },
      plan: [
        { id: 'daily-puzzle', due: true, count: 1, href: '#/puzzles' },
        { id: 'opening-drill', due: true, count: repStats.due_cards, href: '#/openings' },
        { id: 'review-last-game', due: true, count: 2, href: '#/analyze/demo-italian' },
        { id: 'endgame-practice', due: true, count: 3, href: '#/puzzles?mode=endgames' },
      ],
      recent_games: gamesRecent,
      focus: [
        { key: 'tactics', label: 'Tactics', value: 34, max: 50, ratio: 0.68 },
        { key: 'openings', label: 'Openings due', value: repStats.due_cards, max: Math.max(20, repStats.total_cards), ratio: 0.7 },
        { key: 'endgames', label: 'Endgames', value: 6, max: 10, ratio: 0.6 },
        { key: 'calculation', label: 'Calculation', value: 8, max: 12, ratio: 0.67 },
      ],
      heatmap,
      stats: {
        games: { total: totalGames, analyzed: analyzedGames.length, wins: games.filter((g) => g.result === '1-0').length },
        puzzles: { attempts: 42, solved: 34, accuracy: 81, rating: userRating },
        analysis: { games_analyzed: analyzedGames.length, reports: analyzedGames.length, accuracy_trend: [78.2, avgAcc || 85.6], average_accuracy: avgAcc },
        openings: { repertoires: repertoires.length, cards: repStats.total_cards, due: repStats.due_cards, reviews: repStats.reviews, retention: repStats.retention },
      },
    };
  }

  /* ---------------------------------------------------------------- analysis */

  function classifyMoveList(moves, initialEval = 20) {
    const out = [];
    let prevEval = Number(initialEval) || 20;
    const counts = Object.fromEntries(CLASS_ORDER.map((k) => [k, 0]));
    let whiteSum = 0;
    let blackSum = 0;
    let whiteCount = 0;
    let blackCount = 0;
    for (let i = 0; i < moves.length; i += 1) {
      const item = moves[i];
      const ply = item.ply ?? i + 1;
      const mover = item.mover || (ply % 2 === 1 ? 'white' : 'black');
      let after;
      if (item.eval_after && typeof item.eval_after === 'object') {
        after = item.eval_after.mate != null ? (item.eval_after.mate > 0 ? 10000 - Math.abs(item.eval_after.mate) * 10 : -10000 + Math.abs(item.eval_after.mate) * 10) : (item.eval_after.cp || 0);
      } else if (item.eval_after != null) {
        after = Number(item.eval_after);
      } else if (item.eval_mate != null) {
        after = item.eval_mate > 0 ? 10000 - Math.abs(item.eval_mate) * 10 : -10000 + Math.abs(item.eval_mate) * 10;
      } else if (item.eval_cp != null) {
        after = Number(item.eval_cp);
      } else {
        after = prevEval;
      }
      let before;
      if (item.eval_before && typeof item.eval_before === 'object') {
        before = item.eval_before.mate != null ? (item.eval_before.mate > 0 ? 10000 - Math.abs(item.eval_before.mate) * 10 : -10000 + Math.abs(item.eval_before.mate) * 10) : (item.eval_before.cp || 0);
      } else if (item.eval_before != null) {
        before = Number(item.eval_before);
      } else {
        before = prevEval;
      }
      const whiteMover = mover === 'white' || mover === 'w';
      const cpLoss = Math.max(0, whiteMover ? before - after : after - before);
      const theta = 0.00368208;
      const pBefore = 1 / (1 + Math.exp(-theta * (whiteMover ? Math.max(-20000, Math.min(20000, before)) : -Math.max(-20000, Math.min(20000, before)))));
      const pAfter = 1 / (1 + Math.exp(-theta * (whiteMover ? Math.max(-20000, Math.min(20000, after)) : -Math.max(-20000, Math.min(20000, after)))));
      const winProbLoss = Math.max(0, pBefore - pAfter);
      const isBook = Boolean(item.is_book);
      const bestUci = item.best_uci || item.bestmove_uci || item.best_uci || null;
      const playedUci = item.uci || item.played_uci || '';
      let cls;
      if (isBook) cls = 'book';
      else if (bestUci && playedUci && bestUci.toLowerCase() === playedUci.toLowerCase()) cls = 'best';
      else cls = classFromCpLoss(cpLoss);
      counts[cls] += 1;
      const accuracy = moveAccuracy(winProbLoss * 100);
      if (whiteMover) {
        whiteSum += accuracy;
        whiteCount += 1;
      } else {
        blackSum += accuracy;
        blackCount += 1;
      }
      const info = classificationInfo(cls);
      out.push({
        ply,
        classification: cls,
        label: info.label,
        glyph: info.glyph,
        color: info.color,
        cp_loss: cpLoss,
        win_prob_loss: Math.round(winProbLoss * 1000) / 1000,
        accuracy,
        mover,
        played_uci: playedUci,
        best_uci: bestUci,
        is_book: isBook,
        eval_before: before,
        eval_after: after,
      });
      prevEval = after;
    }
    const white = whiteCount ? Math.round((whiteSum / whiteCount) * 10) / 10 : 0;
    const black = blackCount ? Math.round((blackSum / blackCount) * 10) / 10 : 0;
    const overall = out.length ? Math.round(((whiteSum + blackSum) / out.length) * 10) / 10 : 0;
    return {
      moves: out,
      accuracy: { white, black, overall },
      counts,
      moves_classified: out.length,
      moves_total: moves.length,
    };
  }

  function analysisLines(fen, cp = 0, mate = null) {
    let chess;
    try {
      chess = new Chess(fen);
    } catch {
      return [];
    }
    const whiteTurn = chess.turn() === 'w';
    const legal = chess.moves({ verbose: true });
    const scored = legal.map((move) => {
      let score = 0;
      if (move.captures || move.capture) score += 30;
      if (move.san.includes('+')) score += 25;
      if (move.san.includes('#')) score += 100;
      if (move.promotion) score += 60;
      const center = ['d4', 'd5', 'e4', 'e5'].includes(move.to);
      if (center) score += 10;
      return { move, score };
    }).sort((a, b) => b.score - a.score);
    const lines = [];
    for (let i = 0; i < Math.min(3, scored.length); i += 1) {
      const first = scored[i].move;
      const probe = new Chess(fen);
      const pv = [first.san];
      probe.move({ from: first.from, to: first.to, promotion: first.promotion });
      for (let k = 0; k < 3; k += 1) {
        const next = probe.moves({ verbose: true }).sort((a, b) => (b.san.includes('+') ? 1 : 0) - (a.san.includes('+') ? 1 : 0) || (b.capture ? 1 : 0) - (a.capture ? 1 : 0))[0];
        if (!next) break;
        pv.push(next.san);
        probe.move({ from: next.from, to: next.to, promotion: next.promotion });
      }
      const sign = whiteTurn ? 1 : -1;
      const baseCp = mate != null ? (mate > 0 ? 800 : -800) : Number(cp) || 0;
      const lineCp = Math.max(-1200, Math.min(1200, baseCp - sign * i * 45));
      const winProb = 1 / (1 + Math.exp(-0.00368208 * (whiteTurn ? lineCp : -lineCp)));
      const drawShare = 0.28 * (1 - Math.abs(2 * winProb - 1) * 0.6);
      const win = Math.round((1 - drawShare) * winProb * 100);
      const loss = Math.round((1 - drawShare) * (1 - winProb) * 100);
      const draws = Math.max(0, 100 - win - loss);
      lines.push({
        rank: i + 1,
        eval: mate != null && i === 0 ? { mate } : { cp: lineCp },
        uci: moveToUci(first),
        san: first.san,
        pv: pv.join(' '),
        depth: 22 - i * 2,
        maxDepth: 24,
        multipv: 3,
        wdl: { win, draws, loss },
        label: i === 0 ? 'Top line' : `MultiPV ${i + 1}`,
      });
    }
    return lines;
  }

  /* ---------------------------------------------------------------- games API */

  function listGames(query = {}) {
    const limit = Math.max(1, Math.min(200, Number(query.limit) || 50));
    const offset = Math.max(0, Number(query.offset) || 0);
    let list = [...games].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    if (query.source) list = list.filter((g) => g.source === query.source);
    if (query.result) list = list.filter((g) => g.result === query.result);
    const total = list.length;
    const page = list.slice(offset, offset + limit).map((g) => {
      const { moves, headers, pgn, annotations: _ann, accuracy, ...rest } = g;
      return { ...rest, moves_count: moves.length || rest.moves_count };
    });
    return { games: page, total, limit, offset };
  }

  function getGame(id) {
    const game = findGame(id);
    const list = [];
    for (const [key, ann] of annotations) {
      if (key.startsWith(`${id}:`)) list.push(clone(ann));
    }
    const base = game.annotations.filter((a) => !list.some((x) => x.ply === a.ply));
    return clone({ ...game, annotations: [...base, ...list].sort((a, b) => a.ply - b.ply) });
  }

  function deleteGame(id) {
    const idx = games.findIndex((g) => g.id === id);
    if (idx < 0) throw new MockError(404, 'game_not_found', `game not found: ${id}`);
    games.splice(idx, 1);
    for (const key of [...annotations.keys()]) if (key.startsWith(`${id}:`)) annotations.delete(key);
    return { deleted: true, game_id: id };
  }

  function importPgn({ pgn, source = 'upload' } = {}) {
    const text = String(pgn || '').trim();
    if (!text) throw new MockError(400, 'invalid_request', 'pgn must be a non-empty string');
    const chunks = text.split(/\n\s*\n(?=\[)/).map((c) => c.trim()).filter((c) => c.includes('[Event') || /\d+\.\s/.test(c));
    if (!chunks.length) throw new MockError(400, 'invalid_pgn', 'no games found in PGN');
    const imported = [];
    const errors = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      try {
        const chess = new Chess();
        chess.loadPgn(chunk);
        const headers = chess.header();
        const history = chess.history({ verbose: true });
        if (!history.length) throw new Error('no moves');
        const sha = hashText(chunk);
        const existing = games.find((g) => g.sha256 === sha);
        if (existing) {
          imported.push({ game_id: existing.id, headers: existing.headers, result: existing.result, moves_count: existing.moves.length, final_fen: existing.final_fen, source: existing.source, sha256: sha, duplicate: true });
          continue;
        }
        const id = `import-${++seq}`;
        const replayer = new Chess();
        const moves = history.map((move, index) => {
          const before = replayer.fen();
          const applied = replayer.move({ from: move.from, to: move.to, promotion: move.promotion });
          return { ply: index + 1, uci: moveToUci(move), san: applied.san, fen_before: before, fen_after: replayer.fen(), clock_ms: null, eval_cp: null, eval_mate: null, bestmove_uci: null, classification: null, cp_loss: null };
        });
        const result = headers.Result || '*';
        const opening = lookupOpeningByPlay(moves.map((m) => m.san));
        const game = {
          id,
          sha256: sha,
          source: source === 'pgn' ? 'upload' : source,
          source_url: null,
          white: headers.White || 'Unknown',
          black: headers.Black || 'Unknown',
          result,
          played_at: headers.Date || null,
          time_control: headers.TimeControl || null,
          opening_eco: opening?.eco || headers.ECO || null,
          opening_name: opening?.name || headers.Opening || null,
          final_fen: replayer.fen(),
          analyzed: false,
          created_at: dateAt(now, 0),
          moves_count: moves.length,
          headers,
          pgn: chunk,
          moves,
          accuracy: null,
          annotations: [],
        };
        games.unshift(game);
        imported.push({ game_id: id, headers, result, moves_count: moves.length, final_fen: game.final_fen, source: game.source, sha256: sha, duplicate: false, ...(opening ? { opening: { eco: opening.eco, name: opening.name } } : {}) });
      } catch (error) {
        errors.push({ index: i, message: `Game ${i + 1}: ${error.message || 'could not be parsed'}` });
      }
    }
    return { imported, errors };
  }

  function checkSignal(signal) {
    if (signal?.aborted) {
      const err = new MockError(499, 'cancelled', 'Import cancelled');
      err.name = 'AbortError';
      throw err;
    }
  }

  async function importLichess(body = {}, opts = {}) {
    const { username, max = 20 } = body;
    if (!username || !String(username).trim()) throw new MockError(400, 'invalid_request', 'username is required');
    if (flags.offline) return { job_id: `job-${++seq}`, status: 'completed', source: 'lichess', username, imported: [], errors: [{ index: 0, message: 'Offline — no network connection' }], fetched_games: 0, stale: true, fromCache: false, fetchedAt: null, attribution: 'Lichess open API' };
    if (opts.onProgress) opts.onProgress({ stage: `Contacting Lichess for ${username}`, pct: 20 });
    if (flags.slowImport || opts.slow) {
      await new Promise((resolve, reject) => {
        const signal = opts.signal;
        let timer = null;
        let interval = null;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          if (interval) clearInterval(interval);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          cleanup();
          reject(Object.assign(new MockError(499, 'cancelled', 'Import cancelled'), { name: 'AbortError' }));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        let tick = 0;
        interval = setInterval(() => {
          tick += 1;
          if (opts.onProgress) opts.onProgress({ stage: `Fetching games from Lichess (${Math.min(max, tick * 3)} of ${max})`, pct: Math.min(90, 20 + tick * 12) });
        }, 350);
        timer = setTimeout(() => {
          cleanup();
          resolve();
        }, 30000);
      });
    }
    checkSignal(opts.signal);
    if (opts.onProgress) opts.onProgress({ stage: 'Parsing and de-duplicating games', pct: 75 });
    const fixtures = DEMO_GAME_FIXTURES.slice(1, 3);
    const imported = [];
    for (const fixture of fixtures) {
      const built = buildGame({ ...fixture, id: `lichess-${++seq}`, source: 'lichess' }, now, 1);
      games.unshift(built);
      imported.push({
        game_id: built.id,
        headers: built.headers,
        result: built.result,
        moves_count: built.moves.length,
        final_fen: built.final_fen,
        source: 'lichess',
        sha256: built.sha256,
        duplicate: false,
      });
    }
    importedCount += imported.length;
    importHistory.unshift({ id: ++seq, source: 'lichess', detail: `${username} · ${imported.length} games`, status: 'completed', created_at: dateAt(now, 0), finished_at: dateAt(now, 0) });
    if (opts.onProgress) opts.onProgress({ stage: 'Import complete', pct: 100 });
    return { job_id: `job-${seq}`, status: 'completed', source: 'lichess', username, imported, errors: [], fetched_games: imported.length + 1, stale: false, fromCache: false, fetchedAt: dateAt(now, 0), attribution: 'Lichess open API' };
  }

  async function importChesscom(body = {}, opts = {}) {
    const { username, months = 1 } = body;
    if (!username || !String(username).trim()) throw new MockError(400, 'invalid_request', 'username is required');
    checkSignal(opts.signal);
    if (flags.offline) return { job_id: `job-${++seq}`, status: 'completed', source: 'chesscom', username, archives: [], imported: [], errors: [{ index: 0, message: 'Offline — no network connection' }], fetched_games: 0, stale: true, fromCache: false, fetchedAt: null, not_affiliated: 'Tempo is not affiliated with Chess.com.' };
    const fixture = buildGame({ ...DEMO_GAME_FIXTURES[3], id: `chesscom-${++seq}`, source: 'chesscom' }, now, 3);
    games.unshift(fixture);
    importedCount += 1;
    importHistory.unshift({ id: ++seq, source: 'chesscom', detail: `${username} · 1 game · ${months} month${months === 1 ? '' : 's'}`, status: 'completed', created_at: dateAt(now, 0), finished_at: dateAt(now, 0) });
    return { job_id: `job-${seq}`, status: 'completed', source: 'chesscom', username, archives: [dateAt(now, -DAY).slice(0, 7)], imported: [{ game_id: fixture.id, headers: fixture.headers, result: fixture.result, moves_count: fixture.moves.length, final_fen: fixture.final_fen, source: 'chesscom', sha256: fixture.sha256, duplicate: false }], errors: [], fetched_games: 1, stale: false, fromCache: false, fetchedAt: dateAt(now, 0), not_affiliated: 'Tempo is not affiliated with Chess.com.' };
  }

  function importJobs() {
    return { jobs: importHistory.map((j) => clone(j)) };
  }

  function getAnnotations(gameId) {
    findGame(gameId);
    const list = [];
    for (const [key, ann] of annotations) {
      if (key.startsWith(`${gameId}:`)) list.push(clone(ann));
    }
    const game = findGame(gameId);
    for (const ann of game.annotations) {
      if (!list.some((a) => a.ply === ann.ply)) list.push(clone(ann));
    }
    return { game_id: gameId, annotations: list.sort((a, b) => a.ply - b.ply) };
  }

  function findAnnotationSource(gameId, ply) {
    const game = findGame(gameId);
    const key = `${gameId}:${ply}`;
    if (annotations.has(key)) return { key, ann: annotations.get(key), game };
    const seeded = game.annotations.find((a) => a.ply === ply);
    return { key, ann: seeded ? clone(seeded) : null, game };
  }

  function putAnnotation(gameId, ply, patch = {}) {
    const game = findGame(gameId);
    const { key, ann } = findAnnotationSource(gameId, Number(ply));
    const next = ann ? clone(ann) : { id: annSeq++, game_id: gameId, ply: Number(ply), comment: '', nags: [], variations: [], created_at: dateAt(now, 0), move_san: game.moves[Number(ply) - 1]?.san || '' };
    if ('comment' in patch) next.comment = String(patch.comment || '');
    if ('nags' in patch) next.nags = Array.isArray(patch.nags) ? patch.nags : [];
    if ('variations' in patch) next.variations = Array.isArray(patch.variations) ? clone(patch.variations) : [];
    next.updated_at = dateAt(now, 0);
    if (!next.comment && !next.nags.length && !next.variations.length) {
      annotations.delete(key);
      game.annotations = game.annotations.filter((a) => a.ply !== Number(ply));
      return { deleted: true, game_id: gameId, ply: Number(ply) };
    }
    annotations.set(key, next);
    game.annotations = game.annotations.filter((a) => a.ply !== Number(ply)).concat(clone(next));
    return clone(next);
  }

  function deleteAnnotation(gameId, ply) {
    const game = findGame(gameId);
    annotations.delete(`${gameId}:${ply}`);
    const before = game.annotations.length;
    game.annotations = game.annotations.filter((a) => a.ply !== Number(ply));
    if (before === game.annotations.length && !annotations.has(`${gameId}:${ply}`)) {
      // Deleting an absent annotation still succeeds for idempotent UI flows.
    }
    return { deleted: true, game_id: gameId, ply: Number(ply) };
  }

  function variationFromMoves(game, ply, movesInput = []) {
    const prevMove = game.moves[ply - 2];
    const startFen = prevMove ? prevMove.fen_after : new Chess().fen();
    const chess = new Chess(startFen);
    const moves = [];
    for (const raw of movesInput) {
      const uci = typeof raw === 'string' && /^[a-h][1-8][a-h][1-8]/.test(raw) ? raw : null;
      const candidate = uci ? { from: uci.slice(0, 2), to: uci.slice(2, 4), ...(uci[4] ? { promotion: uci[4] } : {}) } : raw;
      let applied;
      try {
        applied = chess.move(candidate);
      } catch {
        throw new MockError(400, 'illegal_move', `illegal variation move: ${typeof raw === 'string' ? raw : JSON.stringify(raw)}`);
      }
      moves.push({ uci: moveToUci(applied), san: applied.san, comment: '', nags: [], variations: [] });
    }
    return { moves };
  }

  function variations(gameId, body = {}) {
    const game = findGame(gameId);
    const action = body.action;
    const ply = Number(body.ply) || 0;
    if (action === 'add') {
      const { key, ann } = findAnnotationSource(gameId, ply);
      const next = ann ? clone(ann) : { id: annSeq++, game_id: gameId, ply, comment: '', nags: [], variations: [], created_at: dateAt(now, 0), move_san: game.moves[ply - 1]?.san || '' };
      const variation = body.variation?.moves?.length ? clone(body.variation) : variationFromMoves(game, ply, body.moves || []);
      next.variations = [...(next.variations || []), variation];
      next.updated_at = dateAt(now, 0);
      annotations.set(key, next);
      game.annotations = game.annotations.filter((a) => a.ply !== ply).concat(clone(next));
      return { action: 'add', annotation: clone(next) };
    }
    if (action === 'delete') {
      const { key, ann } = findAnnotationSource(gameId, ply);
      if (!ann) throw new MockError(404, 'annotation_not_found', 'annotation not found');
      const next = clone(ann);
      const index = Number(body.index) || 0;
      next.variations = (next.variations || []).filter((_, i) => i !== index);
      annotations.set(key, next);
      game.annotations = game.annotations.filter((a) => a.ply !== ply).concat(clone(next));
      return { action: 'delete', annotation: clone(next) };
    }
    if (action === 'promote') {
      const { key, ann } = findAnnotationSource(gameId, ply);
      if (!ann) throw new MockError(404, 'annotation_not_found', 'annotation not found');
      const index = Number(body.variation_index ?? body.index) || 0;
      const variation = ann.variations?.[index];
      if (!variation) throw new MockError(400, 'invalid_request', 'variation not found');
      const prefixSan = game.moves.slice(0, Math.max(0, ply - 1)).map((m) => m.san);
      const varSan = variation.moves.map((m) => m.san || m.uci);
      const chess = new Chess();
      const newMoves = [];
      for (const san of [...prefixSan, ...varSan]) {
        const before = chess.fen();
        let applied;
        try {
          applied = chess.move(san);
        } catch {
          break;
        }
        newMoves.push({ ply: newMoves.length + 1, uci: moveToUci(applied), san: applied.san, fen_before: before, fen_after: chess.fen(), clock_ms: null, eval_cp: null, eval_mate: null, bestmove_uci: null, classification: null, cp_loss: null });
      }
      game.moves = newMoves;
      game.moves_count = newMoves.length;
      game.final_fen = chess.fen();
      game.pgn = `${Object.entries(game.headers).map(([k, v]) => `[${k} "${v}"]`).join('\n')}\n\n${chess.pgn({ maxWidth: 80 })}\n`;
      annotations.delete(key);
      game.annotations = game.annotations.filter((a) => a.ply !== ply);
      return { action: 'promote', game_id: gameId, promoted_ply: ply, variation_index: index, moves_count: newMoves.length, final_fen: game.final_fen, annotations: getAnnotations(gameId).annotations };
    }
    throw new MockError(400, 'invalid_request', 'action must be add, delete or promote');
  }

  function exportPgn(gameId, format = 'pgn') {
    const game = findGame(gameId);
    const anns = getAnnotations(gameId).annotations;
    const byPly = new Map(anns.map((a) => [a.ply, a]));
    const headerLines = Object.entries(game.headers).map(([k, v]) => `[${k} "${v}"]`).join('\n');
    let body = '';
    const moves = game.moves;
    for (let i = 0; i < moves.length; i += 1) {
      const move = moves[i];
      const number = Math.floor(i / 2) + 1;
      const prefix = i % 2 === 0 ? `${number}. ` : '';
      const ann = byPly.get(move.ply);
      const comment = ann?.comment ? ` {${ann.comment}}` : '';
      const nags = ann?.nags?.length ? ` ${ann.nags.map((n) => `$${n}`).join(' ')}` : '';
      const vars = (ann?.variations || []).map((v) => `(${[prefix, move.san, ' ', v.moves.map((m) => m.san).join(' ')].join('')})`).join(' ');
      body += `${prefix}${move.san}${nags}${comment} ${vars}`.replace(/\s+/g, ' ').trim() + ' ';
    }
    const pgn = `${headerLines}\n\n${body.trim()} ${game.result === '*' ? '*' : game.result}\n`.replace(/ +\n/g, '\n');
    return format === 'json' ? { game_id: gameId, pgn } : pgn;
  }

  /* ---------------------------------------------------------------- analysis API */

  function analysisMoves(body = {}) {
    const game = findGame(body.game_id);
    if (!game.moves.length) throw new MockError(400, 'invalid_request', 'game has no moves to analyse');
    const supplied = body.evaluations || [];
    const evalByPly = new Map(supplied.map((e) => [e.ply, e]));
    const input = game.moves.map((move) => {
      const extra = evalByPly.get(move.ply) || {};
      return {
        ply: move.ply,
        uci: move.uci,
        fen_before: move.fen_before,
        mover: move.ply % 2 === 1 ? 'white' : 'black',
        bestmove_uci: extra.bestmove_uci ?? move.bestmove_uci,
        eval_cp: extra.eval_cp ?? move.eval_cp,
        eval_mate: extra.eval_mate ?? move.eval_mate,
        is_book: Boolean(extra.is_book) || move.classification === 'book',
      };
    });
    const report = classifyMoveList(input, body.initial_eval ?? 20);
    const byPly = new Map(report.moves.map((m) => [m.ply, m]));
    for (const move of game.moves) {
      const cls = byPly.get(move.ply);
      if (cls) {
        move.classification = cls.classification;
        move.cp_loss = cls.cp_loss;
        move.bestmove_uci = move.bestmove_uci || cls.best_uci || move.uci;
      }
    }
    game.analyzed = true;
    game.accuracy = report.accuracy.overall;
    const job = {
      id: `analysis-${++seq}`,
      game_id: game.id,
      status: 'completed',
      params: { max_depth: body.max_depth ?? null, multipv: body.multipv ?? null, moves: input.length },
      progress: { moves_classified: report.moves_classified, accuracy: report.accuracy },
      created_at: dateAt(now, 0),
      finished_at: dateAt(now, 0),
    };
    analysisJobsList.unshift(job);
    return { job_id: job.id, status: 'completed', game_id: game.id, report };
  }

  const analysisJobsList = [];

  function analysisJobs(query = {}) {
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    return { jobs: clone(analysisJobsList.slice(0, limit)) };
  }

  function analysisStatus() {
    return { running: flags.analysisRunning };
  }

  /* ---------------------------------------------------------------- puzzles API */

  function puzzleShape(p, userPlayed = []) {
    const solution = p.moves.slice(1);
    const chess = new Chess(p.fen);
    const position = p.position_fen || (() => {
      applyUci(chess, p.moves[0]);
      return chess.fen();
    })();
    return {
      id: p.id,
      fen: p.fen,
      position_fen: position,
      moves: [...p.moves],
      opponent_first: p.moves[0],
      solution,
      rating: p.rating,
      rating_deviation: p.rating_deviation,
      popularity: p.popularity,
      nb_plays: p.nb_plays,
      themes: [...p.themes],
      game_url: p.game_url,
      opening_tags: [...p.opening_tags],
      source: p.source,
      user_rating: userRating,
      stats: { attempts: 42, solved: 34, accuracy: 81, streak: 4 },
      moves_played: userPlayed,
      ...(p.endgame ? { endgame: true } : {}),
    };
  }

  function puzzlesNext(query = {}) {
    const themes = String(query.themes || '').split(',').map((t) => t.trim()).filter(Boolean);
    const exclude = new Set(String(query.exclude || '').split(',').map((t) => t.trim()).filter(Boolean));
    const mode = query.mode || (themes.includes('endgame') ? 'endgames' : 'tactics');
    let basePool = DEMO_PUZZLES.filter((p) => {
      if (mode === 'endgames') return p.endgame || p.themes.includes('endgame');
      if (p.endgame) return false;
      return true;
    });
    if (mode === 'endgames') {
      basePool = [...basePool].sort((a, b) => Number(Boolean(b.endgame)) - Number(Boolean(a.endgame)));
    }
    let pool = basePool;
    if (themes.length) {
      const matched = basePool.filter((p) => themes.some((t) => p.themes.includes(t)));
      if (matched.length) pool = matched;
    }
    let candidates = pool.filter((p) => !exclude.has(p.id));
    if (!candidates.length) candidates = basePool.filter((p) => !exclude.has(p.id));
    if (!candidates.length) candidates = basePool;
    if (!candidates.length) throw new MockError(404, 'puzzle_not_found', 'No local puzzles match those filters yet.');
    const puzzle = candidates[0];
    currentPuzzleId = puzzle.id;
    return puzzleShape(puzzle, []);
  }

  function findPuzzle(id) {
    const puzzle = DEMO_PUZZLES.find((p) => p.id === id);
    if (!puzzle) throw new MockError(404, 'puzzle_not_found', `puzzle not found: ${id}`);
    return puzzle;
  }

  function puzzleMove(id, body = {}) {
    const puzzle = findPuzzle(id);
    const played = Array.isArray(body.moves_played) ? [...body.moves_played] : [];
    const solution = puzzle.moves.slice(1);
    const position = puzzleShape(puzzle).position_fen;
    const expectedIdx = played.length * 2;
    const expected = solution[expectedIdx];
    const uci = String(body.uci || '').toLowerCase().replace(/[^a-h1-8qrbn]/g, '');
    let accepted = uci === expected;
    if (!accepted && solution.length === 1) {
      // Alternate mate-in-1 moves are accepted.
      const chess = new Chess(position);
      const move = applyUci(chess, uci);
      if (move && chess.isCheckmate()) accepted = true;
    }
    if (!accepted) {
      return { puzzle_id: id, correct: false, finished: false, solved: false, failed: true, expected_uci: expected || null, opponent_reply: null, position_fen: position, remaining_solution: solution.slice(expectedIdx), hints_used: body.hints_used || 0 };
    }
    const newPlayed = [...played, expected || uci];
    const opponentIdx = newPlayed.length * 2 - 1;
    const opponentReply = solution[opponentIdx] || null;
    const finished = !opponentReply;
    let positionAfter = position;
    const replay = new Chess(position);
    applyUci(replay, expected || uci);
    if (opponentReply) applyUci(replay, opponentReply);
    positionAfter = replay.fen();
    return {
      puzzle_id: id,
      correct: true,
      finished,
      solved: finished,
      failed: false,
      expected_uci: expected || uci,
      opponent_reply: opponentReply,
      position_fen: positionAfter,
      remaining_solution: opponentReply ? solution.slice(opponentIdx + 1) : [],
      hints_used: body.hints_used || 0,
    };
  }

  function puzzleHint(id, body = {}) {
    const puzzle = findPuzzle(id);
    const level = Math.max(1, Math.min(3, Number(body.level) || 1));
    const played = Array.isArray(body.moves_played) ? body.moves_played : [];
    const solution = puzzle.moves.slice(1);
    const expected = solution[played.length * 2];
    const position = puzzleShape(puzzle).position_fen;
    const chess = new Chess(position);
    let piece = null;
    let san = null;
    if (expected) {
      const move = applyUci(chess, expected);
      if (move) {
        piece = move.piece;
        san = move.san;
      }
    }
    const themes = puzzle.themes.filter((t) => !['short', 'long', 'endgame', 'crushing', 'advantage', 'master'].includes(t));
    const mainTheme = themes[0] || 'tactic';
    let text;
    if (level === 1) {
      const guide = {
        fork: 'Look for a fork — one piece can attack two valuable targets at once.',
        pin: 'Look for a pin: line up the piece in front of a more valuable piece behind it.',
        mateIn1: 'Look for a direct mating move — the king has no escape square.',
        mateIn2: 'Look for a forcing check that sets up mate on the next move.',
        backRankMate: 'The back rank is weak — a rook or queen check may finish the game.',
        kingsideAttack: 'The king has a weak corner — bring another piece into the attack.',
      };
      text = guide[mainTheme] || 'Look for the most forcing move: checks, captures and threats.';
    } else if (level === 2) {
      const from = expected?.slice(0, 2);
      const to = expected?.slice(2, 4);
      const pieceName = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' }[piece] || 'piece';
      text = `Move the ${pieceName}${from && to ? ` from ${from} to ${to}` : ''}.`;
    } else {
      text = `Play ${san || expected} (${expected}).`;
    }
    return {
      puzzle_id: id,
      level,
      text,
      piece,
      from: expected?.slice(0, 2),
      to: expected?.slice(2, 4),
      uci: expected,
      san,
      hints_used: body.hints_used ?? level,
      position_fen: position,
    };
  }

  function puzzleAttempt(id, body = {}) {
    const puzzle = findPuzzle(id);
    const solved = Boolean(body.solved);
    const hints = Math.max(0, Number(body.hints_used) || 0);
    const ratingBefore = userRating;
    const delta = solved ? (hints > 0 ? 8 : 12) : -8;
    userRating = Math.max(400, Math.min(3500, userRating + delta));
    lastRatingDelta = delta;
    profile.puzzle_rating = userRating;
    const solution = puzzle.moves.slice(1);
    const expectedSan = (() => {
      const chess = new Chess(puzzleShape(puzzle).position_fen);
      const move = applyUci(chess, solution[0]);
      return move?.san || '';
    })();
    return {
      attempt_id: `attempt-${++seq}`,
      puzzle_id: id,
      solved,
      hints_used: hints,
      time_ms: Number(body.time_ms) || 12000,
      played: Array.isArray(body.moves_played) ? body.moves_played : [],
      rating_before: ratingBefore,
      rating_after: userRating,
      delta,
      expected: expectedSan,
      stats: { attempts: 43, solved: 34 + (solved ? 1 : 0), accuracy: 81, streak: solved ? 4 : 0 },
      streak: solved ? 4 : 0,
      user_rating_before: ratingBefore,
      user_rating_after: userRating,
    };
  }

  function tablebase(fen, query = {}) {
    const input = fen || query.fen || '';
    const valid = validateFen(input);
    if (!valid.valid) throw new MockError(400, 'invalid_fen', valid.error);
    const pieces = (String(input).split(' ')[0].match(/[pnbrqkPNBRQK]/g) || []).length;
    if (pieces > 7) {
      return { source: 'none', available: false, fen: input, category: null, dtz: null, precise_dtz: null, dtm: null, dtw: null, dtc: null, checkmate: false, stalemate: false, insufficient_material: false, moves: [], fetchedAt: dateAt(now, 0), stale: false, fromCache: false, reason: 'too_many_pieces', fallback: 'engine', error: 'Tablebase covers positions with up to 7 pieces.' };
    }
    const chess = new Chess(input);
    const mate = findMateInOne(input);
    const scoredMoves = chess.moves({ verbose: true }).map((m) => {
      const probe = new Chess(input);
      probe.move({ from: m.from, to: m.to, promotion: m.promotion });
      const isMate = probe.isCheckmate();
      return {
        uci: moveToUci(m),
        san: m.san,
        category: isMate ? 'loss' : 'unknown',
        dtz: isMate ? 1 : 3,
        precise_dtz: isMate ? 1 : 3,
        dtm: isMate ? 1 : null,
        dtw: isMate ? 1 : null,
        dtc: 0,
        zeroing: Boolean(m.capture || m.promotion),
        checkmate: isMate,
        stalemate: probe.isStalemate(),
      };
    });
    const moves = scoredMoves.sort((a, b) => Number(b.checkmate) - Number(a.checkmate)).slice(0, 5);
    return {
      source: 'lichess-api',
      available: true,
      fen: input,
      category: mate || moves.some((m) => m.checkmate) ? 'win' : 'draw',
      dtz: mate ? 7 : 12,
      precise_dtz: mate ? 7 : 12,
      dtm: mate ? 1 : 9,
      dtw: mate ? 1 : 8,
      dtc: 0,
      checkmate: chess.isCheckmate(),
      stalemate: chess.isStalemate(),
      insufficient_material: chess.isInsufficientMaterial(),
      moves,
      fetchedAt: dateAt(now, 0),
      stale: false,
      fromCache: false,
      attribution: 'Lichess tablebase (CC0 data)',
    };
  }

  /* ---------------------------------------------------------------- openings + repertoire */

  function parsePlayInput(play) {
    if (!play) return [];
    const parts = String(play).trim().split(/[\s,]+/).filter(Boolean);
    const chess = new Chess();
    const san = [];
    for (const part of parts) {
      try {
        const move = /^[a-h][1-8][a-h][1-8]/.test(part) ? applyUci(chess, part) : chess.move(part);
        if (!move) break;
        san.push(move.san);
      } catch {
        break;
      }
    }
    return san;
  }

  function lookupOpeningByPlay(playOrSan) {
    const san = Array.isArray(playOrSan) ? playOrSan : parsePlayInput(playOrSan);
    if (!san.length) return null;
    let match = null;
    for (const line of OPENING_LINES) {
      const prefix = line.prefix.split(' ');
      if (prefix.every((p, i) => san[i] === p) && (!match || prefix.length > match.prefix.split(' ').length)) match = line;
    }
    if (!match) return null;
    return { eco: match.eco, name: match.name, matched: true, source: 'chess-openings-cc0', ply: match.prefix.split(' ').length };
  }

  function openingsLookup(query = {}) {
    if (query.play) {
      const san = parsePlayInput(query.play);
      if (!san.length) throw new MockError(400, 'illegal_move', 'could not parse that move sequence');
      const hit = lookupOpeningByPlay(san);
      if (hit) return hit;
      return { eco: null, name: 'Uncommon line', matched: false, source: 'chess-openings-cc0', ply: san.length, path: san.join(' ') };
    }
    if (query.fen) {
      const valid = validateFen(query.fen);
      if (!valid.valid) throw new MockError(400, 'invalid_fen', valid.error);
      if (OPENING_FENS[query.fen]) return clone(OPENING_FENS[query.fen]);
      const parsed = String(query.fen).split(' ');
      if (/^rnbqkbnr\/pppppppp\/8\/8\/8\/8\/PPPPPPPP\/RNBQKBNR/.test(parsed[0])) {
        return { eco: 'A00', name: 'Starting position', matched: true, source: 'chess-openings-cc0', ply: 0 };
      }
      // Identify a few common demo positions by replaying the Italian / Sicilian lines.
      for (const line of OPENING_LINES) {
        const chess = new Chess();
        let ok = true;
        for (const sanMove of line.prefix.split(' ')) {
          try {
            chess.move(sanMove);
          } catch {
            ok = false;
            break;
          }
          if (chess.fen() === query.fen) return { eco: line.eco, name: line.name, matched: true, source: 'chess-openings-cc0', ply: line.prefix.split(' ').length };
        }
        void ok;
      }
      return { eco: null, name: 'Uncommon position', matched: false, source: 'chess-openings-cc0' };
    }
    throw new MockError(400, 'invalid_request', 'fen or play query parameter is required');
  }

  function explorer(query = {}) {
    const source = query.source === 'lichess' ? 'lichess' : 'masters';
    if (flags.offline || query.offline === '1') {
      const wdl = formatWdl(18400, 12100, 9300);
      const cached = OPENING_MOVES_EXPLORER.moves.slice(0, 2);
      return {
        source,
        available: false,
        offline: true,
        reason: 'offline',
        error: 'No network connection — showing the cached explorer snapshot.',
        opening: { eco: 'C53', name: 'Italian Game: Giuoco Piano' },
        white: 18400,
        draws: 12100,
        black: 9300,
        wdl,
        moves: cached,
        topGames: [],
        recentGames: [],
        fetchedAt: dateAt(now, -2 * HOUR),
        stale: true,
        fromCache: true,
        attribution: source === 'lichess' ? 'Lichess opening explorer (CC0 data)' : 'Lichess masters database',
        not_affiliated: 'Tempo is not affiliated with Lichess or Chess.com.',
      };
    }
    const opening = query.play ? lookupOpeningByPlay(query.play) : (query.fen ? openingsLookup({ fen: query.fen }) : null);
    return {
      source,
      available: true,
      opening: opening?.name ? { eco: opening.eco, name: opening.name } : { eco: 'C53', name: 'Italian Game: Giuoco Piano' },
      white: OPENING_MOVES_EXPLORER.white,
      draws: OPENING_MOVES_EXPLORER.draws,
      black: OPENING_MOVES_EXPLORER.black,
      wdl: formatWdl(OPENING_MOVES_EXPLORER.white, OPENING_MOVES_EXPLORER.draws, OPENING_MOVES_EXPLORER.black),
      moves: clone(OPENING_MOVES_EXPLORER.moves),
      topGames: [],
      recentGames: [],
      fetchedAt: dateAt(now, -2 * HOUR),
      stale: false,
      fromCache: false,
      attribution: source === 'lichess' ? 'Lichess opening explorer (CC0 data)' : 'Lichess masters database',
      not_affiliated: 'Tempo is not affiliated with Lichess or Chess.com.',
    };
  }

  function listRepertoire() {
    const list = repertoires.map(repSummary);
    const stats = statsPayload();
    return {
      repertoires: list,
      total: list.length,
      drill: {
        due_count: stats.due_cards,
        total_cards: stats.total_cards,
        learned_cards: stats.learned_cards,
        learned_ratio: stats.learned_ratio,
        retention: stats.retention,
        avg_moves_kept: stats.avg_moves_kept,
      },
    };
  }

  function createRepertoire(body = {}) {
    const color = body.color === 'black' ? 'black' : 'white';
    let uci = Array.isArray(body.moves_uci) ? body.moves_uci : [];
    if (!uci.length && Array.isArray(body.moves_san)) uci = sanToUciList(body.moves_san);
    if (!uci.length && Array.isArray(body.moves)) uci = body.moves.map((m) => (typeof m === 'string' ? m : m.uci)).filter(Boolean);
    if (!uci.length) throw new MockError(400, 'invalid_request', 'moves_uci, moves_san or moves is required');
    const { san, fens } = sanListFromUci(START_FEN, uci);
    if (san.length !== uci.length) throw new MockError(400, 'illegal_move', 'one of the moves is not legal');
    const hit = lookupOpeningByPlay(san);
    const id = Math.max(0, ...repertoires.map((r) => r.id)) + 1;
    const rep = {
      id,
      color,
      eco: body.eco || hit?.eco || 'A00',
      name: body.name || hit?.name || 'Custom repertoire',
      moves_uci: uci,
      moves_san: san,
      notes: body.notes || '',
      created_at: dateAt(now, 0),
      updated_at: dateAt(now, 0),
      cards: uci.map((expectedUci, i) => ({
        id: cardSeq++,
        repertoire_id: id,
        ply_index: i,
        fen: fens[i],
        expected_uci: expectedUci,
        expected_san: san[i],
        interval_min: 0,
        ease: 2.5,
        due_at: dateAt(now, -HOUR),
        reviews: 0,
        lapses: 0,
        last_grade: null,
      })),
    };
    repertoires.push(rep);
    return repSummary(rep);
  }

  function sanToUciList(sanList) {
    const chess = new Chess();
    const out = [];
    for (const san of sanList) {
      try {
        const move = chess.move(san);
        out.push(moveToUci(move));
      } catch {
        break;
      }
    }
    return out;
  }

  function getRepertoire(id) {
    const rep = findRepertoire(id);
    return { ...repSummary(rep), cards: clone(rep.cards) };
  }

  function updateRepertoire(id, body = {}) {
    const rep = findRepertoire(id);
    let rebuild = false;
    if (body.name) rep.name = String(body.name);
    if (body.eco) rep.eco = String(body.eco);
    if ('notes' in body) rep.notes = String(body.notes || '');
    if (body.color) rep.color = body.color === 'black' ? 'black' : 'white';
    if (body.moves_uci || body.moves_san || body.moves) {
      const uci = body.moves_uci || (body.moves_san ? sanToUciList(body.moves_san) : body.moves.map((m) => (typeof m === 'string' ? m : m.uci)));
      rep.moves_uci = uci;
      rebuild = true;
    }
    if (rebuild) {
      const { san, fens } = sanListFromUci(START_FEN, rep.moves_uci);
      rep.moves_san = san;
      rep.cards = rep.moves_uci.map((expectedUci, i) => ({
        id: cardSeq++,
        repertoire_id: rep.id,
        ply_index: i,
        fen: fens[i],
        expected_uci: expectedUci,
        expected_san: san[i],
        interval_min: 0,
        ease: 2.5,
        due_at: dateAt(now, -HOUR),
        reviews: 0,
        lapses: 0,
        last_grade: null,
      }));
    }
    rep.updated_at = dateAt(now, 0);
    return getRepertoire(id);
  }

  function deleteRepertoire(id) {
    const rep = findRepertoire(id);
    repertoires.splice(repertoires.indexOf(rep), 1);
    return { deleted: true, repertoire_id: id };
  }

  function repertoireCards(id, query = {}) {
    const rep = findRepertoire(id);
    let cards = [...rep.cards];
    if (query.due === 'true' || query.due === true) cards = cards.filter((c) => Date.parse(c.due_at) <= now);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 50));
    return { repertoire_id: rep.id, cards: clone(cards.slice(0, limit)), due_only: Boolean(query.due === 'true' || query.due === true) };
  }

  function repertoireDue(query = {}) {
    let cards = allCardsWithRepertoire().filter((c) => Date.parse(c.due_at) <= now);
    if (query.repertoire_id) cards = cards.filter((c) => String(c.repertoire_id) === String(query.repertoire_id));
    cards.sort((a, b) => String(a.due_at).localeCompare(String(b.due_at)));
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    return { cards: clone(cards.slice(0, limit)), count: cards.length };
  }

  function reviewCard(cardId, body = {}) {
    const grade = String(body.grade || 'good');
    const table = {
      again: { interval: 1, ease: -0.2, lapse: true },
      hard: { interval: 6, ease: -0.15, lapse: false },
      good: { interval: 4320, ease: 0, lapse: false },
      easy: { interval: 10080, ease: 0.15, lapse: false },
    }[grade];
    if (!table) throw new MockError(400, 'invalid_request', 'grade must be again, hard, good or easy');
    let found = null;
    for (const rep of repertoires) {
      const card = rep.cards.find((c) => String(c.id) === String(cardId));
      if (card) {
        found = card;
        break;
      }
    }
    if (!found) throw new MockError(404, 'card_not_found', `card not found: ${cardId}`);
    const reviewNow = body.now ? Date.parse(body.now) : now;
    found.ease = Math.max(1.3, Math.min(5.0, Math.round(((found.ease || 2.5) + table.ease) * 100) / 100));
    found.interval_min = table.interval;
    found.due_at = new Date(reviewNow + table.interval * 60000).toISOString();
    found.reviews += 1;
    if (table.lapse) found.lapses += 1;
    found.last_grade = grade;
    const record = { id: ++seq, card_id: found.id, grade, interval_min: table.interval, ease: found.ease, due_at: found.due_at, created_at: new Date(reviewNow).toISOString() };
    reviews.push(record);
    return {
      review_id: record.id,
      card: clone(found),
      grade,
      interval_min: table.interval,
      interval_text: formatInterval(table.interval),
      ease: found.ease,
      due_at: found.due_at,
      created_at: record.created_at,
      lapse: table.lapse,
    };
  }

  function repertoireStats() {
    return statsPayload();
  }

  /* ---------------------------------------------------------------- progress */

  function addProgressEvent(body = {}) {
    if (!body.kind) throw new MockError(400, 'invalid_request', 'kind is required');
    return { id: ++seq, kind: String(body.kind), payload: clone(body.payload || {}), occurred_at: body.occurred_at || dateAt(now, 0) };
  }

  function progressEvents() {
    return { events: [] };
  }

  function exportProgress(format = 'json') {
    const data = progressPayload();
    if (format === 'csv') {
      const lines = ['date,activity_count,puzzle_attempts,puzzle_solved,opening_reviews,games'];
      for (const day of data.heatmap.days) {
        lines.push(`${day.date},${day.count},0,0,0,0`);
      }
      return { format: 'csv', body: lines.join('\n') + '\n' };
    }
    return { format: 'json', body: JSON.stringify({ schema: 'tempo.progress.v1', exported_at: dateAt(now, 0), data }) };
  }

  /* ---------------------------------------------------------------- settings + toolbox */

  function getSettings() {
    return { settings: clone(settings), profile: clone(profile) };
  }

  function putSettings(patch = {}) {
    const incoming = patch && typeof patch === 'object' && patch.settings && typeof patch.settings === 'object' ? patch.settings : patch;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new MockError(400, 'invalid_request', 'settings must be an object');
    const keys = Object.keys(incoming);
    if (keys.length > 200) throw new MockError(400, 'invalid_request', 'too many settings keys');
    Object.assign(settings, clone(incoming));
    profile.settings = { ...settings };
    return getSettings();
  }

  function getProfile() {
    return clone(profile);
  }

  function putProfile(body = {}) {
    if (body.display_name != null) profile.display_name = String(body.display_name).slice(0, 80);
    if (body.engine_tier != null) profile.engine_tier = String(body.engine_tier);
    if (body.settings && typeof body.settings === 'object') {
      Object.assign(settings, clone(body.settings));
      profile.settings = { ...settings };
    }
    return clone(profile);
  }

  function toolboxInfo() {
    const gameCount = games.length;
    return {
      app: { name: 'Tempo', version: '0.2.0', licence: 'GPL-3.0-or-later', repository: 'Qwarkster/chess-trainer' },
      engine: { ok: true, available: true, name: 'Stockfish 19', threads: 1, hash_mb: 128, restarts: 0, error: null, binary: '/usr/games/stockfish', licence: 'GPL-3.0-or-later', gpl_note: 'Stockfish runs as a separate local UCI process; source is available from stockfishchess.org.' },
      data: {
        data_dir: '~/.local/share/chess-trainer/',
        db_path: '~/.local/share/chess-trainer/tempo.db',
        db_bytes: 1180000 + gameCount * 2400,
        schema_version: 2,
        journal_mode: 'wal',
        backups: { dir: '~/.local/share/chess-trainer/backups', snapshots: 7, pre_migration_backups: 1, latest_snapshot: dateAt(now, -8 * HOUR), latest_pre_migration_backup: dateAt(now, -20 * DAY) },
        openings: { available: true, files: ['a.tsv', 'b.tsv', 'c.tsv', 'd.tsv', 'e.tsv'] },
        puzzles: { available: true, files: ['puzzles.csv.gz'] },
      },
      about: aboutPayload(),
    };
  }

  function aboutPayload() {
    return {
      name: 'Tempo',
      version: '0.2.0',
      licence: 'GPL-3.0-or-later',
      engine: { name: 'Stockfish 19', licence: 'GPL-3.0-or-later', note: 'Separate UCI process. Source: github.com/official-stockfish/Stockfish.' },
      data_sources: [
        { name: 'lichess-org/chess-openings', licence: 'CC0-1.0', usage: 'Offline opening names and ECO codes' },
        { name: 'Lichess puzzle database', licence: 'CC0-1.0', usage: 'Local tactics and endgames' },
        { name: 'Lichess tablebase', licence: 'CC0-1.0', usage: 'Optional endgame tablebase hints' },
      ],
      not_affiliated: 'Tempo is not affiliated with, endorsed by or sponsored by Chess.com or Lichess.',
      trademarks: 'Chess.com and Lichess are trademarks of their respective owners.',
    };
  }

  function toolboxFen(body = {}) {
    const fen = body.fen;
    const action = body.action || 'validate';
    const valid = validateFen(fen);
    if (!valid.valid) throw new MockError(400, 'invalid_fen', valid.error);
    const chess = new Chess(fen.trim());
    const legal = chess.moves({ verbose: true });
    const parts = fen.trim().split(/\s+/);
    const castling = parts[2] === '-' ? [] : parts[2].split('');
    const moveList = legal.slice(0, 80).map((m) => ({ uci: moveToUci(m), san: m.san }));
    return {
      valid: true,
      fen: parts.join(' '),
      canonical_fen: chess.fen(),
      epd: parts.slice(0, 4).join(' '),
      turn: parts[1] === 'b' ? 'black' : 'white',
      castling,
      castling_text: castling.length ? castling.join(' ') : 'none',
      en_passant: parts[3] || '-',
      halfmove: Number(parts[4]) || 0,
      fullmove: Number(parts[5]) || 1,
      legal_moves_count: legal.length,
      legal_moves: moveList,
      check: chess.inCheck?.() ?? chess.isCheck?.() ?? false,
      checkmate: chess.isCheckmate(),
      stalemate: chess.isStalemate(),
      insufficient_material: chess.isInsufficientMaterial(),
      outcome: chess.isCheckmate() ? (chess.turn() === 'w' ? '0-1' : '1-0') : chess.isStalemate() || chess.isInsufficientMaterial() ? '1/2-1/2' : null,
      action,
    };
  }

  function toolboxPgn(body = {}) {
    const pgn = String(body.pgn || '').trim();
    const action = body.action || 'validate';
    if (!pgn) throw new MockError(400, 'invalid_request', 'pgn must be a non-empty string');
    const chunks = pgn.split(/\n\s*\n(?=\[)/).map((c) => c.trim()).filter(Boolean);
    if (action === 'split') return { action: 'split', count: chunks.length, games: chunks.map((chunk, index) => ({ index, pgn: chunk })) };
    const gamesOut = [];
    const errors = [];
    for (let i = 0; i < chunks.length; i += 1) {
      try {
        const chess = new Chess();
        chess.loadPgn(chunks[i]);
        const history = chess.history({ verbose: true });
        if (!history.length) throw new Error('no moves found');
        const headers = chess.header();
        const entry = {
          headers,
          initial_fen: START_FEN,
          final_fen: chess.fen(),
          result: headers.Result || '*',
          moves_count: history.length,
          ...(action === 'normalize' ? { pgn: chunks[i] } : {}),
        };
        if (action === 'convert') {
          const replay = new Chess();
          entry.moves = history.map((move, idx) => {
            const before = replay.fen();
            const applied = replay.move({ from: move.from, to: move.to, promotion: move.promotion });
            return { ply: idx + 1, uci: moveToUci(move), san: applied.san, fen_before: before, fen_after: replay.fen() };
          });
        }
        gamesOut.push(entry);
      } catch (error) {
        errors.push({ index: i, message: error.message || 'could not parse PGN' });
      }
    }
    const parsed = gamesOut.length;
    if (action === 'convert') return { action: 'convert', valid: parsed > 0 && errors.length === 0, parsed, games: gamesOut, errors };
    return { action, valid: parsed > 0 && errors.length === 0, count: chunks.length, parsed, games: gamesOut, errors };
  }

  return {
    flags,
    setFlags(next = {}) {
      Object.assign(flags, next);
    },
    get userRating() {
      return userRating;
    },
    importHistory: () => clone(importHistory),
    // games
    listGames,
    getGame,
    deleteGame,
    importPgn,
    importLichess,
    importChesscom,
    importJobs,
    getAnnotations,
    putAnnotation,
    deleteAnnotation,
    variations,
    exportPgn,
    // analysis
    classifyMoves: (body = {}) => classifyMoveList(body.moves || [], body.initial_eval ?? 20),
    analysisMoves,
    analysisJobs,
    analysisLines,
    analysisStatus,
    // puzzles
    puzzlesNext,
    puzzleDetail: (id) => puzzleShape(findPuzzle(id)),
    puzzleMove,
    puzzleHint,
    puzzleAttempt,
    tablebase,
    // openings
    openingsLookup,
    explorer,
    listRepertoire,
    createRepertoire,
    getRepertoire,
    updateRepertoire,
    deleteRepertoire,
    repertoireCards,
    repertoireDue,
    reviewCard,
    repertoireStats,
    // progress
    getProgress: () => progressPayload(),
    addProgressEvent,
    progressEvents,
    exportProgress,
    // settings
    getSettings,
    putSettings,
    getProfile,
    putProfile,
    toolboxInfo,
    toolboxAbout: aboutPayload,
    toolboxFen,
    toolboxPgn,
  };
}
