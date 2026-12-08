// File loading: STEP/STP/IGES/BREP (OpenCascade worker), STL, OBJ(+MTL), GLB/GLTF, PLY, 3MF, HTML.
// Every loader returns a normalised model: { name, unitKind: 'cad'|'mesh', parts: [{ name, geometry, color, brepFaces, depth }] }
import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';

export const SUPPORTED = ['step', 'stp', 'iges', 'igs', 'brep', 'brp', 'stl', 'obj', 'mtl', 'glb', 'gltf', 'ply', '3mf', 'html', 'htm'];
const PRIORITY = ['step', 'stp', 'iges', 'igs', 'brep', 'brp', 'stl', 'obj', 'glb', 'gltf', '3mf', 'ply', 'html', 'htm'];

export const extOf = (name) => (name.split('.').pop() || '').toLowerCase();

const QUALITY = {
  draft: { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.003, angularDeflection: 0.5 },
  normal: { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0012, angularDeflection: 0.3 },
  fine: { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0004, angularDeflection: 0.15 },
};

export class LoadError extends Error {
  constructor(code, msg) { super(msg || code); this.code = code; }
}

/** files: array of File-like objects ({name, arrayBuffer(), text()}) */
export async function loadFiles(files, { onStatus = () => {}, quality = 'normal' } = {}) {
  const list = Array.from(files);
  if (!list.length) throw new LoadError('empty');
  const main = list
    .filter((f) => PRIORITY.includes(extOf(f.name)))
    .sort((a, b) => PRIORITY.indexOf(extOf(a.name)) - PRIORITY.indexOf(extOf(b.name)))[0];
  if (!main) throw new LoadError('unsupported', extOf(list[0].name) || list[0].name);
  const ext = extOf(main.name);
  onStatus('reading');
  const baseName = main.name;

  if (['step', 'stp', 'iges', 'igs', 'brep', 'brp'].includes(ext)) {
    const fmt = ext === 'iges' || ext === 'igs' ? 'iges' : ext === 'brep' || ext === 'brp' ? 'brep' : 'step';
    const buf = await main.arrayBuffer();
    const parts = await loadOcct(buf, fmt, QUALITY[quality] || QUALITY.normal, onStatus);
    return { name: baseName, unitKind: 'cad', parts };
  }
  if (ext === 'stl') {
    const buf = await main.arrayBuffer();
    onStatus('parsing');
    return { name: baseName, unitKind: 'mesh', parts: parseSTL(buf, stripExt(baseName)) };
  }
  if (ext === 'obj') {
    const text = await main.text();
    const mtlFile = list.find((f) => extOf(f.name) === 'mtl');
    const mtlText = mtlFile ? await mtlFile.text() : null;
    onStatus('parsing');
    return { name: baseName, unitKind: 'mesh', parts: parseOBJ(text, mtlText, stripExt(baseName)) };
  }
  if (ext === 'glb' || ext === 'gltf') {
    const buf = await main.arrayBuffer();
    onStatus('parsing');
    return { name: baseName, unitKind: 'mesh', parts: await parseGLTF(buf) };
  }
  if (ext === 'ply') {
    const buf = await main.arrayBuffer();
    onStatus('parsing');
    return { name: baseName, unitKind: 'mesh', parts: await parsePLY(buf, stripExt(baseName)) };
  }
  if (ext === '3mf') {
    const buf = await main.arrayBuffer();
    onStatus('parsing');
    return { name: baseName, unitKind: 'mesh', parts: await parse3MF(buf) };
  }
  if (ext === 'html' || ext === 'htm') {
    const text = await main.text();
    onStatus('html');
    const found = await extractFromHtml(text, onStatus);
    if (found && found.parts && found.parts.length) return { name: baseName, unitKind: found.unitKind || 'mesh', parts: found.parts };
    return { name: baseName, html: text, parts: [] };
  }
  throw new LoadError('unsupported', ext);
}

