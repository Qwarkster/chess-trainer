/**
 * Accessible 2D board adapter for Tempo.
 *
 * Contract: { setPosition(fen), select(square), onMove(cb), setArrows, setHighlights, flip, destroy }
 * plus setBoardTheme / setOrientation / setInteractive / getState for the Play screen.
 *
 * Rules are never implemented here: legal targets come from the caller's
 * `getLegalMoves(square)` callback (chess.js in the browser, the server in the API).
 */
import { h, svg, clear, openDialog, announce } from './ui.js';
import {
  boardSquares,
  fenToPieces,
  pieceInfo,
  squareLabel,
  moveFocus,
  legalTargetsFromMoves,
  targetsForSquare,
  squareCenter,
  rgba,
  isLightSquare,
  squareToCoords,
} from './board-model.js';

let boardSeq = 0;
const PROMO_LABELS = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };

function legalArrayToTargets(legal = []) {
  const map = {};
  for (const item of legal) {
    const to = typeof item === 'string' ? item : item?.to;
    if (!to) continue;
    const capture = typeof item === 'object' ? Boolean(item.capture) : false;
    const target = { to, capture, promotion: Boolean(item?.promotion), promotions: item?.promotions || [], san: item?.san || '' };
    const key = item?.from || '_';
    (map[key] ||= []).push(target);
  }
  return map;
}

export class Board2D {
  constructor(container, options = {}) {
    this.container = container;
    this.options = {
      orientation: 'white',
      theme: 'midnight',
      themesData: null,
      pieceBase: '/assets/pieces/2d/',
      interactive: true,
      onMove: null,
      onSelect: null,
      onFlip: null,
      onAnnounce: (message) => announce(message),
      onFocusChange: null,
      getLegalMoves: () => [],
      ...options,
    };
    this.orientation = this.options.orientation === 'black' ? 'black' : 'white';
    this.pieceBase = this.options.pieceBase;
    this.selected = null;
    this.legalTargets = {};
    this.focusSquare = 'e2';
    this.pieces = {};
    this.lastMove = null;
    this.checkSquare = null;
    this.arrows = [];
    this.interactive = this.options.interactive !== false;
    this.squares = new Map();
    this.promotionDialog = null;
    this.seq = ++boardSeq;
    this.helpId = `board-help-${this.seq}`;
    this.arrowSummaryId = `board-arrows-${this.seq}`;
    this._build();
    this.setBoardTheme(this.options.theme);
  }

