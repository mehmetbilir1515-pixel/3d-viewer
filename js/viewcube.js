// ViewCube (Fusion 360 / Autodesk style): 26 tap targets (6 faces, 12 edges, 8 corners),
// drag to orbit, localized face labels, model XYZ triad.
import * as THREE from 'three';

export class ViewCube {
  constructor(el, viewer, t) {
    this.el = el;
    this.v = viewer;
    this.t = t;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 3));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    el.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-1.15, 1.15, 1.15, -1.15, 0.1, 10);
    this.scene.add(new THREE.AmbientLight(0xffffff, 2.2));
    const dl = new THREE.DirectionalLight(0xffffff, 1.2);
    dl.position.set(1, 2, 3);
    this.camera.add(dl);
    this.scene.add(this.camera);

    this.mats = [];
    for (let i = 0; i < 6; i++) this.mats.push(new THREE.MeshLambertMaterial({ color: 0xffffff }));
    this.cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.mats);
    this.scene.add(this.cube);
    this.edges = new THREE.LineSegments(new THREE.EdgesGeometry(this.cube.geometry), new THREE.LineBasicMaterial({ color: 0x3d4a43 }));
    this.scene.add(this.edges);
    this.hl = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x1f8a50, transparent: true, opacity: 0.55, depthTest: false }));
    this.hl.visible = false;
    this.hl.renderOrder = 5;
    this.scene.add(this.hl);
    this.triad = new THREE.Group();
    this.scene.add(this.triad);

    this.ray = new THREE.Raycaster();
    this.size = 0;
    this._events();
    this.redrawLabels();
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => this.redrawLabels());
    viewer.addEventListener('render', () => this.render());
    viewer.addEventListener('upaxis', () => this.buildTriad());
    this.buildTriad();
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
  }

  resize() {
    const s = this.el.clientWidth || 100;
    this.size = s;
    this.renderer.setSize(s, s, false);
    this.render();
  }

  redrawLabels() {
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    // BoxGeometry material order: +X, -X, +Y, -Y, +Z, -Z
    const keys = ['vc.right', 'vc.left', 'vc.top', 'vc.bottom', 'vc.front', 'vc.back'];
    keys.forEach((k, i) => {
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      const g = c.getContext('2d');
      g.fillStyle = dark ? '#2c3430' : '#f4f6f3';
      g.fillRect(0, 0, 256, 256);
      g.strokeStyle = dark ? '#4b5a52' : '#c9d3cc';
      g.lineWidth = 10;
      g.strokeRect(5, 5, 246, 246);
      const text = this.t(k);
      let fs = 74;
      g.font = `700 ${fs}px -apple-system, "Segoe UI", Roboto, sans-serif`;
      while (g.measureText(text).width > 220 && fs > 30) { fs -= 4; g.font = `700 ${fs}px -apple-system, "Segoe UI", Roboto, sans-serif`; }
      g.fillStyle = dark ? '#e9efe9' : '#1d2a23';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(text, 128, 132);
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      if (this.mats[i].map) this.mats[i].map.dispose();
      this.mats[i].map = tex;
      this.mats[i].needsUpdate = true;
    });
    this.edges.material.color.set(dark ? 0x7d8c84 : 0x3d4a43);
    this.render();
  }

  buildTriad() {
    this.triad.clear();
    const q = this.v.root.quaternion;
    const o = new THREE.Vector3(-0.78, -0.78, -0.78);
    const axes = [['X', 0xd0342c, new THREE.Vector3(1, 0, 0)], ['Y', 0x23963c, new THREE.Vector3(0, 1, 0)], ['Z', 0x2a6fdb, new THREE.Vector3(0, 0, 1)]];
    for (const [name, col, dir] of axes) {
      const d = dir.clone().applyQuaternion(q);
      const end = o.clone().addScaledVector(d, 0.62);
      const geo = new THREE.BufferGeometry().setFromPoints([o, end]);
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: col, depthTest: false }));
      line.renderOrder = 10;
      this.triad.add(line);
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const g = c.getContext('2d');
      g.fillStyle = '#' + new THREE.Color(col).getHexString();
      g.font = '800 46px -apple-system, "Segoe UI", sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(name, 32, 34);
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false }));
      sp.scale.setScalar(0.3);
      sp.position.copy(o).addScaledVector(d, 0.8);
      sp.renderOrder = 11;
      this.triad.add(sp);
    }
    this.render();
  }

  render() {
    const q = this.v.controls.quat;
    this.camera.position.set(0, 0, 4).applyQuaternion(q);
    this.camera.quaternion.copy(q);
    this.camera.updateMatrixWorld();
    this.renderer.render(this.scene, this.camera);
  }

  _hitDir(clientX, clientY) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -(((clientY - r.top) / r.height) * 2 - 1));
    this.ray.setFromCamera(ndc, this.camera);
    const h = this.ray.intersectObject(this.cube, false)[0];
    if (!h) return null;
    const p = h.point;
    const lim = 0.5 - 0.17;
    const d = new THREE.Vector3(Math.abs(p.x) > lim ? Math.sign(p.x) : 0, Math.abs(p.y) > lim ? Math.sign(p.y) : 0, Math.abs(p.z) > lim ? Math.sign(p.z) : 0);
    if (d.lengthSq() === 0) return null;
    return d;
  }

  _showHl(d) {
    if (!d) { this.hl.visible = false; this.render(); return; }
    const s = new THREE.Vector3(d.x ? 0.2 : 0.68, d.y ? 0.2 : 0.68, d.z ? 0.2 : 0.68);
    const nz = Math.abs(d.x) + Math.abs(d.y) + Math.abs(d.z);
    if (nz === 1) s.set(d.x ? 0.04 : 0.68, d.y ? 0.04 : 0.68, d.z ? 0.04 : 0.68);
    this.hl.scale.copy(s);
    this.hl.position.set(d.x * (0.5 - s.x / 2 + 0.012), d.y * (0.5 - s.y / 2 + 0.012), d.z * (0.5 - s.z / 2 + 0.012));
    this.hl.visible = true;
    this.render();
  }

  _events() {
    const dom = this.renderer.domElement;
    dom.style.touchAction = 'none';
    let drag = null;
    dom.addEventListener('pointerdown', (e) => {
      dom.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: false };
      this._showHl(this._hitDir(e.clientX, e.clientY));
      this.v.controls.stopAnimation();
    });
    dom.addEventListener('pointermove', (e) => {
      if (!drag) {
        if (e.pointerType === 'mouse') this._showHl(this._hitDir(e.clientX, e.clientY));
        return;
      }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 5) { drag.moved = true; this._showHl(null); }
      if (drag.moved) this.v.controls.rotate(dx * 1.6, dy * 1.6);
    });
    const up = (e) => {
      if (!drag) return;
      if (!drag.moved) {
        const d = this._hitDir(e.clientX, e.clientY);
        if (d) this.v.viewFromDirection(d.normalize());
      }
      drag = null;
      setTimeout(() => this._showHl(null), 180);
    };
    dom.addEventListener('pointerup', up);
    dom.addEventListener('pointercancel', () => { drag = null; this._showHl(null); });
    dom.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !drag) this._showHl(null); });
  }
}