const stripExt = (n) => n.replace(/\.[^.]+$/, '');

// ---------------------------------------------------------------- OpenCascade
let worker = null, reqId = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./occt-worker.js', import.meta.url));
  worker.onmessage = (e) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    if (e.data.status) { p.onStatus(e.data.status === 'kernel' ? 'kernel' : 'step'); return; }
    pending.delete(e.data.id);
    if (e.data.ok) p.resolve(e.data); else p.reject(e.data.error && e.data.error.startsWith('KERNEL:') ? new LoadError('kernel', e.data.error) : new LoadError('failed', e.data.error));
  };
  worker.onerror = (e) => {
    for (const [, p] of pending) p.reject(new LoadError('kernel', e.message));
    pending.clear();
    worker.terminate();
    worker = null;
  };
  return worker;
}

function loadOcct(buffer, format, params, onStatus) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    pending.set(id, { resolve, reject, onStatus });
    getWorker().postMessage({ id, format, buffer, params }, [buffer]);
  }).then((res) => occtToParts(res));
}

function occtToParts(res) {
  const parts = [];
  const meshes = res.meshes;
  const used = new Set();
  const walk = (node, depth) => {
    for (const mi of node.meshes || []) {
      if (used.has(mi) || !meshes[mi]) continue;
      used.add(mi);
      parts.push(occtMeshToPart(meshes[mi], meshes[mi].name || node.name, depth));
    }
    for (const ch of node.children || []) walk(ch, depth + (node.meshes && node.meshes.length ? 1 : 0));
  };
  if (res.root) walk(res.root, 0);
  meshes.forEach((m, i) => { if (!used.has(i)) parts.push(occtMeshToPart(m, m.name, 0)); });
  return parts;
}

function occtMeshToPart(m, name, depth) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(m.position, 3));
  if (m.normal && m.normal.length === m.position.length) g.setAttribute('normal', new THREE.BufferAttribute(m.normal, 3));
  g.setIndex(new THREE.BufferAttribute(m.index, 1));
  if (!g.attributes.normal) g.computeVertexNormals();
  let color = null;
  if (m.color) color = new THREE.Color().setRGB(m.color[0], m.color[1], m.color[2], THREE.SRGBColorSpace);
  // per-face colours → vertex colours (OCCT stores vertices per face)
  const faceCols = m.brep_faces.filter((f) => f.color);
  if (faceCols.length) {
    const distinct = new Set(faceCols.map((f) => f.color.join(',')));
    if (distinct.size === 1 && !color) {
      const c = faceCols[0].color;
      color = new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
    } else if (distinct.size >= 1) {
      const base = color || new THREE.Color(0xb9c3cc);
      const cols = new Float32Array(m.position.length);
      for (let i = 0; i < cols.length; i += 3) { cols[i] = base.r; cols[i + 1] = base.g; cols[i + 2] = base.b; }
      const tmp = new THREE.Color();
      for (const f of m.brep_faces) {
        if (!f.color) continue;
        tmp.setRGB(f.color[0], f.color[1], f.color[2], THREE.SRGBColorSpace);
        for (let t = f.first; t <= f.last; t++) for (let k = 0; k < 3; k++) {
          const v = m.index[t * 3 + k] * 3;
          cols[v] = tmp.r; cols[v + 1] = tmp.g; cols[v + 2] = tmp.b;
        }
      }
      g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
      if (!color) color = new THREE.Color(1, 1, 1);
      else color = new THREE.Color(1, 1, 1);
    }
  }
  return { name: name || '', geometry: g, color, brepFaces: m.brep_faces, depth };
}

// ---------------------------------------------------------------- mesh formats
export function parseSTL(buf, name) {
  const g = new STLLoader().parse(buf);
  if (!g.attributes.position || g.attributes.position.count === 0) throw new LoadError('empty');
  let color = null;
  if (g.hasColors && g.attributes.color) { /* keep vertex colours */ color = new THREE.Color(1, 1, 1); }
  else g.deleteAttribute('color');
  return [{ name, geometry: clean(g), color, brepFaces: null, depth: 0 }];
}

