/**
 * Optional 3D board (Tempo Monolith) for the Play screen.
 *
 * Three.js + GLTFLoader are imported lazily via the import map only when the
 * user enables 3D, so the 2D board never waits for WebGL. The 3D layer renders
 * the same game state the accessible 2D grid owns; clicks raycast a single
 * board plane and forward to the 2D board's move-intent handler.
 */
import { clear } from './ui.js';
import {
  pieceInfo,
  squareToCoords,
  coordsToSquare,
  rgba,
} from './board-model.js';

const PIECE_FILES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const DEFAULT_THEME = {
  light: '#5B6E80', dark: '#2A3745', select: '#E9B35B', last: '#E9B35B',
  check: '#F07171', accent: '#33D6C2', dot: '#33D6C2', ring: '#33D6C2', shapeCues: false,
};

export function softwareWebGL() {
  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2');
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '');
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
    return /swiftshader|llvmpipe|software|basic render/i.test(name);
  } catch {
    return false;
  }
}

export function webgl2Available() {
  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2');
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
    return true;
  } catch {
    return false;
  }
}

export class Board3D {
  constructor(container, options = {}) {
    this.container = container;
    this.options = {
      themesData: null,
      theme: 'midnight',
      onSquare: null,
      onContextLost: null,
      onStats: null,
      onCamera: null,
      ...options,
    };
    this.THREE = null;
    this.renderer = null;
    this.mounted = false;
    this.disposed = false;
    this.state = null;
    this.themeName = this.options.theme;
    this.pieceGeometries = new Map();
    this.materials = {};
    this.pieceCount = 0;
    this.cameraPreset = 'white';
    this.orbit = { azimuth: 0, polar: 0.62, radius: 13.0, targetY: 0.35 };
    this.stats = { fps: 0, drawCalls: 0, triangles: 0 };
    this.frames = 0;
    this.renderCount = 0;
    this.needsRender = false;
    this.fpsWindowStart = 0;
    this.fpsWarmedUp = false;
    this.pointers = new Map();
    this.drag = null;
    this.overlayDirty = true;
    this.raf = null;
    this.bound = {};
  }

