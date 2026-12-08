// Measure tool modelled on eDrawings / SOLIDWORKS "Measure":
// smart entity selection (vertex / edge / face), point-to-point and 3-point angle modes,
// results with Ø / R prefixes (ISO 129), dX/dY/dZ legs and pinned dimensions.
import * as THREE from 'three';
import { angleDeg, pointLineFoot, closestSegSeg, closestLineLine, minDistSets } from './geom.js';
import { SEL_COLORS } from './viewer.js';

const KIND_KEY = {
  point: 'ent.point', vertex: 'ent.vertex', section: 'ent.section', line: 'ent.line', circle: 'ent.circle', arc: 'ent.arc', curve: 'ent.curve',
  plane: 'ent.plane', cylinder: 'ent.cylinder', sphere: 'ent.sphere', curved: 'ent.curved',
};

export class MeasureTool extends EventTarget {
  constructor(viewer, { labelsEl, t, fmt }) {
    super();
    this.v = viewer;
    this.labelsEl = labelsEl;
    this.t = t;
    this.fmt = fmt;
    this.mode = 'smart';
    this.active = false;
    this.sel = [];
    this.rows = [];
    this.current = { objs: [], labels: [] };
    this.pinned = [];
    this.showXYZ = false;
    viewer.addEventListener('render', () => this._updateLabels());
    viewer.addEventListener('transform', () => this.clear());
    viewer.addEventListener('upaxis', () => { this.clear(); this.clearPinned(); });
    viewer.addEventListener('model', () => { this.clear(); this.clearPinned(); });
  }

  setActive(on) {
    this.active = on;
    if (!on) { this.v.clearHighlight('hover'); }
  }

  setMode(m) { this.mode = m; this.clear(); }

  maxSel() { return this.mode === 'angle' ? 3 : 2; }

  // ---------------------------------------------------------------- entities
  toEntity(pick) {
    if (!pick) return null;
    const v = this.v, p = pick.part;
    const pointOnly = this.mode !== 'smart' || pick.type === 'section' || pick.type === 'vertex' || !p || !p.topo;
    const M = p ? new THREE.Matrix4().copy(v.root.matrixWorld).invert().multiply(p.mesh.matrixWorld) : null;
    const tp = (x) => x.clone().applyMatrix4(M);
    const td = (x) => x.clone().transformDirection(M);
    if (pointOnly || pick.type === 'face' && pick.region < 0) {
      const kind = pick.type === 'vertex' ? 'vertex' : pick.type === 'section' ? 'section' : 'point';
      return { type: 'point', kind, part: p, p: v.worldToModel(pick.point), anchorW: pick.point.clone(), pick: { ...pick, type: pick.type === 'vertex' ? 'vertex' : 'point' }, key: `pt:${pick.point.toArray().map((x) => x.toFixed(6)).join(',')}` };
    }
    if (pick.type === 'edge') {
      const info = p.topo.chainInfo(pick.chain);
      const e = { type: 'edge', kind: info.kind, part: p, chain: pick.chain, length: info.length, pts: info.pts.map(tp), pick, key: `e:${p.index}:${pick.chain}` };
      if (info.kind === 'line') Object.assign(e, { p0: tp(info.p0), p1: tp(info.p1), dir: td(info.dir) });
      if (info.center) Object.assign(e, { center: tp(info.center), radius: info.radius, normal: td(info.normal) });
      if (info.kind === 'arc') Object.assign(e, { sweep: info.sweep, chord: info.chord });
      e.anchorW = v.modelToWorld(e.center || e.pts[Math.floor(e.pts.length / 2)]);
      e.mid = e.kind === 'line' ? e.p0.clone().add(e.p1).multiplyScalar(0.5) : e.pts[Math.floor(e.pts.length / 2)].clone();
      return e;
    }
    if (pick.type === 'face') {
      const info = p.topo.faceInfo(pick.region);
      const e = { type: 'face', kind: info.kind, part: p, region: pick.region, area: info.area, perimeter: info.perimeter, centroid: tp(info.centroid), pts: info.points.map(tp), pick, key: `f:${p.index}:${pick.region}` };
      if (info.kind === 'plane') Object.assign(e, { normal: td(info.normal), point: tp(info.point) });
      if (info.kind === 'cylinder') Object.assign(e, { axis: td(info.axis), center: tp(info.center), radius: info.radius, height: info.height });
      if (info.kind === 'sphere') Object.assign(e, { center: tp(info.center), radius: info.radius });
      e.anchorW = pick.point.clone();
      e.hitModel = v.worldToModel(pick.point);
      return e;
    }
    return null;
  }