export function parseOBJ(text, mtlText, name) {
  const loader = new OBJLoader();
  if (mtlText) {
    const mats = new MTLLoader().parse(mtlText, '');
    mats.preload();
    loader.setMaterials(mats);
  }
  const group = loader.parse(text);
  return partsFromObject(group, name);
}

async function parseGLTF(buf) {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const gltf = await new GLTFLoader().parseAsync(buf, '');
  return partsFromObject(gltf.scene, 'glTF');
}

async function parsePLY(buf, name) {
  const { PLYLoader } = await import('three/addons/loaders/PLYLoader.js');
  const g = new PLYLoader().parse(buf);
  if (!g.index && !g.attributes.position) throw new LoadError('empty');
  const hasCol = !!g.attributes.color;
  return [{ name, geometry: clean(g, hasCol), color: hasCol ? new THREE.Color(1, 1, 1) : null, brepFaces: null, depth: 0 }];
}

async function parse3MF(buf) {
  const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
  const group = new ThreeMFLoader().parse(buf);
  return partsFromObject(group, '3MF');
}

function partsFromObject(root, fallbackName) {
  root.updateMatrixWorld(true);
  const parts = [];
  let i = 0;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
    if (o.geometry.attributes.position.count < 3) return;
    i++;
    let g = o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
    const hasCol = !!(g.attributes.color && mat && mat.vertexColors);
    g = clean(g, hasCol);
    let color = mat && mat.color ? mat.color.clone() : null;
    if (hasCol) color = new THREE.Color(1, 1, 1);
    parts.push({ name: o.name || (o.parent && o.parent.name) || `${fallbackName} ${i}`, geometry: g, color, brepFaces: null, depth: 0 });
  });
  if (!parts.length) throw new LoadError('empty');
  return parts;
}

/** keep position/normal(/color) only, de-interleave, ensure normals */
export function clean(g, keepColor = false) {
  const out = new THREE.BufferGeometry();
  const copy = (attr) => {
    if (!attr) return null;
    if (attr.isInterleavedBufferAttribute || !(attr.array instanceof Float32Array)) {
      const arr = new Float32Array(attr.count * attr.itemSize);
      for (let i = 0; i < attr.count; i++) for (let k = 0; k < attr.itemSize; k++) arr[i * attr.itemSize + k] = attr.getComponent(i, k);
      return new THREE.BufferAttribute(arr, attr.itemSize);
    }
    return attr;
  };
  out.setAttribute('position', copy(g.attributes.position));
  if (g.attributes.normal) out.setAttribute('normal', copy(g.attributes.normal));
  if (keepColor && g.attributes.color) {
    const c = copy(g.attributes.color);
    out.setAttribute('color', c.itemSize === 3 ? c : toRGB(c));
  }
  if (g.index) out.setIndex(g.index);
  if (!out.attributes.normal) out.computeVertexNormals();
  return out;
}
function toRGB(attr) {
  const arr = new Float32Array(attr.count * 3);
  for (let i = 0; i < attr.count; i++) { arr[i * 3] = attr.getX(i); arr[i * 3 + 1] = attr.getY(i); arr[i * 3 + 2] = attr.getZ(i); }
  return new THREE.BufferAttribute(arr, 3);
}