  async mount({ canvas, overlay }) {
    this.canvas = canvas;
    this.overlay = overlay;
    if (!webgl2Available()) {
      const err = new Error('WebGL2 is not available');
      err.code = 'no_webgl2';
      throw err;
    }
    const THREE = await import('three');
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    this.THREE = THREE;
    const loader = new GLTFLoader();
    this.softwareRenderer = softwareWebGL();
    this.internalScale = this.softwareRenderer ? 0.65 : 1;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: !this.softwareRenderer,
        alpha: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true,
      });
    } catch (error) {
      const err = new Error('Could not start WebGL2 renderer');
      err.code = 'no_webgl2';
      err.cause = error;
      throw err;
    }
    this.renderer = renderer;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2) * this.internalScale);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this._cssVar('--color-bg', '#0C1218'));
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 120);
    this.cameraPreset = 'white';
    this._applyOrbit();

    const hemi = new THREE.HemisphereLight(0xe8f2ff, 0x1a2028, 1.15);
    const key = new THREE.DirectionalLight(0xfff1dc, 2.4);
    key.position.set(5, 9, 7);
    const rim = new THREE.DirectionalLight(0x9fc8ff, 0.9);
    rim.position.set(-6, 5, -7);
    this.scene.add(hemi, key, rim);

    const base = '/assets/3d/';
    const [boardGltf, ...pieceGltfs] = await Promise.all([
      loader.loadAsync(`${base}board.glb`),
      ...['p', 'n', 'b', 'r', 'q', 'k'].map((type) => loader.loadAsync(`${base}pieces/${PIECE_FILES[type]}.glb`)),
    ]);
    if (this.disposed) return;

    // Normalise the board GLB (millimetres + Z-up rotation baked in its nodes).
    const boardRoot = boardGltf.scene;
    boardRoot.updateMatrixWorld(true);
    const bbox = new THREE.Box3().setFromObject(boardRoot);
    const size = bbox.getSize(new THREE.Vector3());
    const center = bbox.getCenter(new THREE.Vector3());
    const boardWidth = Math.max(size.x, size.z) || 1;
    const worldScale = 8 / boardWidth;
    this.worldScale = worldScale;
    boardRoot.scale.setScalar(worldScale);
    boardRoot.position.set(-center.x * worldScale, -bbox.min.y * worldScale, -center.z * worldScale);
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x18222d, roughness: 0.62, metalness: 0.08 });
    this.frameMaterial = frameMat;
    boardRoot.traverse((obj) => {
      if (obj.isMesh) obj.material = frameMat;
    });
    this.boardTopY = bbox.max.y * worldScale;
    this.boardRoot = boardRoot;
    this.scene.add(boardRoot);
    this._createBoardTop();

    // Piece geometries in metres (base at y=0); one shared material per side.
    const types = ['p', 'n', 'b', 'r', 'q', 'k'];
    pieceGltfs.forEach((gltf, index) => {
      const type = types[index];
      const root = gltf.scene;
      root.updateMatrixWorld(true);
      const geometries = [];
      root.traverse((obj) => {
        if (obj.isMesh) {
          const geometry = obj.geometry.clone();
          geometry.applyMatrix4(obj.matrixWorld);
          geometries.push(geometry);
        }
      });
      this.pieceGeometries.set(type, geometries);
    });
    this.materials = {
      w: new THREE.MeshStandardMaterial({ color: 0xf4efe4, roughness: 0.55, metalness: 0.0 }),
      b: new THREE.MeshStandardMaterial({ color: 0x1d242c, roughness: 0.42, metalness: 0.0 }),
    };
    this.piecesGroup = new THREE.Group();
    this.scene.add(this.piecesGroup);

    this.bound.contextLost = (event) => {
      event.preventDefault();
      this._stopLoop();
      if (typeof this.options.onContextLost === 'function') this.options.onContextLost();
    };
    canvas.addEventListener('webglcontextlost', this.bound.contextLost, false);
    this._bindPointer(canvas);

    this.bound.resize = () => this.resize();
    window.addEventListener('resize', this.bound.resize);
    if (window.ResizeObserver) {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.container);
    }
    this.resize();
    this.mounted = true;
    this.needsRender = true;
    if (this.state) this._applyState();
    this._renderFrame(performance.now());
    this._startLoop();
    return this;
  }

  _cssVar(name, fallback) {
    try {
      const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return value || fallback;
    } catch {
      return fallback;
    }
  }

  _theme() {
    const themes = this.options.themesData?.themes || {};
    return themes[this.themeName] || themes.midnight || DEFAULT_THEME;
  }

  _createBoardTop() {
    const THREE = this.THREE;
    const theme = this._theme();
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 1024;
    const ctx = canvas.getContext('2d');
    const cell = 128;
    for (let file = 0; file < 8; file += 1) {
      for (let rank = 0; rank < 8; rank += 1) {
        const light = (file + rank) % 2 === 1;
        ctx.fillStyle = light ? theme.light : theme.dark;
        ctx.fillRect(file * cell, (7 - rank) * cell, cell, cell);
      }
    }
    // subtle edge inlay in the theme accent
    ctx.strokeStyle = rgba(theme.accent, 0.55);
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, 1018, 1018);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const geometry = new THREE.PlaneGeometry(8, 8);
    const material = new THREE.MeshStandardMaterial({ map: texture, roughness: 0.86, metalness: 0.0 });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = this.boardTopY + 0.0025;
    this.boardTopMesh = mesh;
    this.scene.add(mesh);
    this.overlayDirty = true;
  }

  _disposeBoardTop() {
    if (!this.boardTopMesh) return;
    this.scene.remove(this.boardTopMesh);
    this.boardTopMesh.geometry?.dispose();
    this.boardTopMesh.material?.map?.dispose();
    this.boardTopMesh.material?.dispose();
    this.boardTopMesh = null;
  }

  setBoardTheme(name) {
    this.themeName = name || 'midnight';
    if (this.mounted) {
      this._disposeBoardTop();
      this._createBoardTop();
      this.needsRender = true;
      this.overlayDirty = true;
      this._updateOverlay();
    }
  }

  setState(state) {
    this.state = state;
    if (this.mounted) this._applyState();
  }

  _applyState() {
    if (!this.mounted || !this.state) return;
    this._renderPieces(this.state.pieces || {});
    this.needsRender = true;
    this.overlayDirty = true;
    this._updateOverlay();
  }

  _renderPieces(pieces) {
    const THREE = this.THREE;
    while (this.piecesGroup.children.length) this.piecesGroup.remove(this.piecesGroup.children[0]);
    let count = 0;
    for (const [sq, code] of Object.entries(pieces)) {
      const info = pieceInfo(code);
      if (!info) continue;
      const geometries = this.pieceGeometries.get(info.type);
      if (!geometries || !geometries.length) continue;
      const group = new THREE.Group();
      for (const geometry of geometries) {
        const mesh = new THREE.Mesh(geometry, this.materials[info.color]);
        mesh.frustumCulled = false;
        group.add(mesh);
      }
      const { file, rank } = squareToCoords(sq);
      group.position.set(file - 3.5, this.boardTopY, 3.5 - rank);
      group.scale.setScalar(this.worldScale);
      this.piecesGroup.add(group);
      count += 1;
    }
    this.pieceCount = count;
  }

  /* ------------------------------------------------------------ camera */

  _applyOrbit() {
    if (!this.camera) return;
    const { azimuth, polar, radius, targetY } = this.orbit;
    if (this.cameraPreset === 'top') {
      this.camera.up.set(0, 0, -1);
      this.camera.position.set(0, radius, 0.01);
      this.camera.lookAt(0, 0.1, 0);
    } else {
      this.camera.up.set(0, 1, 0);
      const sinP = Math.sin(polar);
      this.camera.position.set(
        radius * sinP * Math.sin(azimuth),
        targetY + radius * Math.cos(polar),
        radius * sinP * Math.cos(azimuth),
      );
      this.camera.lookAt(0, targetY, 0.35);
    }
    this.camera.updateMatrixWorld();
    this.needsRender = true;
    this.overlayDirty = true;
  }

  setCameraPreset(preset) {
    if (!['white', 'black', 'top', 'free'].includes(preset)) return;
    this.cameraPreset = preset;
    if (preset === 'white') this.orbit = { azimuth: 0, polar: 0.62, radius: 13.0, targetY: 0.35 };
    else if (preset === 'black') this.orbit = { azimuth: Math.PI, polar: 0.62, radius: 13.0, targetY: 0.35 };
    else if (preset === 'top') this.orbit = { azimuth: 0, polar: 0.05, radius: 13.4, targetY: 0.1 };
    this._applyOrbit();
    if (typeof this.options.onCamera === 'function') this.options.onCamera(preset);
  }

  _bindPointer(canvas) {
    this.bound.pointerDown = (event) => {
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        /* not supported */
      }
      this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, startX: event.clientX, startY: event.clientY };
    };
    this.bound.pointerMove = (event) => {
      if (!this.drag || this.drag.id !== event.pointerId) return;
      const dx = event.clientX - this.drag.x;
      const dy = event.clientY - this.drag.y;
      if (!this.drag.moved && Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY) > 5) {
        this.drag.moved = true;
        this.cameraPreset = 'free';
      }
      if (this.drag.moved) {
        this.drag.x = event.clientX;
        this.drag.y = event.clientY;
        this.orbit.azimuth -= dx * 0.008;
        this.orbit.polar = Math.max(0.12, Math.min(1.28, this.orbit.polar - dy * 0.006));
        this._applyOrbit();
        if (typeof this.options.onCamera === 'function') this.options.onCamera('free');
      }
    };
    this.bound.pointerUp = (event) => {
      if (!this.drag || this.drag.id !== event.pointerId) return;
      const drag = this.drag;
      this.drag = null;
      this.pointers.delete(event.pointerId);
      if (!drag.moved) {
        const sq = this._pickSquare(event.clientX, event.clientY);
        if (sq && typeof this.options.onSquare === 'function') this.options.onSquare(sq);
      }
    };
    this.bound.pointerCancel = () => {
      this.drag = null;
      this.pointers.clear();
    };
    this.bound.wheel = (event) => {
      event.preventDefault();
      this.orbit.radius = Math.max(8, Math.min(22, this.orbit.radius + Math.sign(event.deltaY) * 0.8));
      this.cameraPreset = 'free';
      this._applyOrbit();
    };
    canvas.addEventListener('pointerdown', this.bound.pointerDown);
    canvas.addEventListener('pointermove', this.bound.pointerMove);
    canvas.addEventListener('pointerup', this.bound.pointerUp);
    canvas.addEventListener('pointercancel', this.bound.pointerCancel);
    canvas.addEventListener('wheel', this.bound.wheel, { passive: false });
  }

  _pickSquare(clientX, clientY) {
    if (!this.THREE || !this.camera || !this.canvas) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const ndc = new this.THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = new this.THREE.Raycaster();
    raycaster.setFromCamera(ndc, this.camera);
    const plane = new this.THREE.Plane(new this.THREE.Vector3(0, 1, 0), -(this.boardTopY || 0));
    const point = new this.THREE.Vector3();
    if (!raycaster.ray.intersectPlane(plane, point)) return null;
    const file = Math.round(point.x + 3.5);
    const rank = Math.round(3.5 - point.z);
    return coordsToSquare(file, rank);
  }

  /* ------------------------------------------------------------ overlay + render */

  _updateOverlay() {
    if (!this.overlay || !this.camera || !this.canvas || !this.state) return;
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || this.container.clientWidth || 600;
    const h = rect.height || this.container.clientHeight || 600;
    if (!w || !h) return;
    const theme = this._theme();
    const state = this.state;
    const THREE = this.THREE;
    const project = (x, y, z) => {
      const v = new THREE.Vector3(x, y, z).project(this.camera);
      return {
        x: Math.round(((v.x * 0.5 + 0.5) * w) * 10) / 10,
        y: Math.round(((1 - (v.y * 0.5 + 0.5)) * h) * 10) / 10,
      };
    };
    const y = (this.boardTopY || 0) + 0.03;
    const squarePoints = (square) => {
      const { file, rank } = squareToCoords(square);
      const x = file - 3.5;
      const z = 3.5 - rank;
      return [
        project(x - 0.5, y, z - 0.5),
        project(x + 0.5, y, z - 0.5),
        project(x + 0.5, y, z + 0.5),
        project(x - 0.5, y, z + 0.5),
      ];
    };
    const pointsAttr = (points) => points.map((p) => `${p.x},${p.y}`).join(' ');
    const center = (square) => {
      const { file, rank } = squareToCoords(square);
      return project(file - 3.5, y, 3.5 - rank);
    };
    const c0 = project(0, y, 0);
    const c1 = project(1, y, 0);
    const sqPx = Math.max(18, Math.hypot(c1.x - c0.x, c1.y - c0.y));
    const parts = [];

    if (state.lastMove) {
      for (const sq of [state.lastMove.from, state.lastMove.to]) {
        if (!sq) continue;
        parts.push(`<polygon points="${pointsAttr(squarePoints(sq))}" fill="${rgba(theme.last, 0.42)}" stroke="${rgba(theme.last, 0.55)}" stroke-width="1.5"/>`);
      }
    }
    if (state.checkSquare) {
      const p = squarePoints(state.checkSquare);
      const c = center(state.checkSquare);
      parts.push(`<polygon points="${pointsAttr(p)}" fill="${rgba(theme.check, 0.22)}" stroke="${theme.check}" stroke-width="4"/>`);
      parts.push(`<circle cx="${c.x}" cy="${c.y}" r="${(sqPx * 0.42).toFixed(1)}" fill="none" stroke="${theme.check}" stroke-width="4"/>`);
      if (theme.shapeCues) {
        const corner = p[2];
        const s = sqPx * 0.24;
        parts.push(`<polygon points="${corner.x},${corner.y} ${corner.x - s},${corner.y} ${corner.x},${corner.y + s}" fill="${theme.check}"/>`);
      }
    }
    if (state.selected) {
      const p = squarePoints(state.selected);
      parts.push(`<polygon points="${pointsAttr(p)}" fill="${rgba(theme.select, theme.shapeCues ? 0.55 : 0.48)}" stroke="${theme.select}" stroke-width="4"/>`);
      const targets = (state.legalTargets && state.legalTargets[state.selected]) || [];
      for (const target of targets) {
        const c = center(target.to);
        if (target.capture) {
          parts.push(`<circle cx="${c.x}" cy="${c.y}" r="${(sqPx * 0.38).toFixed(1)}" fill="none" stroke="${theme.ring}" stroke-width="4"/>`);
        } else {
          parts.push(`<circle cx="${c.x}" cy="${c.y}" r="${(sqPx * 0.17).toFixed(1)}" fill="${theme.dot}" stroke="${rgba('#000000', 0.25)}" stroke-width="1"/>`);
        }
      }
    }
    if (state.focusSquare) {
      const p = squarePoints(state.focusSquare);
      parts.push(`<polygon points="${pointsAttr(p)}" fill="none" stroke="${theme.accent}" stroke-width="3" stroke-dasharray="6 4"/>`);
    }
    for (const arrow of state.arrows || []) {
      const a = center(arrow.from);
      const b = center(arrow.to);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const px = -uy;
      const py = ux;
      const sx = a.x + ux * sqPx * 0.22;
      const sy = a.y + uy * sqPx * 0.22;
      const ex = b.x - ux * sqPx * 0.2;
      const ey = b.y - uy * sqPx * 0.2;
      const head = sqPx * 0.34;
      const half = sqPx * 0.2;
      const bx = ex - ux * head;
      const by = ey - uy * head;
      const color = arrow.color || theme.accent;
      parts.push(`<circle cx="${a.x}" cy="${a.y}" r="${(sqPx * 0.07).toFixed(1)}" fill="${color}"/>`);
      parts.push(`<line x1="${sx}" y1="${sy}" x2="${bx + ux * 4}" y2="${by + uy * 4}" stroke="${color}" stroke-width="${Math.max(4, sqPx * 0.14).toFixed(1)}" stroke-linecap="round"/>`);
      parts.push(`<polygon points="${ex},${ey} ${bx + px * half},${by + py * half} ${bx - px * half},${by - py * half}" fill="${color}"/>`);
    }
    this.overlay.setAttribute('viewBox', `0 0 ${w} ${h}`);
    this.overlay.innerHTML = parts.join('');
    this.overlayDirty = false;
  }

  resize() {
    if (!this.renderer || !this.canvas) return;
    const width = Math.max(1, this.canvas.clientWidth || this.container.clientWidth || 1);
    const height = Math.max(1, this.canvas.clientHeight || this.container.clientHeight || 1);
    this.renderer.setSize(width, height, false);
    this.needsRender = true;
    if (this.camera) {
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
    }
    this.overlayDirty = true;
  }

  _startLoop() {
    this._stopLoop();
    const loop = (ts) => {
      if (this.disposed) return;
      this.raf = window.requestAnimationFrame(loop);
      if (document.hidden) return;
      this._renderFrame(ts);
    };
    this.raf = window.requestAnimationFrame(loop);
  }

  _stopLoop() {
    if (this.raf) window.cancelAnimationFrame(this.raf);
    this.raf = null;
  }

  _renderFrame(ts) {
    if (!this.renderer || !this.scene || !this.camera) return;
    if (this.needsRender) {
      this.renderer.render(this.scene, this.camera);
      this.needsRender = false;
      this.renderCount += 1;
    }
    if (this.overlayDirty) this._updateOverlay();
    this.frames += 1;
    if (!this.fpsWindowStart) this.fpsWindowStart = ts;
    const elapsed = ts - this.fpsWindowStart;
    if (elapsed >= 500) {
      if (!this.fpsWarmedUp) {
        // Skip the first window: shader compilation and GLB upload skew it.
        this.fpsWarmedUp = true;
        this.frames = 0;
        this.fpsWindowStart = ts;
        return;
      }
      this.stats.fps = Math.round((this.frames * 1000) / elapsed);
      this.stats.drawCalls = this.renderer.info.render.calls;
      this.stats.triangles = this.renderer.info.render.triangles;
      this.frames = 0;
      this.fpsWindowStart = ts;
      if (typeof this.options.onStats === 'function') {
        this.options.onStats({ ...this.stats, pieces: this.pieceCount, preset: this.cameraPreset });
      }
    }
  }

  loseContext() {
    if (!this.renderer) return false;
    try {
      const gl = this.renderer.getContext();
      const ext = gl.getExtension('WEBGL_lose_context');
      if (ext) {
        ext.loseContext();
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  dispose() {
    this.disposed = true;
    this.mounted = false;
    this._stopLoop();
    if (this.resizeObserver) {
      try {
        this.resizeObserver.disconnect();
      } catch {
        /* ignore */
      }
      this.resizeObserver = null;
    }
    if (this.canvas) {
      if (this.bound.contextLost) this.canvas.removeEventListener('webglcontextlost', this.bound.contextLost, false);
      if (this.bound.pointerDown) this.canvas.removeEventListener('pointerdown', this.bound.pointerDown);
      if (this.bound.pointerMove) this.canvas.removeEventListener('pointermove', this.bound.pointerMove);
      if (this.bound.pointerUp) this.canvas.removeEventListener('pointerup', this.bound.pointerUp);
      if (this.bound.pointerCancel) this.canvas.removeEventListener('pointercancel', this.bound.pointerCancel);
      if (this.bound.wheel) this.canvas.removeEventListener('wheel', this.bound.wheel);
    }
    if (this.bound.resize) window.removeEventListener('resize', this.bound.resize);
    this._disposeBoardTop();
    for (const list of this.pieceGeometries.values()) {
      for (const geometry of list) geometry.dispose?.();
    }
    this.pieceGeometries.clear();
    for (const material of Object.values(this.materials)) material.dispose?.();
    this.frameMaterial?.dispose?.();
    if (this.boardRoot) this.scene?.remove(this.boardRoot);
    if (this.renderer) {
      try {
        this.renderer.dispose();
      } catch {
        /* ignore */
      }
    }
    if (this.overlay) clear(this.overlay);
    this.renderer = null;
    this.scene = null;
    this.camera = null;
  }
}
