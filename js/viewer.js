// Core 3D viewer: scene, cameras, display styles, parts, picking with edge/vertex snapping.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { CadControls } from './controls.js';
import { buildTopology, TOPO_MAX_TRIS } from './topology.js';
import { closestSegSeg } from './geom.js';

export const DEFAULT_COLOR = new THREE.Color('#b8c1c9');
export const PAPER = new THREE.Color('#fbf8ef');
export const SEL_COLORS = [new THREE.Color('#ffb020'), new THREE.Color('#2f8cff'), new THREE.Color('#b06cff')];

let bvhReady = null;
const bvhPromise = import('three-mesh-bvh').then((m) => {
  THREE.BufferGeometry.prototype.computeBoundsTree = m.computeBoundsTree;
  THREE.BufferGeometry.prototype.disposeBoundsTree = m.disposeBoundsTree;
  THREE.Mesh.prototype.raycast = m.acceleratedRaycast;
  bvhReady = true;
}).catch(() => { bvhReady = false; });

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

function dotTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.beginPath(); g.arc(32, 32, 26, 0, Math.PI * 2);
  g.fillStyle = '#fff'; g.fill();
  g.lineWidth = 8; g.strokeStyle = '#1a1a1a'; g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function expandPositions(g) {
  if (!g.index) return g.attributes.position;
  const pos = g.attributes.position, idx = g.index;
  const out = new Float32Array(idx.count * 3);
  for (let i = 0; i < idx.count; i++) {
    const v = idx.getX(i);
    out[i * 3] = pos.getX(v); out[i * 3 + 1] = pos.getY(v); out[i * 3 + 2] = pos.getZ(v);
  }
  return new THREE.BufferAttribute(out, 3);
}

// =====================================================================================
export class Part {
  constructor(viewer, data, index) {
    this.viewer = viewer;
    this.index = index;
    this.name = (data.name || '').trim() || `${viewer.t ? viewer.t('g.part') : 'Part'} ${index + 1}`;
    this.depth = data.depth || 0;
    const g = data.geometry;
    g.computeBoundingBox();
    g.computeBoundingSphere();
    this.geometry = g;
    this.brepFaces = data.brepFaces;
    this.color = (data.color || DEFAULT_COLOR).clone();
    this.vertexColors = !!g.attributes.color;
    this.triCount = g.index ? g.index.count / 3 : g.attributes.position.count / 3;
    const common = { side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, clippingPlanes: viewer.clipPlanes };
    this.matShaded = new THREE.MeshStandardMaterial({ ...common, color: this.color, metalness: 0.2, roughness: 0.5, vertexColors: this.vertexColors });
    this.matPaper = new THREE.MeshBasicMaterial({ ...common, color: PAPER });
    this.matXray = new THREE.MeshStandardMaterial({ ...common, color: this.color, metalness: 0.1, roughness: 0.6, transparent: true, opacity: 0.2, depthWrite: false, vertexColors: this.vertexColors });
    this.group = new THREE.Group();
    this.group.name = this.name;
    this.group.userData.part = this;
    this.mesh = new THREE.Mesh(g, this.matShaded);
    this.mesh.userData.part = this;
    this.mesh.renderOrder = 10;
    this.group.add(this.mesh);
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', expandPositions(g));
    pg.computeBoundingBox(); pg.computeBoundingSphere();
    this.pickMesh = new THREE.Mesh(pg, viewer.pickMaterial);
    this.pickMesh.visible = false;
    this.pickMesh.userData.part = this;
    this.group.add(this.pickMesh);
    this.visible = true;
    this.transparent = false;
    this.topo = null;
    this.explodeDir = new THREE.Vector3();
    this.highlights = {};
  }

  buildEdges(topo) {
    const v = this.viewer;
    let sharp, tan;
    if (topo) {
      sharp = new THREE.BufferGeometry(); sharp.setAttribute('position', new THREE.BufferAttribute(topo.sharpPos, 3));
      tan = new THREE.BufferGeometry(); tan.setAttribute('position', new THREE.BufferAttribute(topo.tanPos, 3));
    } else {
      sharp = new THREE.EdgesGeometry(this.geometry, 25);
      tan = new THREE.BufferGeometry(); tan.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    }
    const mk = (geo, mat, ro) => { const l = new THREE.LineSegments(geo, mat); l.renderOrder = ro; l.raycast = () => {}; this.group.add(l); return l; };
    this.edgeSharp = mk(sharp, v.matEdge, 12);
    this.edgeTan = mk(tan, v.matEdgeTan, 12);
    this.hidSharp = mk(sharp, v.matHidden, 11);
    this.hidTan = mk(tan, v.matHidden, 11);
    this.hidSharp.computeLineDistances();
    this.hidTan.computeLineDistances();
    if (topo && topo.silh && topo.silh.length) {
      const geo = new THREE.BufferGeometry();
      const attr = new THREE.BufferAttribute(new Float32Array((topo.silh.length / 4) * 6), 3);
      attr.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('position', attr);
      geo.setDrawRange(0, 0);
      this.sil = mk(geo, v.matSil, 12);
      this.sil.frustumCulled = false;
    }
  }