// ---------------------------------------------------------------- HTML
// Looks for real 3D data inside an HTML page: embedded model files (data: URIs / base64),
// three.js scene JSON, Plotly mesh3d/surface traces, X3D/X3DOM scenes and inline STL/OBJ text.
export async function extractFromHtml(text) {
  // 1) embedded binary/text models (data URIs or long base64 strings)
  const blobs = findEmbeddedModels(text);
  for (const b of blobs) {
    try {
      const parts = await parseByMagic(b.bytes, b.name);
      if (parts && parts.length) return { parts, unitKind: b.cad ? 'cad' : 'mesh' };
    } catch (e) { /* try next */ }
  }
  // 2) three.js JSON (Object3D.toJSON)
  try {
    const parts = await threeJsonParts(text);
    if (parts.length) return { parts };
  } catch (e) { /* ignore */ }
  // 3) Plotly
  try {
    const parts = plotlyParts(text);
    if (parts.length) return { parts };
  } catch (e) { /* ignore */ }
  // 4) X3D / X3DOM
  try {
    const parts = x3dParts(text);
    if (parts.length) return { parts };
  } catch (e) { /* ignore */ }
  // 5) inline STL / OBJ text
  try {
    const parts = inlineTextParts(text);
    if (parts.length) return { parts };
  } catch (e) { /* ignore */ }
  return null;
}

function b64ToBytes(b64) {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function findEmbeddedModels(text) {
  const found = [];
  const reData = /data:([a-zA-Z0-9.+\/-]*)((?:;[a-zA-Z0-9=._-]+)*);base64,([A-Za-z0-9+/=]{200,})/g;
  let m;
  while ((m = reData.exec(text))) {
    const mime = m[1] || '';
    if (/^image\/|^font\/|^audio\/|^video\/|css|javascript|^text\/html/.test(mime)) continue;
    try { found.push({ bytes: b64ToBytes(m[3]), name: mime }); } catch (e) { /* ignore */ }
  }
  // naked base64 strings that start with a known magic
  const reB64 = /["'`]((?:Z2xURg|c29saWQg|U09MSUQg|SVNPLTEwMzAzLTIx|cGx5Cm|cGx5DQ)[A-Za-z0-9+/=\s\\n]{200,})["'`]/g;
  while ((m = reB64.exec(text))) {
    try { found.push({ bytes: b64ToBytes(m[1].replace(/\\n/g, '')), name: 'base64' }); } catch (e) { /* ignore */ }
  }
  return found;
}

async function parseByMagic(bytes, name) {
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 256)));
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (head.startsWith('glTF')) return parseGLTF(buf);
  if (head.startsWith('ISO-10303-21')) return loadOcct(buf, 'step', QUALITY.normal, () => {});
  if (head.startsWith('ply')) return parsePLY(buf, 'PLY');
  if (head.startsWith('PK')) return parse3MF(buf);
  if (/^\s*solid\s/.test(head) && new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 2000))).includes('facet')) return parseSTL(buf, 'STL');
  if (bytes.length > 84) {
    const dv = new DataView(buf);
    const n = dv.getUint32(80, true);
    if (84 + n * 50 === bytes.length) return parseSTL(buf, 'STL');
  }
  if (/model\/obj|text\/plain/.test(name)) {
    const txt = new TextDecoder().decode(bytes);
    if (/^v\s/m.test(txt) && /^f\s/m.test(txt)) return parseOBJ(txt, null, 'OBJ');
  }
  return null;
}

function matchBracket(text, start) {
  const open = text[start], close = open === '[' ? ']' : '}';
  let depth = 0, inStr = false, q = '', esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === q) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; q = c; continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