  // ---------------------------------------------------------------- interaction
  preview(pick) {
    if (!pick) { this.v.clearHighlight('hover'); return null; }
    const ent = this.toEntity(pick);
    if (!ent) { this.v.clearHighlight('hover'); return null; }
    this.v.highlight('hover', ent.type === 'point' ? { type: 'point', point: pick.point } : pick, '#ffe08a');
    return ent;
  }

  select(pick) {
    this.v.clearHighlight('hover');
    const ent = this.toEntity(pick);
    if (!ent) { if (this.sel.length) this.clear(); return; }
    const existing = this.sel.findIndex((s) => s.key === ent.key);
    if (existing >= 0 && this.mode === 'smart') {
      this.sel.splice(existing, 1);
    } else {
      if (this.sel.length >= this.maxSel()) this.sel = [];
      this.sel.push(ent);
    }
    navigator.vibrate?.(8);
    this.refresh();
  }

  removeAt(i) { this.sel.splice(i, 1); this.refresh(); }

  clear() {
    this.sel = [];
    this.refresh();
  }

  refresh() {
    for (let i = 0; i < 3; i++) this.v.clearHighlight('sel' + i);
    this.sel.forEach((e, i) => {
      const h = e.type === 'point' ? { type: 'point', point: e.anchorW } : e.pick;
      this.v.highlight('sel' + i, h, '#' + SEL_COLORS[i].getHexString());
    });
    this._clearGroup(this.current);
    this.current = { objs: [], labels: [] };
    this.rows = this._compute(this.current);
    this.v.requestRender();
    this.dispatchEvent(new Event('change'));
  }

  pin() {
    if (!this.current.labels.length && !this.current.objs.length) return false;
    this.current.labels.forEach((l) => l.el.classList.add('pinned'));
    this.pinned.push(this.current);
    this.current = { objs: [], labels: [] };
    this.sel = [];
    for (let i = 0; i < 3; i++) this.v.clearHighlight('sel' + i);
    this.rows = [];
    this.dispatchEvent(new Event('change'));
    return true;
  }

  clearPinned() {
    for (const g of this.pinned) this._clearGroup(g);
    this.pinned = [];
    this.v.requestRender();
  }

  setShowXYZ(on) { this.showXYZ = on; this.refresh(); }

