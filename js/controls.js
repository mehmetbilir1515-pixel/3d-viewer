// CAD-style navigation for touch, pen and mouse.
// One finger / left mouse: rotate (free trackball or turntable) · Two fingers: pan + pinch zoom
// Right/middle mouse or Shift+drag: pan · Wheel: zoom to cursor · Tap / double-tap / long-press events.
import * as THREE from 'three';

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);

export class CadControls extends EventTarget {
  constructor(viewer, dom) {
    super();
    this.viewer = viewer;
    this.dom = dom;
    this.target = new THREE.Vector3();
    this.quat = new THREE.Quaternion();
    this.distance = 10;
    this.minDistance = 1e-3;
    this.maxDistance = 1e6;
    this.mode = 'free';
    this.enabled = true;
    this.rotateSpeed = 0.0085;
    this.longPressEnabled = false;
    this.pointers = new Map();
    this.state = 'idle';
    this.anim = null;
    this.inertia = null;
    this.lastTap = null;
    this._bind();
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  _bind() {
    const d = this.dom;
    d.addEventListener('pointerdown', (e) => this._down(e));
    d.addEventListener('pointermove', (e) => this._move(e));
    d.addEventListener('pointerup', (e) => this._up(e));
    d.addEventListener('pointercancel', (e) => this._up(e, true));
    d.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !this.pointers.size) this._emit('hoverend'); });
    d.addEventListener('wheel', (e) => this._wheel(e), { passive: false });
    d.addEventListener('contextmenu', (e) => e.preventDefault());
    // iOS Safari page-zoom gestures
    ['gesturestart', 'gesturechange', 'gestureend'].forEach((t) => d.addEventListener(t, (e) => e.preventDefault()));
  }

  _down(e) {
    if (!this.enabled) return;
    this.stopInertia();
    this.stopAnimation();
    this.dom.setPointerCapture?.(e.pointerId);
    const p = { id: e.pointerId, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t0: performance.now(), type: e.pointerType, button: e.button, shift: e.shiftKey, lx: e.clientX, ly: e.clientY, lt: performance.now() };
    this.pointers.set(e.pointerId, p);
    clearTimeout(this.lpTimer);
    if (this.pointers.size === 1) {
      this.state = 'pending';
      this.vel = { x: 0, y: 0 };
      if (this.longPressEnabled && e.pointerType !== 'mouse') {
        this.lpTimer = setTimeout(() => {
          if (this.state === 'pending') {
            this.state = 'press';
            this._emit('pressstart', { x: p.x, y: p.y });
          }
        }, 330);
      }
    } else if (this.pointers.size === 2) {
      if (this.state === 'press') this._emit('presscancel');
      const [a, b] = [...this.pointers.values()];
      this.state = 'pinch';
      this.pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
      this._emit('start');
    } else {
      this.state = 'none';
    }
  }

  _move(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'mouse' && this.enabled) this._emit('hover', { x: e.clientX, y: e.clientY });
      return;
    }
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    const moved = Math.hypot(p.x - p.sx, p.y - p.sy);
    const slop = p.type === 'mouse' ? 3 : 8;
    if (this.state === 'pending' && moved > slop) {
      clearTimeout(this.lpTimer);
      const pan = p.type === 'mouse' && (p.button === 1 || p.button === 2 || p.shift);
      this.state = pan ? 'pan' : 'rotate';
      this._emit('start');
    }
    if (this.state === 'press') { this._emit('pressmove', { x: p.x, y: p.y }); return; }
    if (this.state === 'rotate') {
      this.rotate(dx, dy);
      const now = performance.now(), dt = Math.max(1, now - p.lt);
      this.vel = { x: 0.8 * (dx / dt) + 0.2 * (this.vel?.x || 0), y: 0.8 * (dy / dt) + 0.2 * (this.vel?.y || 0) };
      p.lt = now;
    } else if (this.state === 'pan') {
      this.pan(dx, dy);
    } else if (this.state === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      if (this.pinch.dist > 0 && dist > 0) this.zoomAt(this.pinch.dist / dist, cx, cy);
      this.pan(cx - this.pinch.cx, cy - this.pinch.cy);
      this.pinch = { dist, cx, cy };
    }
  }

  _up(e, cancelled = false) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    this.pointers.delete(e.pointerId);
    clearTimeout(this.lpTimer);
    const dur = performance.now() - p.t0;
    if (this.state === 'pending' && !cancelled && dur < 450) {
      const now = performance.now();
      const isDouble = this.lastTap && now - this.lastTap.t < 320 && Math.hypot(p.x - this.lastTap.x, p.y - this.lastTap.y) < 30;
      this._emit('tap', { x: p.x, y: p.y, type: p.type, button: p.button });
      if (isDouble) { this._emit('doubletap', { x: p.x, y: p.y }); this.lastTap = null; }
      else this.lastTap = { t: now, x: p.x, y: p.y };
    } else if (this.state === 'press') {
      this._emit(cancelled ? 'presscancel' : 'pressend', { x: p.x, y: p.y });
    } else if (this.state === 'rotate') {
      const sp = Math.hypot(this.vel.x, this.vel.y);
      if (sp > 0.25 && performance.now() - p.lt < 60 && !matchMedia('(prefers-reduced-motion: reduce)').matches) this.startInertia(this.vel.x * 16, this.vel.y * 16);
      this._emit('end');
    } else if (this.state === 'pan' || this.state === 'pinch') {
      this._emit('end');
    }
    if (this.pointers.size === 0) this.state = 'idle';
    else if (this.state === 'pinch') this.state = 'none';
  }

  _wheel(e) {
    if (!this.enabled) return;
    e.preventDefault();
    this.stopInertia();
    this.stopAnimation();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 32; else if (e.deltaMode === 2) dy *= 400;
    if (e.ctrlKey) dy *= 3; // trackpad pinch
    this.zoomAt(Math.exp(dy * 0.0013), e.clientX, e.clientY);
    clearTimeout(this.wheelEnd);
    this._emit('start');
    this.wheelEnd = setTimeout(() => this._emit('end'), 160);
  }

  // ---------------------------------------------------------------- operations
  rotate(dx, dy) {
    const k = this.rotateSpeed;
    if (this.mode === 'turntable') {
      _q.setFromAxisAngle(Y, -dx * k);
      this.quat.premultiply(_q);
      _q.setFromAxisAngle(X, -dy * k);
      this.quat.multiply(_q);
    } else {
      _q.setFromAxisAngle(Y, -dx * k);
      this.quat.multiply(_q);
      _q.setFromAxisAngle(X, -dy * k);
      this.quat.multiply(_q);
    }
    this.quat.normalize();
    this.update();
  }

  roll(rad) {
    _q.setFromAxisAngle(Z, rad);
    this.quat.multiply(_q).normalize();
    this.update();
  }

  worldPerPixel() {
    const h = this.dom.clientHeight || 1;
    return (2 * this.distance * Math.tan(THREE.MathUtils.degToRad(this.viewer.fov / 2))) / h;
  }

  pan(dx, dy) {
    this.viewer.fitted = false;
    const w = this.worldPerPixel();
    const right = _v.set(1, 0, 0).applyQuaternion(this.quat);
    this.target.addScaledVector(right, -dx * w);
    const up = _v.set(0, 1, 0).applyQuaternion(this.quat);
    this.target.addScaledVector(up, dy * w);
    this.update();
  }

  zoomAt(factor, clientX, clientY) {
    this.viewer.fitted = false;
    const nd =THREE.MathUtils.clamp(this.distance * factor, this.minDistance, this.maxDistance);
    factor = nd / this.distance;
    if (clientX !== undefined) {
      const r = this.dom.getBoundingClientRect();
      // relative to where the orbit target is drawn (it moves off-centre while a panel is open)
      const sh = this.viewer.viewShift || { x: 0, y: 0 };
      const nx = ((clientX - r.left - sh.x) / r.width) * 2 - 1, ny = -(((clientY - r.top + sh.y) / r.height) * 2 - 1);
      const halfH = this.distance * Math.tan(THREE.MathUtils.degToRad(this.viewer.fov / 2));
      const halfW = halfH * (r.width / r.height);
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.quat);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.quat);
      const P = this.target.clone().addScaledVector(right, nx * halfW).addScaledVector(up, ny * halfH);
      this.target.sub(P).multiplyScalar(factor).add(P);
    }
    this.distance = nd;
    this.update();
  }

  update() {
    this.viewer.syncCamera();
    this._emit('change');
  }

  // ---------------------------------------------------------------- animation
  animateTo({ quat, target, distance }, ms = 380) {
    this.stopInertia();
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const from = { q: this.quat.clone(), t: this.target.clone(), d: this.distance };
    const to = { q: (quat || this.quat).clone(), t: (target || this.target).clone(), d: distance || this.distance };
    this.animTo = to;
    if (reduce || ms <= 0) {
      this.anim = null; // an instant jump must also cancel any animation still running
      this.quat.copy(to.q); this.target.copy(to.t); this.distance = to.d;
      this.update();
      return;
    }
    const t0 = performance.now();
    this.anim = (now) => {
      let k = Math.min(1, (now - t0) / ms);
      const e = 1 - Math.pow(1 - k, 3);
      this.quat.slerpQuaternions(from.q, to.q, e);
      this.target.lerpVectors(from.t, to.t, e);
      this.distance = Math.exp(THREE.MathUtils.lerp(Math.log(from.d), Math.log(to.d), e));
      this.update();
      if (k >= 1) { this.anim = null; this._emit('end'); }
    };
    this._emit('start');
  }

  stopAnimation() { if (this.anim) { this.anim = null; this._emit('end'); } }

  startInertia(vx, vy) {
    this.inertia = { vx, vy };
  }
  stopInertia() { this.inertia = null; }

  /** called every frame by the viewer; returns true while something is moving */
  tick(now) {
    if (this.anim) { this.anim(now); return true; }
    if (this.inertia) {
      const i = this.inertia;
      i.vx *= 0.9; i.vy *= 0.9;
      if (Math.hypot(i.vx, i.vy) < 0.15) { this.inertia = null; this._emit('end'); return false; }
      this.rotate(i.vx, i.vy);
      return true;
    }
    return false;
  }
}