async function threeJsonParts(text) {
  const parts = [];
  const re = /\{\s*"metadata"\s*:\s*\{[^}]*"type"\s*:\s*"Object"/g;
  let m;
  while ((m = re.exec(text))) {
    const end = matchBracket(text, m.index);
    if (end < 0) continue;
    const json = JSON.parse(text.slice(m.index, end + 1));
    const obj = await new THREE.ObjectLoader().parseAsync(json);
    parts.push(...partsFromObject(obj, 'three.js'));
  }
  return parts;
}

const DTYPES = { f8: Float64Array, f4: Float32Array, i4: Int32Array, u4: Uint32Array, i2: Int16Array, u2: Uint16Array, i1: Int8Array, u1: Uint8Array };
function plotArr(v) {
  if (!v) return null;
  if (Array.isArray(v)) return v;
  if (v.bdata && v.dtype && DTYPES[v.dtype]) {
    const bytes = b64ToBytes(v.bdata);
    const arr = Array.from(new DTYPES[v.dtype](bytes.buffer, 0, bytes.byteLength / DTYPES[v.dtype].BYTES_PER_ELEMENT));
    if (v.shape) {
      const shape = String(v.shape).split(',').map((s) => parseInt(s, 10));
      if (shape.length === 2) {
        const rows = [];
        for (let r = 0; r < shape[0]; r++) rows.push(arr.slice(r * shape[1], (r + 1) * shape[1]));
        return rows;
      }
    }
    return arr;
  }
  return null;
}

function plotlyParts(text) {
  const parts = [];
  const re = /Plotly\.(?:newPlot|react|plot)\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    const s = text.indexOf('[', m.index);
    if (s < 0) continue;
    const e = matchBracket(text, s);
    if (e < 0) continue;
    let data;
    try { data = JSON.parse(text.slice(s, e + 1)); } catch (err) { continue; }
    data.forEach((tr, ti) => {
      if (!tr || typeof tr !== 'object') return;
      const col = tr.color && typeof tr.color === 'string' ? safeColor(tr.color) : null;
      if (tr.type === 'mesh3d') {
        const x = plotArr(tr.x), y = plotArr(tr.y), z = plotArr(tr.z), I = plotArr(tr.i), J = plotArr(tr.j), K = plotArr(tr.k);
        if (!x || !y || !z || !I || !J || !K) return;
        const pos = new Float32Array(x.length * 3);
        for (let i = 0; i < x.length; i++) { pos[i * 3] = x[i]; pos[i * 3 + 1] = y[i]; pos[i * 3 + 2] = z[i]; }
        const idx = new Uint32Array(I.length * 3);
        for (let i = 0; i < I.length; i++) { idx[i * 3] = I[i]; idx[i * 3 + 1] = J[i]; idx[i * 3 + 2] = K[i]; }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setIndex(new THREE.BufferAttribute(idx, 1));
        g.computeVertexNormals();
        parts.push({ name: tr.name || `mesh3d ${ti + 1}`, geometry: g, color: col, brepFaces: null, depth: 0 });
      } else if (tr.type === 'surface') {
        const Z = plotArr(tr.z);
        if (!Z || !Array.isArray(Z[0])) return;
        const rows = Z.length, cols = Z[0].length;
        const X = plotArr(tr.x), Y = plotArr(tr.y);
        const gx = (r, c) => (X ? (Array.isArray(X[0]) ? X[r][c] : X[c]) : c);
        const gy = (r, c) => (Y ? (Array.isArray(Y[0]) ? Y[r][c] : Y[r]) : r);
        const pos = new Float32Array(rows * cols * 3);
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
          const o = (r * cols + c) * 3;
          pos[o] = gx(r, c); pos[o + 1] = gy(r, c); pos[o + 2] = Z[r][c];
        }
        const idx = [];
        for (let r = 0; r < rows - 1; r++) for (let c = 0; c < cols - 1; c++) {
          const a = r * cols + c, b = a + 1, d = a + cols, e2 = d + 1;
          if ([a, b, d, e2].some((v) => !isFinite(pos[v * 3 + 2]))) continue;
          idx.push(a, b, e2, a, e2, d);
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setIndex(idx);
        g.computeVertexNormals();
        parts.push({ name: tr.name || `surface ${ti + 1}`, geometry: g, color: col, brepFaces: null, depth: 0 });
      }
    });
  }
  return parts;
}

function safeColor(s) {
  try { const c = new THREE.Color(); c.setStyle(s); return c; } catch (e) { return null; }
}

