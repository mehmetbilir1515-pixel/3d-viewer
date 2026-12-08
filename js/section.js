// Section (cross-section) tool with stencil-capped cut faces.
// Caps use technical-drawing hatching: thin lines at 45°, alternating 45°/135° between parts (ISO 128-50).
import * as THREE from 'three';

const capVertex = /* glsl */`
  #include <common>
  void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;
const capFragment = /* glsl */`
  uniform vec3 paper;
  uniform vec3 ink;
  uniform float spacing;
  uniform float lineW;
  uniform float dir;
  uniform float hatch;
  void main() {
    float d = gl_FragCoord.x + dir * gl_FragCoord.y;
    float m = mod(d, spacing);
    float line = 1.0 - smoothstep(lineW, lineW + 1.0, m);
    vec3 c = mix(paper, ink, line * hatch);
    gl_FragColor = vec4(c, 1.0);
  }
`;

export class SectionTool extends EventTarget {
  constructor(viewer) {
    super();
    this.v = viewer;
    this.enabled = false;
    this.plane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
    this.kind = 'front';
    this.offset = 0;
    this.angA = 0;
    this.angB = 0;
    this.flip = false;
    this.cap = true;
    this.hatch = true;
    this.showPlane = false;
    this.faceBase = null; // { normal (model), point (model) }
    this.caps = [];
    this.planeMesh = null;
    viewer.addEventListener('model', () => { this._disposeCaps(); if (this.enabled) this._build(); this.reset(true); });
    viewer.addEventListener('visibility', () => this._syncVisibility());
    viewer.addEventListener('upaxis', () => this.update());
    viewer.addEventListener('transform', () => this.update());
  }

  // base normal in MODEL coordinates; Y-up convention: front=+Z, top=+Y, right=+X
  _baseModel() {
    const up = this.v.upAxis === 'z';
    switch (this.kind) {
      case 'front': return { n: up ? new THREE.Vector3(0, -1, 0) : new THREE.Vector3(0, 0, 1) };
      case 'top': return { n: up ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0) };
      case 'right': return { n: new THREE.Vector3(1, 0, 0) };
      case 'face': return this.faceBase ? { n: this.faceBase.normal.clone(), p: this.faceBase.point.clone() } : { n: new THREE.Vector3(0, 0, 1) };
      default: return { n: new THREE.Vector3(0, 0, 1) };
    }
  }

  /** current section normal (pointing toward the removed side) and origin in MODEL coords */
  frame() {
    const b = this._baseModel();
    const n0 = b.n.clone().normalize();
    const u = Math.abs(n0.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const a1 = new THREE.Vector3().crossVectors(n0, u).normalize();
    const a2 = new THREE.Vector3().crossVectors(n0, a1).normalize();
    const n = n0.clone()
      .applyAxisAngle(a1, THREE.MathUtils.degToRad(this.angA))
      .applyAxisAngle(a2, THREE.MathUtils.degToRad(this.angB)).normalize();
    const box = this.v.modelBox();
    const center = b.p || box.getCenter(new THREE.Vector3());
    const half = box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    const bc = box.getCenter(new THREE.Vector3());
    // range of offsets that still cut the bounding box
    const ext = Math.abs(n.x) * half.x + Math.abs(n.y) * half.y + Math.abs(n.z) * half.z;
    const c0 = n.dot(bc.clone().sub(center));
    return { n, center, min: c0 - ext, max: c0 + ext };
  }

  setEnabled(on) {
    this.enabled = on;
    if (on) { this._build(); this.update(); }
    else {
      this.v.clipPlanes.length = 0;
      this._disposeCaps();
      this.v.applyDisplay();
    }
    this.v.requestRender();
    this.dispatchEvent(new Event('change'));
  }

  reset(silent = false) {
    this.offset = 0; this.angA = 0; this.angB = 0; this.flip = false;
    if (this.kind === 'face' && !this.faceBase) this.kind = 'front';
    if (!silent) this.update();
    this.dispatchEvent(new Event('change'));
  }

  setKind(kind) {
    this.kind = kind;
    this.offset = 0; this.angA = 0; this.angB = 0;
    this.update();
  }

  setFace(normalModel, pointModel) {
    this.faceBase = { normal: normalModel.clone().normalize(), point: pointModel.clone() };
    this.kind = 'face';
    const f = this.frame();
    this.offset = -(f.max - f.min) * 0.15; // start slightly inside the part
    this.angA = 0; this.angB = 0;
    this.update();
  }

  /** recompute the world plane */
  update() {
    if (!this.v.parts.length) return;
    const f = this.frame();
    this.offset = THREE.MathUtils.clamp(this.offset, f.min, f.max);
    const pModel = f.center.clone().addScaledVector(f.n, this.offset);
    let nModel = f.n.clone();
    if (this.flip) nModel.negate();
    const pW = this.v.modelToWorld(pModel);
    const nW = this.v.dirModelToWorld(nModel).normalize();
    // three.js keeps the side the normal points to; the section normal points to the removed side
    this.plane.setFromNormalAndCoplanarPoint(nW.clone().negate(), pW);
    this.pointW = pW; this.normalW = nW;
    if (this.enabled) {
      if (!this.v.clipPlanes.includes(this.plane)) { this.v.clipPlanes.length = 0; this.v.clipPlanes.push(this.plane); this.v.applyDisplay(); }
      this._placeCaps(pW, nW);
    }
    this.v.silDirty = true;
    this.v.requestRender();
    this.dispatchEvent(new Event('change'));
  }

  // ---------------------------------------------------------------- stencil caps
  _build() {
    this._disposeCaps();
    const v = this.v;
    const R = v.radius;
    const dpr = v.renderer.getPixelRatio();
    v.parts.forEach((p, i) => {
      const base = { colorWrite: false, depthWrite: false, depthTest: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, clippingPlanes: [this.plane] };
      const back = new THREE.Mesh(p.geometry, new THREE.MeshBasicMaterial({ ...base, side: THREE.BackSide, stencilFail: THREE.IncrementWrapStencilOp, stencilZFail: THREE.IncrementWrapStencilOp, stencilZPass: THREE.IncrementWrapStencilOp }));
      const front = new THREE.Mesh(p.geometry, new THREE.MeshBasicMaterial({ ...base, side: THREE.FrontSide, stencilFail: THREE.DecrementWrapStencilOp, stencilZFail: THREE.DecrementWrapStencilOp, stencilZPass: THREE.DecrementWrapStencilOp }));
      const order = 1 + i * 0.001;
      back.renderOrder = order; front.renderOrder = order;
      [back, front].forEach((m) => { m.raycast = () => {}; m.userData.sharedGeometry = true; p.group.add(m); });
      const paper = new THREE.Color('#fbf8ef');
      const ink = new THREE.Color(p.vertexColors ? '#004225' : inkFor(p.color));
      const capMat = new THREE.ShaderMaterial({
        vertexShader: capVertex, fragmentShader: capFragment,
        uniforms: {
          paper: { value: new THREE.Vector3(paper.r, paper.g, paper.b) },
          ink: { value: new THREE.Vector3(ink.r, ink.g, ink.b) },
          spacing: { value: (7 + (i % 3)) * dpr },
          lineW: { value: Math.max(1, 0.9 * dpr) },
          dir: { value: i % 2 ? -1 : 1 },
          hatch: { value: this.hatch ? 1 : 0 },
        },
        side: THREE.DoubleSide,
        stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp,
      });
      const cap = new THREE.Mesh(new THREE.PlaneGeometry(R * 6, R * 6), capMat);
      cap.renderOrder = order + 0.0005;
      cap.onAfterRender = (renderer) => renderer.clearStencil();
      cap.frustumCulled = false;
      back.frustumCulled = false; front.frustumCulled = false;
      cap.raycast = () => {};
      cap.userData.part = p;
      v.scene.add(cap);
      this.caps.push({ part: p, back, front, cap });
    });
    // visible plane (translucent green, technical cutting-plane look)
    const pm = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x1f8a50, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false }));
    const border = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(1, 1)), new THREE.LineDashedMaterial({ color: 0x004225, dashSize: 0.04, gapSize: 0.02, transparent: true, opacity: 0.9 }));
    border.computeLineDistances();
    pm.add(border);
    pm.renderOrder = 50;
    pm.raycast = () => {};
    this.planeMesh = pm;
    v.scene.add(pm);
    this._syncVisibility();
  }

  _placeCaps(pW, nW) {
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), nW);
    for (const c of this.caps) {
      c.cap.position.copy(pW);
      c.cap.quaternion.copy(q);
      c.cap.material.uniforms.hatch.value = this.hatch ? 1 : 0;
    }
    if (this.planeMesh) {
      const s = this.v.radius * 2.3;
      this.planeMesh.position.copy(pW);
      this.planeMesh.quaternion.copy(q);
      this.planeMesh.scale.set(s, s, 1);
      this.planeMesh.children[0].material.dashSize = 0.04;
      this.planeMesh.visible = this.showPlane;
    }
    this._syncVisibility();
  }

  _syncVisibility() {
    for (const c of this.caps) {
      const vis = this.enabled && this.cap && c.part.visible && this.v.displayMode !== 'wire' && this.v.displayMode !== 'xray' && !c.part.transparent;
      c.back.visible = c.front.visible = c.cap.visible = vis;
    }
    if (this.planeMesh) this.planeMesh.visible = this.enabled && this.showPlane;
    this.v.requestRender();
  }

  setOption(k, val) {
    this[k] = val;
    if (this.enabled) this.update();
    this._syncVisibility();
  }

  _disposeCaps() {
    for (const c of this.caps) {
      c.back.parent?.remove(c.back); c.front.parent?.remove(c.front);
      c.back.material.dispose(); c.front.material.dispose();
      this.v.scene.remove(c.cap); c.cap.geometry.dispose(); c.cap.material.dispose();
    }
    this.caps = [];
    if (this.planeMesh) { this.v.scene.remove(this.planeMesh); this.planeMesh = null; }
  }
}

function inkFor(color) {
  // dark ink derived from the part colour, so different parts read apart; BRG for neutral greys
  const hsl = {};
  color.getHSL(hsl);
  if (hsl.s < 0.15) return '#004225';
  const c = new THREE.Color().setHSL(hsl.h, Math.min(0.8, hsl.s + 0.2), 0.22);
  return '#' + c.getHexString();
}