  triangleWire() {
    if (!this.wire) {
      this.wire = new THREE.LineSegments(new THREE.WireframeGeometry(this.geometry), this.viewer.matWire);
      this.wire.renderOrder = 12;
      this.wire.raycast = () => {};
      this.group.add(this.wire);
    }
    return this.wire;
  }

  updateSilhouette(camPosW, viewDirW, ortho) {
    if (!this.sil) return;
    const inv = new THREE.Matrix4().copy(this.mesh.matrixWorld).invert();
    const cp = camPosW.clone().applyMatrix4(inv);
    const vd = viewDirW.clone().transformDirection(inv);
    const { silh, triN, vPos } = this.topo;
    const out = this.sil.geometry.attributes.position.array;
    let n = 0;
    for (let i = 0; i < silh.length; i += 4) {
      const t1 = silh[i] * 3, t2 = silh[i + 1] * 3, a = silh[i + 2] * 3, b = silh[i + 3] * 3;
      let s1, s2;
      if (ortho) {
        s1 = triN[t1] * vd.x + triN[t1 + 1] * vd.y + triN[t1 + 2] * vd.z;
        s2 = triN[t2] * vd.x + triN[t2 + 1] * vd.y + triN[t2 + 2] * vd.z;
      } else {
        const dx = vPos[a] - cp.x, dy = vPos[a + 1] - cp.y, dz = vPos[a + 2] - cp.z;
        s1 = triN[t1] * dx + triN[t1 + 1] * dy + triN[t1 + 2] * dz;
        s2 = triN[t2] * dx + triN[t2 + 1] * dy + triN[t2 + 2] * dz;
      }
      if ((s1 > 0) !== (s2 > 0)) {
        out[n++] = vPos[a]; out[n++] = vPos[a + 1]; out[n++] = vPos[a + 2];
        out[n++] = vPos[b]; out[n++] = vPos[b + 1]; out[n++] = vPos[b + 2];
      }
    }
    const attr = this.sil.geometry.attributes.position;
    attr.clearUpdateRanges?.();
    attr.addUpdateRange?.(0, n);
    attr.needsUpdate = true;
    this.sil.geometry.setDrawRange(0, n / 3);
  }

  worldCenter() {
    return this.geometry.boundingSphere.center.clone().applyMatrix4(this.mesh.matrixWorld);
  }

  dispose() {
    this.group.traverse((o) => {
      if (o.geometry && o.geometry !== this.geometry) o.geometry.dispose?.();
    });
    this.geometry.dispose();
    this.pickMesh.geometry.disposeBoundsTree?.();
    [this.matShaded, this.matPaper, this.matXray].forEach((m) => m.dispose());
  }
}

