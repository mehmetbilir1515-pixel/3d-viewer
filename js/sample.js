// Procedural sample assembly (mm): flange plate + hub + 4 bolts.
// Lets people try every tool without having a file at hand.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const SEG = 72;

function build(pos, idx) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}
function flatten(g) { const n = g.toNonIndexed(); n.computeVertexNormals(); return n; }
// smooth normals per surface (each generator is one smooth surface)
function smooth(g) { g.computeVertexNormals(); return g; }

function tube(rBot, rTop, y0, y1, seg = SEG, inward = false) {
  const pos = [], idx = [];
  for (let k = 0; k <= seg; k++) {
    const th = (k / seg) * Math.PI * 2;
    pos.push(rBot * Math.sin(th), y0, rBot * Math.cos(th), rTop * Math.sin(th), y1, rTop * Math.cos(th));
  }
  for (let k = 0; k < seg; k++) {
    const b0 = 2 * k, t0 = b0 + 1, b1 = b0 + 2, t1 = b0 + 3;
    if (!inward) idx.push(b0, b1, t0, b1, t1, t0); else idx.push(b0, t0, b1, b1, t0, t1);
  }
  return seg <= 8 ? flatten(build(pos, idx)) : smooth(build(pos, idx));
}

function annulus(rIn, rOut, y, up = true, seg = SEG) {
  const pos = [], idx = [];
  for (let k = 0; k <= seg; k++) {
    const th = (k / seg) * Math.PI * 2;
    pos.push(rIn * Math.sin(th), y, rIn * Math.cos(th), rOut * Math.sin(th), y, rOut * Math.cos(th));
  }
  for (let k = 0; k < seg; k++) {
    const i0 = 2 * k, o0 = i0 + 1, i1 = i0 + 2, o1 = i0 + 3;
    if (up) idx.push(i0, o0, o1, i0, o1, i1); else idx.push(i0, o1, o0, i0, i1, o1);
  }
  return flatten(build(pos, idx));
}

function disk(r, y, up = true, seg = SEG) {
  const pos = [0, y, 0], idx = [];
  for (let k = 0; k <= seg; k++) { const th = (k / seg) * Math.PI * 2; pos.push(r * Math.sin(th), y, r * Math.cos(th)); }
  for (let k = 1; k <= seg; k++) { if (up) idx.push(0, k, k + 1); else idx.push(0, k + 1, k); }
  return flatten(build(pos, idx));
}

function clean(g) {
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', g.attributes.position);
  out.setAttribute('normal', g.attributes.normal);
  if (g.index) out.setIndex(g.index);
  return out;
}
const merge = (list) => mergeGeometries(list.map((g) => clean(g.index ? g.toNonIndexed() : g)), false);

function plate() {
  const s = new THREE.Shape();
  const w = 60, r = 12;
  s.moveTo(-w + r, -w);
  s.lineTo(w - r, -w); s.absarc(w - r, -w + r, r, -Math.PI / 2, 0, false);
  s.lineTo(w, w - r); s.absarc(w - r, w - r, r, 0, Math.PI / 2, false);
  s.lineTo(-w + r, w); s.absarc(-w + r, w - r, r, Math.PI / 2, Math.PI, false);
  s.lineTo(-w, -w + r); s.absarc(-w + r, -w + r, r, Math.PI, Math.PI * 1.5, false);
  for (const [x, y] of [[-42, -42], [42, -42], [42, 42], [-42, 42]]) {
    const h = new THREE.Path(); h.absarc(x, y, 6.5, 0, Math.PI * 2, true); s.holes.push(h);
  }
  const c = new THREE.Path(); c.absarc(0, 0, 12, 0, Math.PI * 2, true); s.holes.push(c);
  const g = new THREE.ExtrudeGeometry(s, { depth: 12, bevelEnabled: false, curveSegments: 18 });
  g.rotateX(-Math.PI / 2);
  return clean(g);
}

function hub() {
  return merge([
    annulus(12, 30, 12, false),
    tube(30, 30, 12, 20),
    annulus(22, 30, 20, true),
    tube(22, 22, 20, 58),
    tube(22, 20, 58, 62),
    annulus(12, 20, 62, true),
    tube(12, 12, 12, 62, SEG, true),
  ]);
}

function bolt(x, z) {
  const g = merge([
    disk(10, 12, false, 6), tube(10, 10, 12, 20, 6), disk(10, 20, true, 6),
    disk(6, -16, false), tube(6, 6, -16, 12), disk(6, 12, true),
  ]);
  g.translate(x, 0, z);
  return g;
}

const NAMES = {
  tr: { title: 'Örnek flanş montajı', plate: 'Flanş plakası', hub: 'Göbek', bolt: 'Cıvata M12' },
  en: { title: 'Sample flange assembly', plate: 'Flange plate', hub: 'Hub', bolt: 'Bolt M12' },
  de: { title: 'Beispiel Flanschbaugruppe', plate: 'Flanschplatte', hub: 'Nabe', bolt: 'Schraube M12' },
};

export function sampleModel(lang = 'tr') {
  const n = NAMES[lang] || NAMES.en;
  const parts = [
    { name: n.plate, geometry: plate(), color: new THREE.Color('#b9c2ca'), depth: 0 },
    { name: n.hub, geometry: hub(), color: new THREE.Color('#8fb59d'), depth: 0 },
  ];
  [[-42, 42], [42, 42], [42, -42], [-42, -42]].forEach(([x, z], i) => {
    parts.push({ name: `${n.bolt} · ${i + 1}`, geometry: bolt(x, z), color: new THREE.Color('#5d656b'), depth: 0 });
  });
  return { name: n.title, unitKind: 'cad', parts, sample: true };
}