  // ---------------------------------------------------------------- drawing helpers
  _line(group, a, b, color = '#10301f', width = 2.2) {
    const A = this.v.modelToWorld(a), B = this.v.modelToWorld(b);
    const l = this.v.fatLines([A.x, A.y, A.z, B.x, B.y, B.z], new THREE.Color(color), width, false);
    l.renderOrder = 1000;
    this.v.overlay.add(l);
    group.objs.push(l);
  }
  _dots(group, pts, color = '#10301f') {
    const d = this.v.dots(pts.map((p) => this.v.modelToWorld(p)), new THREE.Color(color), 9);
    this.v.overlay.add(d);
    group.objs.push(d);
  }
  _label(group, posModel, text, cls = '') {
    const el = document.createElement('div');
    el.className = 'dim-label ' + cls;
    el.textContent = text;
    this.labelsEl.appendChild(el);
    group.labels.push({ el, w: this.v.modelToWorld(posModel) });
  }
  _clearGroup(g) {
    for (const o of g.objs) { o.parent?.remove(o); o.geometry?.dispose(); o.material?.dispose(); }
    for (const l of g.labels) l.el.remove();
    g.objs = []; g.labels = [];
  }
  _updateLabels() {
    const all = [...this.pinned, this.current];
    for (const g of all) for (const l of g.labels) {
      const s = this.v.project(l.w);
      if (!s.visible) { l.el.style.display = 'none'; continue; }
      l.el.style.display = '';
      l.el.style.transform = `translate(${s.x}px, ${s.y}px) translate(-50%, -50%)`;
      l.el.dataset.x = s.x; l.el.dataset.y = s.y;
    }
    // selection badges
    if (!this.badges) this.badges = [];
    this.sel.forEach((e, i) => {
      let b = this.badges[i];
      if (!b) { b = document.createElement('div'); b.className = 'sel-badge b' + (i + 1); b.textContent = i + 1; this.labelsEl.appendChild(b); this.badges[i] = b; }
      const s = this.v.project(e.anchorW);
      b.style.display = s.visible ? '' : 'none';
      b.style.left = s.x + 'px'; b.style.top = s.y + 'px';
    });
    for (let i = this.sel.length; i < this.badges.length; i++) this.badges[i].style.display = 'none';
  }

  _xyz(group, a, b) {
    if (!this.showXYZ) return;
    const f = this.fmt;
    const p1 = new THREE.Vector3(b.x, a.y, a.z), p2 = new THREE.Vector3(b.x, b.y, a.z);
    if (Math.abs(b.x - a.x) > 1e-9) { this._line(group, a, p1, '#d0342c', 1.6); this._label(group, a.clone().add(p1).multiplyScalar(0.5), 'dX ' + f.len(b.x - a.x), 'dx'); }
    if (Math.abs(b.y - a.y) > 1e-9) { this._line(group, p1, p2, '#23963c', 1.6); this._label(group, p1.clone().add(p2).multiplyScalar(0.5), 'dY ' + f.len(b.y - a.y), 'dy'); }
    if (Math.abs(b.z - a.z) > 1e-9) { this._line(group, p2, b, '#2a6fdb', 1.6); this._label(group, p2.clone().add(b).multiplyScalar(0.5), 'dZ ' + f.len(b.z - a.z), 'dz'); }
  }

  // ---------------------------------------------------------------- computation
  _compute(g) {
    const t = this.t, f = this.fmt;
    const rows = [];
    const S = this.sel;
    if (!S.length) return rows;
    const dimColor = this.v.opts.darkBg ? '#f3f1e8' : '#10301f';

    if (this.mode === 'angle') {
      S.forEach((e, i) => rows.push({ head: `${t('r.selection', { n: i + 1 })} · ${t(KIND_KEY[e.kind])}` }, ...coordRows(e.p, t, f)));
      if (S.length === 3) {
        const [A, B, C] = S.map((e) => e.p);
        const ang = angleDeg(A.clone().sub(B), C.clone().sub(B));
        rows.unshift({ label: t('r.angle'), value: f.angle(ang), primary: true });
        this._line(g, B, A, dimColor); this._line(g, B, C, dimColor);
        this._dots(g, [A, B, C], dimColor);
        const bis = A.clone().sub(B).normalize().add(C.clone().sub(B).normalize()).normalize();
        const r = Math.min(A.distanceTo(B), C.distanceTo(B)) * 0.3;
        this._label(g, B.clone().addScaledVector(bis, r), '∠ ' + f.angle(ang));
      } else if (S.length === 2) {
        this._line(g, S[0].p, S[1].p, dimColor);
      }
      return rows;
    }

    if (S.length === 1) {
      const e = S[0];
      rows.push({ head: `${t(KIND_KEY[e.kind])}${e.part && this.v.parts.length > 1 ? ' · ' + e.part.name : ''}` });
      rows.push(...singleRows(e, t, f));
      const lbl = singleLabel(e, f);
      if (lbl) this._label(g, lbl.at, lbl.text);
      return rows;
    }

    // two selections
    const [A, B] = S;
    const res = pairResult(A, B, t, f);
    rows.push({ head: t('r.between') }, ...res.rows);
    if (res.seg) {
      const [a, b] = res.seg;
      if (a.distanceTo(b) > 1e-12) {
        this._line(g, a, b, dimColor);
        this._dots(g, [a, b], dimColor);
        this._xyz(g, a, b);
      }
      this._label(g, a.clone().add(b).multiplyScalar(0.5), res.label);
    } else if (res.labelAt) this._label(g, res.labelAt, res.label);
    S.forEach((e, i) => {
      rows.push({ head: `${t('r.selection', { n: i + 1 })} · ${t(KIND_KEY[e.kind])}` });
      rows.push(...singleRows(e, t, f, true));
    });
    return rows;
  }
}