// =====================================================================================
export class Viewer extends EventTarget {
  constructor(container, { t } = {}) {
    super();
    this.t = t;
    this.container = container;
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, stencil: true, powerPreference: 'high-performance' }));
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.localClippingEnabled = true;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.setClearColor(0x000000, 0);
    container.prepend(r.domElement);
    r.domElement.setAttribute('tabindex', '0');

    this.scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(r);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.75;
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x50605a, 0.55);
    this.scene.add(this.hemi);
    this.headlight = new THREE.DirectionalLight(0xffffff, 1.5);
    this.scene.add(this.headlight, this.headlight.target);

    this.fov = 35;
    this.persp = new THREE.PerspectiveCamera(this.fov, 1, 0.1, 1000);
    this.ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1000);
    this.camera = this.persp;

    this.root = new THREE.Group(); // up-axis rotation lives here
    this.modelGroup = new THREE.Group();
    this.root.add(this.modelGroup);
    this.scene.add(this.root);
    this.overlay = new THREE.Group();
    this.overlay.renderOrder = 1000;
    this.scene.add(this.overlay);

    this.clipPlanes = [];
    this.pickMaterial = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    this.matEdge = new THREE.LineBasicMaterial({ color: 0x1b201d, clippingPlanes: this.clipPlanes });
    this.matEdgeTan = new THREE.LineBasicMaterial({ color: 0x1b201d, transparent: true, opacity: 0.45, clippingPlanes: this.clipPlanes });
    this.matSil = new THREE.LineBasicMaterial({ color: 0x1b201d, clippingPlanes: this.clipPlanes });
    this.matHidden = new THREE.LineDashedMaterial({ color: 0x6f7873, dashSize: 1, gapSize: 0.5, depthFunc: THREE.GreaterDepth, depthWrite: false, transparent: true, opacity: 0.9, clippingPlanes: this.clipPlanes });
    this.matWire = new THREE.LineBasicMaterial({ color: 0x1b201d, transparent: true, opacity: 0.3, clippingPlanes: this.clipPlanes });
    this.dotTex = dotTexture();

    this.parts = [];
    this.displayMode = 'shadedEdges';
    this.opts = { perspective: true, tangentEdges: true, silhouettes: true, darkBg: false };
    this.unitScale = 1;
    this.radius = 1;
    this.center = new THREE.Vector3();
    this.home = null;
    this.needsRender = true;
    this.raycaster = new THREE.Raycaster();
    this.insets = { left: 0, right: 0, top: 0, bottom: 0 };
    this.viewShift = { x: 0, y: 0 };

    this.controls = new CadControls(this, r.domElement);
    this.controls.addEventListener('change', () => this.requestRender());
    this.controls.addEventListener('end', () => { this.silDirty = true; this.requestRender(); });

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  // ---------------------------------------------------------------- basics
  requestRender() { this.needsRender = true; }

  resize() {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.width = w; this.height = h;
    this.persp.aspect = w / h;
    this._lineMats().forEach((m) => m.resolution.set(w, h));
    this.syncCamera();
  }

  _lineMats() {
    const mats = new Set();
    const visit = (o) => { if (o.material && o.material.isLineMaterial) mats.add(o.material); };
    this.overlay.traverse(visit);
    this.modelGroup.traverse(visit);
    return [...mats];
  }

  lineMaterial(color, width = 3, depthTest = true) {
    const m = new LineMaterial({ color, linewidth: width, worldUnits: false, depthTest, transparent: !depthTest, clippingPlanes: depthTest ? this.clipPlanes : null });
    m.resolution.set(this.width || 1, this.height || 1);
    return m;
  }

  fatLines(positions, color, width = 3, depthTest = true) {
    const g = new LineSegmentsGeometry();
    g.setPositions(positions);
    const l = new LineSegments2(g, this.lineMaterial(color, width, depthTest));
    l.computeLineDistances();
    l.raycast = () => {};
    return l;
  }

  dots(points, color, size = 13) {
    const g = new THREE.BufferGeometry().setFromPoints(points);
    const m = new THREE.PointsMaterial({ color, size, sizeAttenuation: false, map: this.dotTex, transparent: true, alphaTest: 0.3, depthTest: false });
    const p = new THREE.Points(g, m);
    p.renderOrder = 1001;
    p.raycast = () => {};
    return p;
  }

  setPerspective(on) {
    this.opts.perspective = on;
    this.camera = on ? this.persp : this.ortho;
    this.syncCamera();
  }

  syncCamera() {
    const c = this.controls;
    if (!c) return;
    const dir = new THREE.Vector3(0, 0, 1).applyQuaternion(c.quat);
    const R = this.radius || 1;
    const aspect = (this.width || 1) / (this.height || 1);
    const p = this.persp;
    p.position.copy(c.target).addScaledVector(dir, c.distance);
    p.quaternion.copy(c.quat);
    const dc = p.position.distanceTo(this.center);
    p.near = Math.max(dc - R * 1.6, c.distance * 0.01, R * 1e-4);
    p.far = dc + R * 1.6 + c.distance;
    p.fov = this.fov;
    p.aspect = aspect;
    p.updateProjectionMatrix();
    const o = this.ortho;
    const halfH = c.distance * Math.tan(THREE.MathUtils.degToRad(this.fov / 2));
    o.left = -halfH * aspect; o.right = halfH * aspect; o.top = halfH; o.bottom = -halfH;
    const off = R * 4 + c.target.distanceTo(this.center);
    o.position.copy(c.target).addScaledVector(dir, off);
    o.quaternion.copy(c.quat);
    o.near = 0;
    o.far = off * 2 + R;
    o.updateProjectionMatrix();
    // panels covering part of the screen: draw the model centred in the free area
    const sh = this.viewShift;
    const W = this.width || 1, H = this.height || 1;
    for (const cam of [p, o]) {
      if (sh.x || sh.y) cam.setViewOffset(W, H, -sh.x, sh.y, W, H);
      else if (cam.view) cam.clearViewOffset();
    }
    p.updateMatrixWorld(); o.updateMatrixWorld();
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(c.quat), right = new THREE.Vector3(1, 0, 0).applyQuaternion(c.quat);
    this.headlight.position.copy(c.target).addScaledVector(dir, R * 4).addScaledVector(up, R * 2.2).addScaledVector(right, R * 1.2);
    this.headlight.target.position.copy(c.target);
    this.headlight.target.updateMatrixWorld();
    this.silDirty = true;
    this.requestRender();
  }

  _loop(now) {
    requestAnimationFrame(this._loop);
    const moving = this.controls.tick(now);
    if (!this.needsRender && !moving) return;
    this.needsRender = false;
    if (this.silDirty) this._updateSilhouettes(moving);
    this.renderer.render(this.scene, this.camera);
    this.dispatchEvent(new Event('render'));
  }

  renderNow() {
    if (this.silDirty) this._updateSilhouettes(false);
    this.renderer.render(this.scene, this.camera);
    this.dispatchEvent(new Event('render'));
  }

  // ---------------------------------------------------------------- model lifecycle
  clear() {
    for (const p of this.parts) { this.modelGroup.remove(p.group); p.dispose(); }
    this.parts = [];
    this.overlay.clear();
    this.home = null;
    this.requestRender();
  }

  async loadModel(model, { onStatus = () => {}, unitScale = 1 } = {}) {
    this.clear();
    this.unitScale = unitScale;
    this.modelName = model.name;
    this.unitKind = model.unitKind;
    this.parts = model.parts.map((d, i) => new Part(this, d, i));
    for (const p of this.parts) this.modelGroup.add(p.group);
    this.root.updateMatrixWorld(true);
    this._computeBounds();
    // topology + edges
    let budget = 3500000;
    const totalTris = this.parts.reduce((s, p) => s + p.triCount, 0);
    if (totalTris > 20000) { onStatus('topology'); await nextFrame(); }
    await bvhPromise;
    let done = 0;
    for (const p of this.parts) {
      let topo = null;
      if (p.triCount <= TOPO_MAX_TRIS && budget - p.triCount >= 0) {
        try { topo = buildTopology(p.geometry, { brepFaces: p.brepFaces }); } catch (e) { console.warn('topology failed', e); }
        budget -= p.triCount;
      }
      p.topo = topo;
      p.buildEdges(topo);
      if (bvhReady && p.pickMesh.geometry.computeBoundsTree) p.pickMesh.geometry.computeBoundsTree();
      done += p.triCount;
      if (totalTris > 200000 && done % 200000 < p.triCount) await nextFrame();
    }
    this._computeExplodeDirs();
    this._applyDashScale();
    this.applyDisplay();
    this.home = null;
    this.setStandardView('iso', false);
    this.fit(false);
    this.dispatchEvent(new Event('model'));
  }

  _computeBounds(visibleOnly = false) {
    this.root.updateMatrixWorld(true);
    const box = new THREE.Box3();
    for (const p of this.parts) {
      if (visibleOnly && !p.visible) continue;
      const b = p.geometry.boundingBox.clone().applyMatrix4(p.mesh.matrixWorld);
      box.union(b);
    }
    if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1));
    const s = box.getBoundingSphere(new THREE.Sphere());
    if (!visibleOnly) {
      this.bounds = box;
      this.center.copy(s.center);
      this.radius = Math.max(s.radius, 1e-6);
      this.controls.minDistance = this.radius * 0.002;
      this.controls.maxDistance = this.radius * 60;
    }
    return { box, sphere: s };
  }

  /** bounding box in model coordinates (root-local), all parts at home position */
  modelBox() {
    const box = new THREE.Box3();
    for (const p of this.parts) box.union(p.geometry.boundingBox);
    return box;
  }

  _computeExplodeDirs() {
    const c = new THREE.Vector3();
    const box = this.modelBox();
    box.getCenter(c);
    for (const p of this.parts) p.explodeDir.copy(p.geometry.boundingSphere.center).sub(c);
  }

  _applyDashScale() {
    const d = this.radius * 2;
    this.matHidden.dashSize = d * 0.012;
    this.matHidden.gapSize = d * 0.007;
  }

  setUpAxis(axis) {
    this.upAxis = axis;
    this.root.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), axis === 'z' ? -Math.PI / 2 : 0);
    this.root.updateMatrixWorld(true);
    if (this.parts.length) {
      this._computeBounds();
      this.fit(false);
    }
    this.dispatchEvent(new Event('upaxis'));
    this.requestRender();
  }

  setExplode(f) {
    this.explode = f;
    for (const p of this.parts) p.group.position.copy(p.explodeDir).multiplyScalar(f * 1.6);
    this.root.updateMatrixWorld(true);
    this.silDirty = true;
    this.requestRender();
    this.dispatchEvent(new Event('transform'));
  }

  // ---------------------------------------------------------------- display
  setDisplay(mode) { this.displayMode = mode; this.applyDisplay(); }
  setOption(k, v) { this.opts[k] = v; if (k === 'perspective') this.setPerspective(v); this.applyDisplay(); }

  applyDisplay() {
    const m = this.displayMode, o = this.opts;
    const ink = 0x161a18;
    const light = 0xe9eeea;
    const edgeColor = m === 'wire' && o.darkBg ? light : ink;
    this.matEdge.color.set(edgeColor);
    this.matSil.color.set(edgeColor);
    this.matEdgeTan.color.set(edgeColor);
    this.matEdgeTan.opacity = m === 'hlr' || m === 'hlv' ? 0.35 : 0.45;
    this.matWire.color.set(o.darkBg && m === 'wire' ? light : ink);
    this.matHidden.color.set(o.darkBg && m === 'wire' ? 0xb0b8b3 : 0x6f7873);
    const showEdges = ['shadedEdges', 'hlr', 'hlv', 'wire', 'xray'].includes(m);
    const silModes = ['shadedEdges', 'hlr', 'hlv', 'wire'].includes(m);
    for (const p of this.parts) {
      p.group.visible = p.visible;
      p.mesh.visible = m !== 'wire';
      p.mesh.material = m === 'hlr' || m === 'hlv' ? p.matPaper : (m === 'xray' || p.transparent ? p.matXray : p.matShaded);
      if (p.edgeSharp) {
        p.edgeSharp.visible = showEdges || p.transparent;
        p.edgeTan.visible = (showEdges || p.transparent) && o.tangentEdges;
        p.hidSharp.visible = m === 'hlv';
        p.hidTan.visible = m === 'hlv' && o.tangentEdges;
        if (p.sil) p.sil.visible = silModes && o.silhouettes;
      }
      if (m === 'mesh') p.triangleWire().visible = true;
      else if (p.wire) p.wire.visible = false;
    }
    this.silDirty = true;
    this.requestRender();
    this.dispatchEvent(new Event('display'));
  }

  _updateSilhouettes(moving) {
    const m = this.displayMode;
    if (!this.opts.silhouettes || !['shadedEdges', 'hlr', 'hlv', 'wire'].includes(m)) { this.silDirty = false; return; }
    let total = 0;
    for (const p of this.parts) if (p.sil && p.visible) total += p.topo.silh.length / 4;
    if (moving && total > 350000) { this.silSkip = (this.silSkip || 0) + 1; if (this.silSkip % 4) return; }
    const cam = this.camera;
    const camPos = cam.getWorldPosition(new THREE.Vector3());
    const dir = cam.getWorldDirection(new THREE.Vector3());
    for (const p of this.parts) if (p.sil && p.visible) p.updateSilhouette(camPos, dir, !this.opts.perspective);
    this.silDirty = false;
  }

  // ---------------------------------------------------------------- parts
  setPartVisible(p, v) { p.visible = v; p.group.visible = v; this.silDirty = true; this.requestRender(); this.dispatchEvent(new Event('visibility')); }
  setPartTransparent(p, v) { p.transparent = v; this.applyDisplay(); }
  showAll() { for (const p of this.parts) { p.visible = true; p.transparent = false; } this.applyDisplay(); this.dispatchEvent(new Event('visibility')); }
  isolate(part) { for (const p of this.parts) p.visible = p === part; this.applyDisplay(); this.dispatchEvent(new Event('visibility')); }
  visibleParts() { return this.parts.filter((p) => p.visible); }

  // ---------------------------------------------------------------- views
  static viewQuat(name) {
    const q = new THREE.Quaternion();
    const e = (x, y, z) => q.setFromEuler(new THREE.Euler(x, y, z, 'YXZ'));
    const d2r = THREE.MathUtils.degToRad;
    switch (name) {
      case 'front': return q.identity();
      case 'back': return e(0, Math.PI, 0);
      case 'right': return e(0, Math.PI / 2, 0);
      case 'left': return e(0, -Math.PI / 2, 0);
      case 'top': return e(-Math.PI / 2, 0, 0);
      case 'bottom': return e(Math.PI / 2, 0, 0);
      case 'iso': return e(-Math.atan(1 / Math.SQRT2), Math.PI / 4, 0);
      case 'dimetric': return e(-d2r(19.47), d2r(20.7), 0);
      case 'trimetric': return e(-d2r(25), d2r(30), 0);
      default: return q.identity();
    }
  }

  static quatFromDirUp(dir, up) {
    const z = dir.clone().normalize();
    let u = up.clone();
    if (Math.abs(u.dot(z)) > 0.999) u = Math.abs(z.y) > 0.9 ? new THREE.Vector3(0, 0, -Math.sign(z.y)) : new THREE.Vector3(0, 1, 0);
    const x = new THREE.Vector3().crossVectors(u, z).normalize();
    const y = new THREE.Vector3().crossVectors(z, x).normalize();
    return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
  }

  setStandardView(name, animate = true) {
    const quat = name === 'home' && this.home ? this.home.clone() : Viewer.viewQuat(name === 'home' ? 'iso' : name);
    const fit = this._fitParams(quat);
    this.controls.animateTo({ quat, target: fit.target, distance: fit.distance }, animate ? 420 : 0);
  }

  viewFromDirection(dir, animate = true) {
    let up = new THREE.Vector3(0, 1, 0);
    if (Math.abs(dir.y) > 0.999) up = new THREE.Vector3(0, 0, -Math.sign(dir.y));
    const quat = Viewer.quatFromDirUp(dir, up);
    const fit = this._fitParams(quat);
    this.controls.animateTo({ quat, target: fit.target, distance: fit.distance }, animate ? 420 : 0);
  }

  normalTo(normalW, pointW) {
    const curUp = new THREE.Vector3(0, 1, 0).applyQuaternion(this.controls.quat);
    const quat = Viewer.quatFromDirUp(normalW, curUp);
    const fit = this._fitParams(quat);
    this.controls.animateTo({ quat, target: fit.target, distance: fit.distance }, 420);
  }

  roll(deg) {
    const q = this.controls.quat.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), THREE.MathUtils.degToRad(deg)));
    this.controls.animateTo({ quat: q }, 300);
  }

  setHome() { this.home = this.controls.quat.clone(); }

  /** screen area (px) covered by UI panels; the view is shifted smoothly so the model stays in the free area */
  setInsets({ left = 0, right = 0, top = 0, bottom = 0 } = {}, { instant = false } = {}) {
    const W = this.width || 1, H = this.height || 1;
    // always leave at least a quarter of the screen for the model
    if (H - top - bottom < H * 0.25) { const k = (H * 0.75) / (top + bottom); top *= k; bottom *= k; }
    if (W - left - right < W * 0.3) { const k = (W * 0.7) / (left + right); left *= k; right *= k; }
    const prev = this.insets;
    this.insets = { left, right, top, bottom };
    const to = { x: (left - right) / 2, y: (bottom - top) / 2 };
    const from = { ...this.viewShift };
    const same = ['left', 'right', 'top', 'bottom'].every((k) => Math.abs((prev[k] || 0) - this.insets[k]) < 0.5);
    if (same && Math.abs(to.x - from.x) < 0.5 && Math.abs(to.y - from.y) < 0.5) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const t0 = performance.now(), dur = reduce || instant ? 0 : 260;
    cancelAnimationFrame(this._insetRaf);
    // the model was framed by "fit" and not zoomed by hand since → re-frame it into the free area
    if (this.fitted && this.parts.length) {
      // keep heading for the orientation of a view change that is still animating
      const c = this.controls;
      const q = c.anim && c.animTo ? c.animTo.q : c.quat;
      const fp = this._fitParams(q);
      c.animateTo({ quat: q, target: fp.target, distance: fp.distance }, Math.max(dur, c.anim ? 200 : 0));
    }
    const step = () => {
      const k = dur ? Math.min(1, (performance.now() - t0) / dur) : 1;
      const e = 1 - Math.pow(1 - k, 3);
      this.viewShift = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e };
      this.syncCamera();
      this.dispatchEvent(new Event('viewshift'));
      if (k < 1) this._insetRaf = requestAnimationFrame(step);
    };
    step();
  }

  _fitParams(quat) {
    this.fitted = true; // every caller frames the whole model; cleared by manual zoom/pan
    const { sphere } = this._computeBounds(true);
    const W = this.width || 1, H = this.height || 1, ins = this.insets;
    const fw = Math.max(W - ins.left - ins.right, W * 0.3) / W, fh = Math.max(H - ins.top - ins.bottom, H * 0.25) / H;
    const aspect = W / H;
    const vf0 = THREE.MathUtils.degToRad(this.fov);
    const vf = 2 * Math.atan(Math.tan(vf0 / 2) * fh);
    const hf = 2 * Math.atan(Math.tan(vf0 / 2) * aspect * fw);
    const f = Math.min(vf, hf);
    const distance = (sphere.radius / Math.sin(f / 2)) * 1.12;
    return { target: sphere.center.clone(), distance, quat };
  }

  fit(animate = true) {
    if (!this.parts.length) return;
    const fp = this._fitParams(this.controls.quat);
    this.controls.animateTo({ target: fp.target, distance: fp.distance }, animate ? 380 : 0);
  }

  setPivot(pointW) {
    // keep the view, move the orbit centre onto pointW
    const c = this.controls;
    const dir = new THREE.Vector3(0, 0, 1).applyQuaternion(c.quat);
    const camPos = c.target.clone().addScaledVector(dir, c.distance);
    const d = Math.max(camPos.clone().sub(pointW).dot(dir), this.radius * 0.01);
    const target = camPos.clone().addScaledVector(dir, -d);
    // shift so the point stays where it is on screen: use the point projected on the view axis plane
    const offset = pointW.clone().sub(target);
    offset.sub(dir.clone().multiplyScalar(offset.dot(dir)));
    this.fitted = false;
    c.animateTo({ target: target.add(offset), distance: d }, 300);
  }

  // ---------------------------------------------------------------- coordinates
  project(v) {
    const p = v.clone().project(this.camera);
    return { x: (p.x * 0.5 + 0.5) * this.width, y: (-p.y * 0.5 + 0.5) * this.height, visible: p.z > -1 && p.z < 1 };
  }
  worldToModel(v) { return this.root.worldToLocal(v.clone()); }
  modelToWorld(v) { return this.root.localToWorld(v.clone()); }
  dirWorldToModel(d) { return d.clone().applyQuaternion(this.root.quaternion.clone().invert()); }
  dirModelToWorld(d) { return d.clone().applyQuaternion(this.root.quaternion); }

  isClipped(pW) {
    for (const pl of this.clipPlanes) if (pl.distanceToPoint(pW) < -this.radius * 1e-5) return true;
    return false;
  }

  // ---------------------------------------------------------------- picking
  _ray(clientX, clientY) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -(((clientY - r.top) / r.height) * 2 - 1));
    this.raycaster.setFromCamera(ndc, this.camera);
    return { ndc, sx: clientX - r.left, sy: clientY - r.top };
  }

  _firstHit() {
    const objs = this.parts.filter((p) => p.visible).map((p) => p.pickMesh);
    const hits = this.raycaster.intersectObjects(objs, false);
    for (const h of hits) {
      if (this.clipPlanes.length && this.isClipped(h.point)) continue;
      return h;
    }
    return null;
  }

  /** depth along ray to the first visible surface at a screen point */
  _visibleAt(pointW, tolFactor = 0.004) {
    const cam = this.camera.getWorldPosition(new THREE.Vector3());
    const scr = this.project(pointW);
    const r = this.renderer.domElement.getBoundingClientRect();
    this._ray(scr.x + r.left, scr.y + r.top);
    const h = this._firstHit();
    if (!h) return true;
    const tol = this.radius * tolFactor;
    if (this.opts.perspective) return cam.distanceTo(pointW) <= h.distance + tol;
    const dir = this.camera.getWorldDirection(new THREE.Vector3());
    return pointW.clone().sub(this.raycaster.ray.origin).dot(dir) <= h.distance + tol;
  }

  /**
   * Pick at a screen point.
   * snap: 'smart' (vertex > edge > face), 'point' (returns a point, snapped), 'face', 'part'
   */
  pick(clientX, clientY, { snap = 'smart', radius = 18 } = {}) {
    if (!this.parts.length) return null;
    const { sx, sy } = this._ray(clientX, clientY);
    const ray = this.raycaster.ray.clone();
    const hit = this._firstHit();
    let res = null;
    if (hit) {
      const part = hit.object.userData.part;
      const tri = Math.floor(hit.face.a / 3);
      const nW = new THREE.Vector3();
      if (part.topo) {
        const tn = part.topo.triN;
        nW.set(tn[tri * 3], tn[tri * 3 + 1], tn[tri * 3 + 2]);
      } else nW.copy(hit.face.normal);
      nW.transformDirection(part.mesh.matrixWorld);
      res = { type: 'face', part, tri, point: hit.point.clone(), normal: nW, distance: hit.distance, region: part.topo ? part.topo.regionOf(tri) : -1 };
      // looking through a cut: the visible surface is the section cap
      if (this.clipPlanes.length && nW.dot(ray.direction) > 0) {
        const pl = this.clipPlanes[0];
        const ip = ray.intersectPlane(pl, new THREE.Vector3());
        if (ip && ray.origin.distanceTo(ip) <= hit.distance + 1e-9) {
          res = { type: 'section', part, point: ip, normal: pl.normal.clone().negate(), distance: ray.origin.distanceTo(ip), region: -1 };
        }
      }
    }
    if (snap === 'part' || snap === 'face') return res;

    // ---- vertex / edge snapping in screen space
    const cam = this.camera;
    const W = this.width, H = this.height;
    const tmpM = new THREE.Matrix4();
    let bestV = null, bestE = null;
    const rv = radius * 1.15, re = radius;
    for (const p of this.parts) {
      if (!p.visible || !p.topo) continue;
      const topo = p.topo;
      tmpM.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).multiply(p.mesh.matrixWorld);
      const m = tmpM.elements, vp = topo.vPos;
      const proj = (vi, out) => {
        const x = vp[vi * 3], y = vp[vi * 3 + 1], z = vp[vi * 3 + 2];
        const w = m[3] * x + m[7] * y + m[11] * z + m[15];
        if (w <= 1e-9) return false;
        out[0] = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w * 0.5 + 0.5) * W;
        out[1] = (1 - ((m[1] * x + m[5] * y + m[9] * z + m[13]) / w * 0.5 + 0.5)) * H;
        out[2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) / w;
        return out[2] > -1 && out[2] < 1;
      };
      const a = [0, 0, 0], b = [0, 0, 0];
      // vertices
      const cv = topo.cornerVerts;
      for (let i = 0; i < cv.length; i++) {
        if (!proj(cv[i], a)) continue;
        const d = Math.hypot(a[0] - sx, a[1] - sy);
        if (d < rv && (!bestV || d < bestV.d)) bestV = { d, part: p, vi: cv[i] };
      }
      // edges
      const segs = topo.segs, tanOk = this.opts.tangentEdges;
      for (let s = 0; s < topo.segRegA.length; s++) {
        if (!tanOk && topo.segTangent[s]) continue;
        if (!proj(segs[s * 2], a) || !proj(segs[s * 2 + 1], b)) continue;
        const ex = b[0] - a[0], ey = b[1] - a[1];
        const l2 = ex * ex + ey * ey;
        let t = l2 > 0 ? ((sx - a[0]) * ex + (sy - a[1]) * ey) / l2 : 0;
        t = Math.max(0, Math.min(1, t));
        const d = Math.hypot(a[0] + ex * t - sx, a[1] + ey * t - sy);
        if (d < re && (!bestE || d < bestE.d)) bestE = { d, part: p, seg: s };
      }
    }
    // verify visibility
    if (bestV) {
      const pW = bestV.part.topo.v(bestV.vi).applyMatrix4(bestV.part.mesh.matrixWorld);
      if (this.isClipped(pW) || !this._visibleAt(pW)) bestV = null;
      else bestV.point = pW;
    }
    if (bestE) {
      const p = bestE.part, topo = p.topo;
      const A = topo.v(topo.segs[bestE.seg * 2]).applyMatrix4(p.mesh.matrixWorld);
      const B = topo.v(topo.segs[bestE.seg * 2 + 1]).applyMatrix4(p.mesh.matrixWorld);
      const far = ray.origin.clone().addScaledVector(ray.direction, this.radius * 100 + 1e3);
      const cs = closestSegSeg(ray.origin, far, A, B);
      if (this.isClipped(cs.b) || !this._visibleAt(cs.b)) bestE = null;
      else bestE.point = cs.b;
    }
    this._ray(clientX, clientY); // restore
    if (bestV && (!bestE || bestV.d <= bestE.d + 6)) {
      return { type: 'vertex', part: bestV.part, vertex: bestV.vi, point: bestV.point, normal: res?.normal };
    }
    if (bestE) {
      const chain = bestE.part.topo.segChain[bestE.seg];
      return { type: 'edge', part: bestE.part, chain, seg: bestE.seg, point: bestE.point, normal: res?.normal };
    }
    return res;
  }

  // ---------------------------------------------------------------- highlights
  clearHighlight(slot) {
    const h = this._hl && this._hl[slot];
    if (h) {
      h.parent && h.parent.remove(h);
      h.traverse((o) => { if (!o.userData.sharedGeometry) o.geometry?.dispose(); o.material?.dispose?.(); });
      delete this._hl[slot];
      this.requestRender();
    }
  }

  clearAllHighlights() { for (const k of Object.keys(this._hl || {})) this.clearHighlight(k); }

  highlight(slot, ent, color) {
    this._hl = this._hl || {};
    this.clearHighlight(slot);
    if (!ent) return;
    const col = new THREE.Color(color);
    let obj = null;
    const p = ent.part;
    if (ent.type === 'face' && p && p.topo && ent.region >= 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(p.topo.regionPositions(ent.region), 3));
      obj = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, clippingPlanes: this.clipPlanes }));
      obj.renderOrder = 20;
      obj.raycast = () => {};
      p.group.add(obj);
    } else if (ent.type === 'part' && p) {
      obj = new THREE.Mesh(p.geometry, new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, clippingPlanes: this.clipPlanes }));
      obj.renderOrder = 20;
      obj.raycast = () => {};
      obj.userData.sharedGeometry = true;
      p.group.add(obj);
    } else if (ent.type === 'edge' && p && p.topo && ent.chain >= 0) {
      const ch = p.topo.chains[ent.chain];
      const pts = ch.verts.map((v) => p.topo.v(v));
      const arr = [];
      for (let i = 1; i < pts.length; i++) arr.push(pts[i - 1].x, pts[i - 1].y, pts[i - 1].z, pts[i].x, pts[i].y, pts[i].z);
      if (ch.closed) { const a = pts[pts.length - 1], b = pts[0]; arr.push(a.x, a.y, a.z, b.x, b.y, b.z); }
      obj = this.fatLines(arr, col, 4.5, true);
      obj.renderOrder = 21;
      p.group.add(obj);
    } else if (ent.point) {
      obj = this.dots([ent.point], col, 15);
      this.overlay.add(obj);
    }
    this._hl[slot] = obj;
    this.requestRender();
  }

  // ---------------------------------------------------------------- screenshot
  async screenshot(labelsEl) {
    this.renderNow();
    const src = this.renderer.domElement;
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    const g = c.getContext('2d');
    const cs = getComputedStyle(this.container);
    const bg = this.container.dataset.bg;
    if (bg === 'light') { g.fillStyle = '#f4f5f3'; g.fillRect(0, 0, c.width, c.height); }
    else if (bg === 'dark') { g.fillStyle = '#121614'; g.fillRect(0, 0, c.width, c.height); }
    else {
      const gr = g.createLinearGradient(0, 0, 0, c.height);
      gr.addColorStop(0, cs.getPropertyValue('--vp-top').trim() || '#eef2ef');
      gr.addColorStop(1, cs.getPropertyValue('--vp-bottom').trim() || '#c3d1c8');
      g.fillStyle = gr; g.fillRect(0, 0, c.width, c.height);
    }
    g.drawImage(src, 0, 0);
    // burn in measurement labels
    if (labelsEl) {
      const scale = c.width / this.width;
      g.font = `600 ${13 * scale}px -apple-system, Segoe UI, Roboto, sans-serif`;
      g.textBaseline = 'middle';
      for (const el of labelsEl.querySelectorAll('.dim-label')) {
        if (el.style.display === 'none') continue;
        const x = parseFloat(el.dataset.x) * scale, y = parseFloat(el.dataset.y) * scale;
        const text = el.textContent;
        const w = g.measureText(text).width + 16 * scale, h = 24 * scale;
        g.fillStyle = 'rgba(251,248,239,.95)'; g.strokeStyle = '#004225'; g.lineWidth = 1.5 * scale;
        roundRect(g, x - w / 2, y - h / 2, w, h, 7 * scale); g.fill(); g.stroke();
        g.fillStyle = '#10301f'; g.fillText(text, x - w / 2 + 8 * scale, y);
      }
    }
    return new Promise((res) => c.toBlob(res, 'image/png'));
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