  _build() {
    const root = h('div', { class: 'board2d', 'data-theme': this.options.theme, 'data-shape-cues': 'false' });
    const grid = h('div', {
      class: 'board2d-grid',
      role: 'grid',
      'aria-label': 'Chess board',
      'aria-rowcount': '8',
      'aria-colcount': '8',
      'aria-describedby': `${this.helpId} ${this.arrowSummaryId}`,
    });
    this.rows = [];
    for (let r = 0; r < 8; r += 1) {
      const row = h('div', { class: 'board2d-row', role: 'row' });
      this.rows.push(row);
      grid.append(row);
    }
    for (const sq of boardSquares('white')) {
      const btn = h('button', {
        type: 'button',
        class: 'sq',
        role: 'gridcell',
        'data-square': sq,
        tabindex: '-1',
      });
      btn.append(
        h('span', { class: 'sq-last', 'aria-hidden': 'true' }),
        h('span', { class: 'sq-sel', 'aria-hidden': 'true' }),
        h('span', { class: 'sq-legal', 'aria-hidden': 'true' }),
        h('span', { class: 'sq-check', 'aria-hidden': 'true' }),
        h('img', { class: 'sq-piece', alt: '', draggable: 'false', hidden: true }),
        h('span', { class: 'sq-coord sq-coord--rank', 'aria-hidden': 'true' }),
        h('span', { class: 'sq-coord sq-coord--file', 'aria-hidden': 'true' }),
      );
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        this.activateSquare(sq);
      });
      btn.addEventListener('focus', () => {
        this.focusSquare = sq;
        this._updateRoving();
        this._updateSquareStates();
        if (this.options.onFocusChange) this.options.onFocusChange(sq);
      });
      btn.addEventListener('keydown', (event) => this._onSquareKey(event, sq));
      this.squares.set(sq, btn);
    }
    const help = h('p', { id: this.helpId, class: 'sr-only' },
      'Arrow keys move between squares. Enter or Space selects a piece, then moves it to a highlighted square. Escape clears the selection.');
    const arrowSummary = h('p', { id: this.arrowSummaryId, class: 'sr-only' }, 'No arrows on the board.');
    const arrowsSvg = svg('svg', {
      class: 'board2d-arrows',
      viewBox: '0 0 8 8',
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
    });
    root.append(grid, arrowsSvg, help, arrowSummary);
    clear(this.container).append(root);
    this.root = root;
    this.grid = grid;
    this.arrowsSvg = arrowsSvg;
    this.arrowSummary = arrowSummary;
    this._renderOrder();
    this._updateRoving();
  }

  _renderOrder() {
    const order = boardSquares(this.orientation);
    for (const row of this.rows) clear(row);
    order.forEach((sq, index) => {
      const btn = this.squares.get(sq);
      this.rows[Math.floor(index / 8)].append(btn);
      const { file, rank } = squareToCoords(sq);
      btn.classList.toggle('sq--light', isLightSquare(sq));
      btn.classList.toggle('sq--dark', !isLightSquare(sq));
      const bottom = this.orientation === 'white' ? rank === 0 : rank === 7;
      const left = this.orientation === 'white' ? file === 0 : file === 7;
      btn.querySelector('.sq-coord--rank').textContent = left ? sq[1] : '';
      btn.querySelector('.sq-coord--file').textContent = bottom ? sq[0] : '';
    });
    this.grid.dataset.orientation = this.orientation;
  }

  _updateRoving() {
    if (!this.squares.has(this.focusSquare)) this.focusSquare = 'e2';
    for (const [sq, btn] of this.squares) {
      btn.tabIndex = sq === this.focusSquare ? 0 : -1;
    }
  }

  _onSquareKey(event, sq) {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.clearSelection();
      return;
    }
    if (event.key.startsWith('Arrow')) {
      event.preventDefault();
      this.focusAt(moveFocus(sq, event.key, this.orientation));
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      this.focusAt(boardSquares(this.orientation)[0]);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      const order = boardSquares(this.orientation);
      this.focusAt(order[order.length - 1]);
    }
  }

  _announce(message) {
    if (typeof this.options.onAnnounce === 'function') this.options.onAnnounce(message);
  }

  /* ------------------------------------------------------------ adapter contract */

  onMove(cb) {
    this.options.onMove = cb;
  }

  setPosition(fen) {
    this.pieces = fenToPieces(fen);
    for (const [sq, btn] of this.squares) {
      const code = this.pieces[sq] || null;
      const img = btn.querySelector('.sq-piece');
      if (code) {
        const info = pieceInfo(code);
        const src = `${this.pieceBase}${info.file}.svg`;
        if (img.getAttribute('src') !== src) img.setAttribute('src', src);
        img.hidden = false;
      } else {
        img.hidden = true;
        img.removeAttribute('src');
      }
    }
    this._updateSquareStates();
  }

  setHighlights(state = {}) {
    if ('lastMove' in state) this.lastMove = state.lastMove || null;
    if ('check' in state) this.checkSquare = state.check || null;
    if ('selected' in state) {
      const selected = state.selected || null;
      if (selected !== this.selected) {
        this.selected = selected;
        this.legalTargets = selected
          ? legalTargetsFromMoves(state.legal || this.options.getLegalMoves(selected) || [])
          : {};
      }
    }
    if (Array.isArray(state.legal) && this.selected && !('selected' in state)) {
      const mapped = legalArrayToTargets(state.legal);
      this.legalTargets = { [this.selected]: mapped[this.selected] || mapped._ || [] };
    }
    this._updateSquareStates();
  }

  select(square) {
    const moves = this.options.getLegalMoves(square) || [];
    if (!moves.length) {
      this.clearSelection();
      return false;
    }
    this.selected = square;
    this.legalTargets = legalTargetsFromMoves(moves);
    this.focusSquare = square;
    this._updateRoving();
    this._updateSquareStates();
    if (this.options.onSelect) this.options.onSelect(square);
    return true;
  }

  clearSelection(opts = {}) {
    const { silent = false } = opts;
    if (!this.selected && !Object.keys(this.legalTargets).length) return;
    this.selected = null;
    this.legalTargets = {};
    this._updateSquareStates();
    if (this.options.onSelect) this.options.onSelect(null);
    if (!silent) this._announce('Selection cleared.');
  }

  flip() {
    this.orientation = this.orientation === 'white' ? 'black' : 'white';
    this._renderOrder();
    this._updateSquareStates();
    this.setArrows(this.arrows);
    if (this.options.onFlip) this.options.onFlip(this.orientation);
    return this.orientation;
  }

  setOrientation(orientation) {
    const next = orientation === 'black' ? 'black' : 'white';
    if (next === this.orientation) return;
    this.orientation = next;
    this._renderOrder();
    this._updateSquareStates();
    this.setArrows(this.arrows);
  }

  setArrows(arrows = []) {
    this.arrows = Array.isArray(arrows) ? arrows.filter((a) => a && a.from && a.to) : [];
    clear(this.arrowsSvg);
    const summary = [];
    for (const arrow of this.arrows) {
      const start = squareCenter(arrow.from, this.orientation);
      const end = squareCenter(arrow.to, this.orientation);
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const len = Math.hypot(dx, dy);
      if (len < 0.05) continue;
      const ux = dx / len;
      const uy = dy / len;
      const px = -uy;
      const py = ux;
      const sx = start.x + ux * 0.22;
      const sy = start.y + uy * 0.22;
      const ex = end.x - ux * 0.2;
      const ey = end.y - uy * 0.2;
      const headLen = 0.34;
      const headHalf = 0.2;
      const bx = ex - ux * headLen;
      const by = ey - uy * headLen;
      const color = arrow.color || 'var(--sq-arrow)';
      this.arrowsSvg.append(
        svg('circle', { cx: start.x, cy: start.y, r: '0.075', fill: color, opacity: '0.9' }),
        svg('line', {
          x1: sx, y1: sy, x2: bx + ux * 0.05, y2: by + uy * 0.05,
          stroke: color, 'stroke-width': '0.15', 'stroke-linecap': 'round', opacity: '0.94',
        }),
        svg('polygon', {
          points: `${ex},${ey} ${bx + px * headHalf},${by + py * headHalf} ${bx - px * headHalf},${by - py * headHalf}`,
          fill: color,
          opacity: '0.96',
        }),
      );
      summary.push(`arrow from ${arrow.from} to ${arrow.to}`);
    }
    this.arrowSummary.textContent = summary.length ? `Board ${summary.join('; ')}.` : 'No arrows on the board.';
  }

  setInteractive(interactive) {
    this.interactive = Boolean(interactive);
    this.grid.classList.toggle('is-disabled', !this.interactive);
    this.grid.setAttribute('aria-disabled', this.interactive ? 'false' : 'true');
    for (const btn of this.squares.values()) {
      if (this.interactive) btn.removeAttribute('aria-disabled');
      else btn.setAttribute('aria-disabled', 'true');
    }
  }

  focusAt(square) {
    const btn = this.squares.get(square);
    if (!btn) return;
    this.focusSquare = square;
    this._updateRoving();
    btn.focus();
  }

  getState() {
    return {
      pieces: this.pieces,
      selected: this.selected,
      legalTargets: this.legalTargets,
      lastMove: this.lastMove,
      checkSquare: this.checkSquare,
      focusSquare: this.focusSquare,
      orientation: this.orientation,
      themeName: this.themeName,
      theme: this.theme,
      arrows: this.arrows,
      interactive: this.interactive,
    };
  }

  destroy() {
    if (this.promotionDialog) {
      try {
        this.promotionDialog.close();
      } catch {
        /* already closed */
      }
      this.promotionDialog = null;
    }
    clear(this.container);
    this.squares.clear();
  }

  /* ------------------------------------------------------------ interaction */

  activateSquare(square) {
    if (!this.interactive) {
      this._announce('The board is not interactive right now.');
      return;
    }
    if (this.selected === square) {
      this.clearSelection();
      return;
    }
    if (this.selected) {
      const from = this.selected;
      const target = targetsForSquare(this.legalTargets, from).find((t) => t.to === square);
      if (target) {
        if (target.promotion) {
          this.openPromotion(from, square, target);
          return;
        }
        this._commitMove({ from, to: square });
        return;
      }
      const ownMoves = this.options.getLegalMoves(square) || [];
      if (ownMoves.length) {
        this._select(square);
        return;
      }
      this._announce(`Illegal move from ${from} to ${square}.`);
      return;
    }
    const moves = this.options.getLegalMoves(square) || [];
    if (moves.length) {
      this._select(square);
      return;
    }
    const piece = this.pieces[square];
    this._announce(piece ? `${square}, ${pieceInfo(piece).label}, no legal moves.` : `${square}, empty.`);
  }

  _select(square) {
    this.selected = square;
    this.legalTargets = legalTargetsFromMoves(this.options.getLegalMoves(square) || []);
    this.focusSquare = square;
    this._updateRoving();
    this._updateSquareStates();
    if (this.options.onSelect) this.options.onSelect(square);
    const targets = targetsForSquare(this.legalTargets, square);
    const targetText = targets.map((t) => `${t.to}${t.capture ? ' capture' : ''}`).join(', ');
    const piece = this.pieces[square];
    this._announce(`${square}, ${piece ? pieceInfo(piece).label : 'empty'}, selected. Legal moves: ${targetText || 'none'}.`);
  }

  _commitMove(move) {
    this.selected = null;
    this.legalTargets = {};
    this._updateSquareStates();
    if (typeof this.options.onMove === 'function') this.options.onMove(move);
  }

  openPromotion(from, to, target) {
    const color = this.pieces[from]?.[0] || 'w';
    let settled = false;
    const choose = (promotion) => {
      if (settled) return;
      settled = true;
      const dialog = this.promotionDialog;
      this.promotionDialog = null;
      if (dialog) dialog.close();
      this._commitMove({ from, to, promotion });
      this.focusAt(to);
    };
    const choices = (target?.promotions?.length ? ['q', 'r', 'b', 'n'] : ['q', 'r', 'b', 'n']);
    const buttons = choices.map((promotion) => {
      const code = `${color}${promotion.toUpperCase()}`;
      return h('button', {
        type: 'button',
        class: 'promo-choice',
        'data-promotion': promotion,
        onclick: () => choose(promotion),
      },
      h('img', { src: `${this.pieceBase}${code}.svg`, alt: '', class: 'promo-piece', draggable: 'false' }),
      h('span', { class: 'promo-label' }, PROMO_LABELS[promotion]));
    });
    const dialog = openDialog({
      title: 'Choose promotion',
      description: `Pick the piece your pawn promotes to on ${to}.`,
      body: h('div', { class: 'promo-grid' }, buttons),
      className: 'promo-dialog',
      initialFocus: '.promo-choice[data-promotion="q"]',
      dismissible: true,
      onClose: () => {
        this.promotionDialog = null;
        if (!settled) {
          const btn = this.squares.get(from);
          if (btn) btn.focus();
        }
      },
    });
    this.promotionDialog = dialog;
    dialog.dialog.addEventListener('keydown', (event) => {
      const key = event.key.toLowerCase();
      if (['q', 'r', 'b', 'n'].includes(key)) {
        event.preventDefault();
        choose(key);
      }
    });
  }

  /* ------------------------------------------------------------ theming */

  setBoardTheme(name) {
    const themes = this.options.themesData?.themes || {};
    const theme = themes[name] || themes.midnight || themes.linen || Object.values(themes)[0] || {
      name: 'Midnight', light: '#5B6E80', dark: '#2A3745', select: '#E9B35B', last: '#E9B35B',
      check: '#F07171', accent: '#33D6C2', coord_l: '#DCE5EE', coord_d: '#A9B9C8',
      dot: '#33D6C2', ring: '#33D6C2', shapeCues: false,
    };
    const key = themes[name] ? name : (themes.midnight ? 'midnight' : Object.keys(themes)[0] || 'midnight');
    this.themeName = key;
    this.theme = theme;
    this.root.dataset.theme = key;
    const shapeCues = Boolean(theme.shapeCues);
    this.root.dataset.shapeCues = shapeCues ? 'true' : 'false';
    const contour = key === 'contour';
    const selectAlpha = contour ? 0.9 : shapeCues ? 0.55 : 0.5;
    const lastAlpha = contour ? 0.88 : shapeCues ? 0.5 : 0.45;
    const style = this.root.style;
    const set = (prop, value) => {
      if (value != null) style.setProperty(prop, value);
    };
    set('--sq-light', theme.light);
    set('--sq-dark', theme.dark);
    set('--sq-select', theme.select);
    set('--sq-select-bg', rgba(theme.select, selectAlpha));
    set('--sq-last', theme.last);
    set('--sq-last-bg', rgba(theme.last, lastAlpha));
    set('--sq-check', theme.check);
    set('--sq-dot', theme.dot);
    set('--sq-ring', theme.ring);
    set('--sq-arrow', theme.accent);
    set('--coord-l', theme.coord_l);
    set('--coord-d', theme.coord_d);
    this._updateSquareStates();
  }

  _updateSquareStates() {
    const currentTargets = this.selected ? targetsForSquare(this.legalTargets, this.selected) : [];
    const targetMap = new Map(currentTargets.map((t) => [t.to, t]));
    for (const [sq, btn] of this.squares) {
      const selected = this.selected === sq;
      const target = targetMap.get(sq);
      const isLast = Boolean(this.lastMove && (this.lastMove.from === sq || this.lastMove.to === sq));
      const isCheck = this.checkSquare === sq;
      btn.classList.toggle('is-selected', selected);
      btn.classList.toggle('is-last', isLast);
      btn.classList.toggle('is-check', isCheck);
      btn.classList.toggle('is-legal', Boolean(target));
      btn.classList.toggle('is-capture', Boolean(target && target.capture));
      btn.classList.toggle('is-focus', this.focusSquare === sq);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.setAttribute('aria-label', squareLabel(sq, {
        piece: this.pieces[sq],
        selected,
        check: isCheck,
        legal: Boolean(target),
        capture: Boolean(target && target.capture),
      }));
    }
  }
}