// =====================================================================================
function coordRows(p, t, f) {
  return [
    { label: 'X', value: f.len(p.x), cls: 'dx' },
    { label: 'Y', value: f.len(p.y), cls: 'dy' },
    { label: 'Z', value: f.len(p.z), cls: 'dz' },
  ];
}

function singleRows(e, t, f, brief = false) {
  const r = [];
  const P = (k, v, primary) => r.push({ label: t(k), value: v, primary: primary && !brief });
  switch (e.kind) {
    case 'point': case 'vertex': case 'section':
      r.push(...coordRows(e.p, t, f)); break;
    case 'line':
      P('r.length', f.len(e.length), true); break;
    case 'circle':
      P('r.diameter', 'Ø ' + f.len(e.radius * 2), true);
      P('r.radius', 'R ' + f.len(e.radius));
      if (!brief) { P('r.circumference', f.len(e.length)); P('r.center', f.pt(e.center)); }
      break;
    case 'arc':
      P('r.radius', 'R ' + f.len(e.radius), true);
      P('r.diameter', 'Ø ' + f.len(e.radius * 2));
      if (!brief) { P('r.arcLength', f.len(e.length)); P('r.sweep', f.angle(e.sweep)); P('r.chord', f.len(e.chord)); P('r.center', f.pt(e.center)); }
      break;
    case 'curve':
      P('r.length', f.len(e.length), true); break;
    case 'plane':
      P('r.area', f.area(e.area), true);
      if (!brief) P('r.perimeter', f.len(e.perimeter));
      break;
    case 'cylinder':
      P('r.diameter', 'Ø ' + f.len(e.radius * 2), true);
      P('r.radius', 'R ' + f.len(e.radius));
      if (!brief) { P('r.area', f.area(e.area)); P('r.length', f.len(e.height)); }
      break;
    case 'sphere':
      P('r.diameter', 'SØ ' + f.len(e.radius * 2), true);
      P('r.radius', 'SR ' + f.len(e.radius));
      if (!brief) P('r.area', f.area(e.area));
      break;
    default:
      P('r.area', f.area(e.area), true);
      if (!brief && e.perimeter) P('r.perimeter', f.len(e.perimeter));
  }
  return r;
}

function singleLabel(e, f) {
  switch (e.kind) {
    case 'line': return { at: e.mid, text: f.len(e.length) };
    case 'circle': return { at: e.center, text: 'Ø ' + f.len(e.radius * 2) };
    case 'arc': return { at: e.center, text: 'R ' + f.len(e.radius) };
    case 'curve': return { at: e.mid, text: f.len(e.length) };
    case 'cylinder': return { at: e.hitModel || e.center, text: 'Ø ' + f.len(e.radius * 2) };
    case 'sphere': return { at: e.center, text: 'SØ ' + f.len(e.radius * 2) };
    case 'plane': case 'curved': return { at: e.hitModel || e.centroid, text: f.area(e.area) };
    default: return null;
  }
}