function x3dParts(text) {
  if (!/indexedfaceset|indexedtriangleset/i.test(text)) return [];
  const doc = new DOMParser().parseFromString(text, 'text/html');
  const parts = [];
  const nodes = doc.querySelectorAll('indexedfaceset, indexedtriangleset');
  let i = 0;
  nodes.forEach((node) => {
    const coord = node.querySelector('coordinate');
    if (!coord) return;
    const pts = (coord.getAttribute('point') || '').trim().split(/[\s,]+/).map(Number);
    if (pts.length < 9) return;
    const isTri = node.tagName.toLowerCase() === 'indexedtriangleset';
    const ci = (node.getAttribute(isTri ? 'index' : 'coordindex') || '').trim().split(/[\s,]+/).filter((s) => s !== '').map(Number);
    const idx = [];
    if (isTri) { for (let k = 0; k + 2 < ci.length; k += 3) idx.push(ci[k], ci[k + 1], ci[k + 2]); }
    else {
      let poly = [];
      const flush = () => { for (let k = 1; k + 1 < poly.length; k++) idx.push(poly[0], poly[k], poly[k + 1]); poly = []; };
      for (const v of ci) { if (v < 0) flush(); else poly.push(v); }
      flush();
    }
    if (!idx.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts.slice(0, Math.floor(pts.length / 3) * 3), 3));
    g.setIndex(idx);
    g.applyMatrix4(x3dMatrix(node));
    const ng = g.toNonIndexed();
    ng.computeVertexNormals();
    let color = null;
    const shape = node.closest('shape');
    const mat = shape && shape.querySelector('material');
    if (mat && mat.getAttribute('diffusecolor')) {
      const c = mat.getAttribute('diffusecolor').trim().split(/[\s,]+/).map(Number);
      if (c.length >= 3) color = new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
    }
    i++;
    const def = (shape && shape.getAttribute('def')) || node.getAttribute('def');
    parts.push({ name: def || `X3D ${i}`, geometry: ng, color, brepFaces: null, depth: 0 });
  });
  return parts;
}

function x3dMatrix(node) {
  const m = new THREE.Matrix4();
  const chain = [];
  for (let n = node.parentElement; n; n = n.parentElement) if (n.tagName && n.tagName.toLowerCase() === 'transform') chain.push(n);
  for (let k = chain.length - 1; k >= 0; k--) {
    const tnode = chain[k];
    const nums = (a, d) => (tnode.getAttribute(a) || d).trim().split(/[\s,]+/).map(Number);
    const tr = nums('translation', '0 0 0'), sc = nums('scale', '1 1 1'), ro = nums('rotation', '0 0 1 0');
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(ro[0], ro[1], ro[2]).normalize(), ro[3] || 0);
    const local = new THREE.Matrix4().compose(new THREE.Vector3(tr[0], tr[1], tr[2]), q, new THREE.Vector3(sc[0], sc[1], sc[2]));
    m.multiply(local);
  }
  return m;
}

function inlineTextParts(text) {
  const parts = [];
  const stlRe = /solid[^\n]*\n[\s\S]*?endsolid[^\n<]*/g;
  let m;
  while ((m = stlRe.exec(text))) {
    if (!/facet\s+normal/.test(m[0].slice(0, 2000))) continue;
    const enc = new TextEncoder().encode(m[0]);
    parts.push(...parseSTL(enc.buffer, 'STL'));
  }
  if (parts.length) return parts;
  const doc = new DOMParser().parseFromString(text, 'text/html');
  for (const el of doc.querySelectorAll('script, pre, textarea')) {
    const s = el.textContent || '';
    if (/^\s*v\s+-?[\d.]+(e[-+]?\d+)?\s+-?[\d.]+/mi.test(s) && /^\s*f\s+\d/m.test(s)) {
      try { parts.push(...parseOBJ(s, null, 'OBJ')); } catch (e) { /* ignore */ }
    }
  }
  return parts;
}

/** Fetch a model from a URL (for ?url= links) and wrap it as a File. */
export async function fetchAsFile(url) {
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new LoadError('url', res.status + '');
  const blob = await res.blob();
  let name = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || 'model');
  if (!name.includes('.')) name += '.stl';
  return new File([blob], name);
}