const isPointish = (e) => ['point', 'vertex', 'section', 'circle', 'arc', 'sphere'].includes(e.kind);
const ptOf = (e) => (e.type === 'point' ? e.p : e.center);
const isLineish = (e) => e.kind === 'line' || e.kind === 'cylinder';
const lineOf = (e) => (e.kind === 'line' ? { p: e.p0, d: e.dir.clone().normalize() } : { p: e.center, d: e.axis.clone().normalize() });
const isPlane = (e) => e.kind === 'plane';
const samples = (e) => (e.type === 'point' ? [e.p] : e.pts);

function pairResult(A, B, t, f) {
  const rows = [];
  let seg = null, label = '', labelAt = null;
  const PAR = 1e-3;

  const distRows = (a, b, key = 'r.distance') => {
    const d = a.distanceTo(b);
    rows.push({ label: t(key), value: f.len(d), primary: true });
    rows.push({ label: 'dX', value: f.len(b.x - a.x), cls: 'dx' }, { label: 'dY', value: f.len(b.y - a.y), cls: 'dy' }, { label: 'dZ', value: f.len(b.z - a.z), cls: 'dz' });
    return d;
  };
  const addMin = () => {
    if (A.type === 'point' && B.type === 'point') return;
    const m = minDistSets(samples(A), samples(B));
    rows.push({ label: t('r.minDist'), value: f.len(m.dist) });
    return m;
  };

  // order: pointish < lineish < plane < other
  const rank = (e) => (isPointish(e) ? 0 : isLineish(e) ? 1 : isPlane(e) ? 2 : 3);
  let [X, Y] = rank(A) <= rank(B) ? [A, B] : [B, A];

  if (isPointish(X) && isPointish(Y)) {
    const a = ptOf(X), b = ptOf(Y);
    const both = X.type === 'point' && Y.type === 'point';
    if (!both && a.distanceTo(b) < 1e-4) {
      // concentric circles / arcs: the useful number is the gap between them
      const m = minDistSets(samples(X), samples(Y));
      rows.push({ label: t('r.minDist'), value: f.len(m.dist), primary: true });
      rows.push({ label: t('r.centerDist'), value: f.len(0) });
      label = f.len(m.dist);
      if (m.dist > 1e-9) seg = [m.a, m.b]; else labelAt = a;
      return { rows, seg, label, labelAt };
    }
    const d = distRows(a, b, both ? 'r.distance' : 'r.centerDist');
    seg = [a, b]; label = f.len(d);
    if (!both) addMin();
  } else if (isPointish(X) && isLineish(Y)) {
    const a = ptOf(X), L = lineOf(Y);
    const foot = pointLineFoot(a, L.p, L.d);
    const d = a.distanceTo(foot);
    rows.push({ label: t(Y.kind === 'cylinder' ? 'r.axisDist' : 'r.normalDist'), value: f.len(d), primary: true });
    if (Y.kind === 'cylinder') rows.push({ label: t('r.minDist'), value: f.len(Math.abs(d - Y.radius)) });
    else addMin();
    seg = [a, foot]; label = f.len(d);
  } else if (isPointish(X) && isPlane(Y)) {
    const a = ptOf(X);
    const s = a.clone().sub(Y.point).dot(Y.normal);
    const foot = a.clone().addScaledVector(Y.normal, -s);
    rows.push({ label: t('r.normalDist'), value: f.len(Math.abs(s)), primary: true });
    seg = [a, foot]; label = f.len(Math.abs(s));
    if (X.type !== 'point') addMin();
  } else if (isLineish(X) && isLineish(Y)) {
    const L1 = lineOf(X), L2 = lineOf(Y);
    let ang = angleDeg(L1.d, L2.d);
    ang = Math.min(ang, 180 - ang);
    if (ang < 0.05) {
      const foot = pointLineFoot(L1.p, L2.p, L2.d);
      const d = L1.p.distanceTo(foot);
      const cyl = X.kind === 'cylinder' || Y.kind === 'cylinder';
      rows.push({ label: t(cyl ? 'r.axisDist' : 'r.distance') + ' (' + t('r.parallel') + ')', value: f.len(d), primary: true });
      const a = X.kind === 'line' ? X.mid : X.center;
      const fa = pointLineFoot(a, L2.p, L2.d);
      seg = [a, fa]; label = f.len(d);
      if (X.kind === 'cylinder' && Y.kind === 'cylinder') rows.push({ label: t('r.minDist'), value: f.len(Math.max(0, d - X.radius - Y.radius)) });
      else addMin();
    } else {
      rows.push({ label: t('r.angle'), value: f.angle(ang), primary: true });
      if (X.kind === 'line' && Y.kind === 'line') {
        const cs = closestSegSeg(X.p0, X.p1, Y.p0, Y.p1);
        rows.push({ label: t('r.minDist'), value: f.len(cs.dist) });
        const ll = closestLineLine(L1.p, L1.d, L2.p, L2.d);
        labelAt = ll ? ll.a.clone().add(ll.b).multiplyScalar(0.5) : X.mid;
        if (cs.dist > 1e-9) seg = [cs.a, cs.b];
      } else {
        const m = addMin();
        if (m) seg = [m.a, m.b];
      }
      label = '∠ ' + f.angle(ang);
      if (seg) { labelAt = null; }
    }
  } else if (isLineish(X) && isPlane(Y)) {
    const L = lineOf(X);
    const sDot = Math.abs(L.d.dot(Y.normal));
    if (sDot < PAR) {
      const s = L.p.clone().sub(Y.point).dot(Y.normal);
      const a = X.kind === 'line' ? X.mid : X.center;
      const sa = a.clone().sub(Y.point).dot(Y.normal);
      rows.push({ label: t(X.kind === 'cylinder' ? 'r.axisDist' : 'r.normalDist') + ' (' + t('r.parallel') + ')', value: f.len(Math.abs(s)), primary: true });
      if (X.kind === 'cylinder') rows.push({ label: t('r.minDist'), value: f.len(Math.max(0, Math.abs(s) - X.radius)) });
      seg = [a, a.clone().addScaledVector(Y.normal, -sa)]; label = f.len(Math.abs(s));
    } else {
      const ang = 90 - angleDeg(L.d, Y.normal) ;
      const a2 = Math.abs(ang);
      rows.push({ label: t('r.angle'), value: f.angle(a2), primary: true });
      const m = addMin();
      label = '∠ ' + f.angle(a2);
      labelAt = Y.hitModel || Y.centroid;
      if (m && m.dist > 1e-9) { seg = [m.a, m.b]; labelAt = null; }
    }
  } else if (isPlane(X) && isPlane(Y)) {
    const ang = angleDeg(X.normal, Y.normal);
    if (ang < 0.05 || ang > 179.95) {
      const a = X.hitModel || X.centroid;
      const s = a.clone().sub(Y.point).dot(Y.normal);
      rows.push({ label: t('r.normalDist') + ' (' + t('r.parallel') + ')', value: f.len(Math.abs(s)), primary: true });
      addMin();
      seg = [a, a.clone().addScaledVector(Y.normal, -s)]; label = f.len(Math.abs(s));
    } else {
      rows.push({ label: t('r.angle'), value: f.angle(ang), primary: true });
      const m = addMin();
      label = '∠ ' + f.angle(ang);
      labelAt = (X.hitModel || X.centroid).clone().add(Y.hitModel || Y.centroid).multiplyScalar(0.5);
    }
  } else {
    const m = minDistSets(samples(X), samples(Y));
    rows.push({ label: t('r.minDist'), value: f.len(m.dist), primary: true });
    const ca = X.type === 'point' ? X.p : X.centroid || X.center || X.mid;
    const cb = Y.type === 'point' ? Y.p : Y.centroid || Y.center || Y.mid;
    if (ca && cb) rows.push({ label: t('r.centerDist'), value: f.len(ca.distanceTo(cb)) });
    seg = m.dist > 1e-9 ? [m.a, m.b] : null; label = f.len(m.dist);
    if (!seg) labelAt = ca;
  }
  return { rows, seg, label, labelAt };
}
