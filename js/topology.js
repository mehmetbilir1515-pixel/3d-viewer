// Mesh topology: merges vertices, finds triangle adjacency, segments faces ("regions"),
// extracts feature edges (region boundaries), chains them into CAD-like edges and
// classifies faces (plane / cylinder / sphere) and edges (line / circle / arc).
// For STEP/IGES the B-rep face ids from OpenCascade are used as regions, so faces and
// edges match the CAD model exactly.
import * as THREE from 'three';
import { eigenSym3, fitCircle3D, fitSphere, basisFromNormal } from './geom.js';

export const TOPO_MAX_TRIS = 900000;

export function buildTopology(geometry, { brepFaces = null, smoothAngle = 25 } = {}) {
  const pos = geometry.attributes.position;
  const nrmAttr = geometry.attributes.normal || null;
  const idx = geometry.index;
  const nt = idx ? idx.count / 3 : pos.count / 3;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const diag = geometry.boundingBox.getSize(new THREE.Vector3()).length() || 1;

  // ---------- 1. merge coincident vertices ----------
  const n = pos.count;
  const eps = diag * 1e-6;
  const inv = 1 / eps;
  const remap = new Uint32Array(n);
  const qx = new Int32Array(n), qy = new Int32Array(n), qz = new Int32Array(n);
  const next = new Int32Array(n);
  const vtmp = new Float32Array(n * 3);
  const head = new Map();
  let mc = 0;
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const ix = Math.round(x * inv), iy = Math.round(y * inv), iz = Math.round(z * inv);
    const h = (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) | 0;
    let m = head.get(h);
    let found = -1;
    const first = m;
    while (m !== undefined && m >= 0) {
      if (qx[m] === ix && qy[m] === iy && qz[m] === iz) { found = m; break; }
      m = next[m];
      if (m === -1) break;
    }
    if (found < 0) {
      found = mc++;
      qx[found] = ix; qy[found] = iy; qz[found] = iz;
      vtmp[found * 3] = x; vtmp[found * 3 + 1] = y; vtmp[found * 3 + 2] = z;
      next[found] = first === undefined ? -1 : first;
      head.set(h, found);
    }
    remap[i] = found;
  }
  const vPos = vtmp.slice(0, mc * 3);

  // ---------- 2. triangles, normals, areas ----------
  const tris = new Uint32Array(nt * 3);
  const orig = idx ? null : null;
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const o = idx ? idx.getX(t * 3 + k) : t * 3 + k;
      tris[t * 3 + k] = remap[o];
    }
  }
  const triN = new Float32Array(nt * 3);
  const triA = new Float32Array(nt);
  for (let t = 0; t < nt; t++) {
    const a = tris[t * 3] * 3, b = tris[t * 3 + 1] * 3, c = tris[t * 3 + 2] * 3;
    const ux = vPos[b] - vPos[a], uy = vPos[b + 1] - vPos[a + 1], uz = vPos[b + 2] - vPos[a + 2];
    const vx = vPos[c] - vPos[a], vy = vPos[c + 1] - vPos[a + 1], vz = vPos[c + 2] - vPos[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    triA[t] = l * 0.5;
    if (l > 0) { nx /= l; ny /= l; nz /= l; }
    triN[t * 3] = nx; triN[t * 3 + 1] = ny; triN[t * 3 + 2] = nz;
  }
  // collapsed = two corners merged into the same vertex (e.g. earcut hole bridges); such triangles
  // would pair their own edge with itself and break adjacency, so they are kept out of it entirely
  const collapsed = (t) => tris[t * 3] === tris[t * 3 + 1] || tris[t * 3 + 1] === tris[t * 3 + 2] || tris[t * 3] === tris[t * 3 + 2];
  const degenerate = (t) => triA[t] <= 0 || collapsed(t);

  // ---------- 3. adjacency ----------
  const nb = new Int32Array(nt * 3).fill(-1);
  const edgeMap = new Map();
  for (let t = 0; t < nt; t++) {
    if (collapsed(t)) continue;
    for (let e = 0; e < 3; e++) {
      const a = tris[t * 3 + e], b = tris[t * 3 + ((e + 1) % 3)];
      if (a === b) continue;
      const key = a < b ? a * mc + b : b * mc + a;
      const v = edgeMap.get(key);
      if (v === undefined) edgeMap.set(key, t * 3 + e);
      else if (v >= 0) {
        const t2 = (v / 3) | 0;
        nb[t * 3 + e] = t2; nb[v] = t;
        edgeMap.set(key, -1);
      } else {
        nb[t * 3 + e] = -2; // non-manifold
      }
    }
  }
  edgeMap.clear();

  // ---------- 4. regions ----------
  const triRegion = new Int32Array(nt).fill(-1);
  let R = 0;
  if (brepFaces && brepFaces.length) {
    for (let f = 0; f < brepFaces.length; f++) {
      const bf = brepFaces[f];
      for (let t = bf.first; t <= bf.last && t < nt; t++) triRegion[t] = f;
    }
    R = brepFaces.length;
  }
  const cosT = Math.cos(THREE.MathUtils.degToRad(smoothAngle));
  const stack = new Int32Array(nt);
  const dotN = (a, b) => triN[a * 3] * triN[b * 3] + triN[a * 3 + 1] * triN[b * 3 + 1] + triN[a * 3 + 2] * triN[b * 3 + 2];

  if (!(brepFaces && brepFaces.length)) {
    // Plain meshes (STL/OBJ…): growing by neighbour angle alone runs straight through tangent
    // fillets and swallows whole parts. CAD faces are recovered in two steps instead:
    // (1) planar patches (normals within 0.5° of the seed) that are real faces, then
    // (2) the rest is grown smoothly into fillets, cylinders, spheres…
    const cosP = Math.cos(THREE.MathUtils.degToRad(0.5));
    const patch = new Int32Array(nt).fill(-1);
    const pArea = [], pSeed = [];
    let totalArea = 0;
    for (let t = 0; t < nt; t++) {
      totalArea += triA[t];
      if (patch[t] >= 0 || degenerate(t)) continue;
      const p = pArea.length;
      pSeed.push(t);
      let a = 0, sp = 0;
      stack[sp++] = t; patch[t] = p;
      while (sp) {
        const u = stack[--sp];
        a += triA[u];
        for (let e = 0; e < 3; e++) {
          const w = nb[u * 3 + e];
          if (w < 0 || patch[w] >= 0 || degenerate(w)) continue;
          if (dotN(w, t) >= cosP && dotN(w, u) >= cosP) { patch[w] = p; stack[sp++] = w; }
        }
      }
      pArea.push(a);
    }
    // A patch is a real face unless it is just one facet strip of a tessellated curved surface:
    // those meet their neighbours smoothly and are about as big as them.
    // Also reject long thin strips with smooth sides (facets of fillets / cylinders): in-plane
    // extent ratio below ~1:7, measured along the patch's longest edge and across it.
    const P = pArea.length;
    const nbSum = new Float64Array(P), nbCnt = new Int32Array(P), perim = new Float64Array(P), smoothLen = new Float64Array(P);
    const longE = new Float64Array(P * 3), longL = new Float64Array(P);
    for (let t = 0; t < nt; t++) {
      const pa = patch[t];
      if (pa < 0) continue;
      for (let e = 0; e < 3; e++) {
        const a = tris[t * 3 + e] * 3, b = tris[t * 3 + ((e + 1) % 3)] * 3;
        const ex = vPos[b] - vPos[a], ey = vPos[b + 1] - vPos[a + 1], ez = vPos[b + 2] - vPos[a + 2];
        const len = Math.hypot(ex, ey, ez);
        if (len > longL[pa]) { longL[pa] = len; longE[pa * 3] = ex / len; longE[pa * 3 + 1] = ey / len; longE[pa * 3 + 2] = ez / len; }
        const w = nb[t * 3 + e];
        if (w >= 0 && patch[w] === pa) continue;
        perim[pa] += len;
        if (w < 0 || patch[w] < 0) continue;
        if (dotN(t, w) >= cosT) { nbSum[pa] += pArea[patch[w]]; nbCnt[pa]++; smoothLen[pa] += len; }
      }
    }
    // extents along u (longest edge) and v = n × u
    const ext = new Float64Array(P * 4);
    for (let p = 0; p < P; p++) { ext[p * 4] = ext[p * 4 + 2] = Infinity; ext[p * 4 + 1] = ext[p * 4 + 3] = -Infinity; }
    for (let t = 0; t < nt; t++) {
      const pa = patch[t];
      if (pa < 0) continue;
      const s = pSeed[pa];
      const ux = longE[pa * 3], uy = longE[pa * 3 + 1], uz = longE[pa * 3 + 2];
      const nx = triN[s * 3], ny = triN[s * 3 + 1], nz = triN[s * 3 + 2];
      const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
      for (let k = 0; k < 3; k++) {
        const i = tris[t * 3 + k] * 3;
        const pu = vPos[i] * ux + vPos[i + 1] * uy + vPos[i + 2] * uz, pv = vPos[i] * vx + vPos[i + 1] * vy + vPos[i + 2] * vz;
        if (pu < ext[pa * 4]) ext[pa * 4] = pu; if (pu > ext[pa * 4 + 1]) ext[pa * 4 + 1] = pu;
        if (pv < ext[pa * 4 + 2]) ext[pa * 4 + 2] = pv; if (pv > ext[pa * 4 + 3]) ext[pa * 4 + 3] = pv;
      }
    }
    const patchRegion = new Int32Array(P).fill(-1);
    for (let p = 0; p < P; p++) {
      const A = pArea[p];
      const du = ext[p * 4 + 1] - ext[p * 4], dv = ext[p * 4 + 3] - ext[p * 4 + 2];
      const ratio = Math.max(du, dv) > 0 ? Math.min(du, dv) / Math.max(du, dv) : 1;
      const smoothStrip = ratio < 0.15 && smoothLen[p] > 0.6 * perim[p];
      const big = nbCnt[p] === 0 || A >= 3 * (nbSum[p] / nbCnt[p]) || A >= totalArea * 0.08;
      if (big && !smoothStrip) patchRegion[p] = R++;
    }
    for (let t = 0; t < nt; t++) if (patch[t] >= 0 && patchRegion[patch[t]] >= 0) triRegion[t] = patchRegion[patch[t]];
  }

  for (let t = 0; t < nt; t++) {
    if (triRegion[t] >= 0 || degenerate(t)) continue;
    const r = R++;
    let sp = 0;
    stack[sp++] = t; triRegion[t] = r;
    while (sp) {
      const u = stack[--sp];
      for (let e = 0; e < 3; e++) {
        const w = nb[u * 3 + e];
        if (w < 0 || triRegion[w] >= 0 || degenerate(w)) continue;
        const d = triN[u * 3] * triN[w * 3] + triN[u * 3 + 1] * triN[w * 3 + 1] + triN[u * 3 + 2] * triN[w * 3 + 2];
        if (d >= cosT) { triRegion[w] = r; stack[sp++] = w; }
      }
    }
  }
  // degenerate triangles inherit a neighbour region (by edge, else by shared vertex)
  const vReg = new Int32Array(mc).fill(-1);
  for (let t = 0; t < nt; t++) if (triRegion[t] >= 0) for (let k = 0; k < 3; k++) if (vReg[tris[t * 3 + k]] < 0) vReg[tris[t * 3 + k]] = triRegion[t];
  for (let t = 0; t < nt; t++) {
    if (triRegion[t] >= 0) continue;
    for (let e = 0; e < 3; e++) { const w = nb[t * 3 + e]; if (w >= 0 && triRegion[w] >= 0) { triRegion[t] = triRegion[w]; break; } }
    if (triRegion[t] < 0) for (let k = 0; k < 3; k++) if (vReg[tris[t * 3 + k]] >= 0) { triRegion[t] = vReg[tris[t * 3 + k]]; break; }
    if (triRegion[t] < 0) triRegion[t] = R++;
  }

  // CSR region → triangles
  const regionStart = new Int32Array(R + 1);
  for (let t = 0; t < nt; t++) regionStart[triRegion[t] + 1]++;
  for (let r = 0; r < R; r++) regionStart[r + 1] += regionStart[r];
  const fillPtr = regionStart.slice(0, R);
  const regionTris = new Int32Array(nt);
  for (let t = 0; t < nt; t++) regionTris[fillPtr[triRegion[t]]++] = t;

  // ---------- 5. feature segments ----------
  const cosTan = Math.cos(THREE.MathUtils.degToRad(4));
  const segV = [], segRA = [], segRB = [], segTan = [];
  let openEdges = 0;
  const silh = nt <= 600000 ? [] : null;
  const vnAt = (t, mergedId) => {
    // original vertex normal of triangle t at merged vertex id
    for (let k = 0; k < 3; k++) {
      if (tris[t * 3 + k] === mergedId) {
        const o = idx ? idx.getX(t * 3 + k) : t * 3 + k;
        return [nrmAttr.getX(o), nrmAttr.getY(o), nrmAttr.getZ(o)];
      }
    }
    return null;
  };
  for (let t = 0; t < nt; t++) {
    if (collapsed(t)) continue;
    for (let e = 0; e < 3; e++) {
      const a = tris[t * 3 + e], b = tris[t * 3 + ((e + 1) % 3)];
      if (a === b) continue;
      const w = nb[t * 3 + e];
      if (w < 0) {
        segV.push(a, b); segRA.push(triRegion[t]); segRB.push(-1); segTan.push(0);
        openEdges++;
      } else if (w > t) {
        if (triRegion[w] !== triRegion[t]) {
          let tan = 0;
          if (brepFaces && nrmAttr) {
            const n1 = vnAt(t, a), n2 = vnAt(w, a), n3 = vnAt(t, b), n4 = vnAt(w, b);
            if (n1 && n2 && n3 && n4) {
              const d1 = n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2];
              const d2 = n3[0] * n4[0] + n3[1] * n4[1] + n3[2] * n4[2];
              if (d1 > cosTan && d2 > cosTan) tan = 1;
            }
          } else if (!brepFaces) {
            // mesh: a smooth crease between two recovered faces is a tangent edge (e.g. plane ↔ fillet)
            if (triN[t * 3] * triN[w * 3] + triN[t * 3 + 1] * triN[w * 3 + 1] + triN[t * 3 + 2] * triN[w * 3 + 2] >= cosT) tan = 1;
          }
          segV.push(a, b); segRA.push(triRegion[t]); segRB.push(triRegion[w]); segTan.push(tan);
        } else if (silh && triA[t] > 0 && triA[w] > 0) {
          silh.push(t, w, a, b);
        }
      }
    }
  }
  const ns = segRA.length;
  const segs = Uint32Array.from(segV);
  const segRegA = Int32Array.from(segRA), segRegB = Int32Array.from(segRB);
  const segTangent = Uint8Array.from(segTan);

  // ---------- 6. chains ----------
  const groups = new Map();
  for (let s = 0; s < ns; s++) {
    const ra = segRegA[s], rb = segRegB[s];
    const lo = Math.min(ra, rb), hi = Math.max(ra, rb);
    const key = (hi + 1) * (R + 2) + (lo + 1);
    let g = groups.get(key);
    if (!g) { g = []; groups.set(key, g); }
    g.push(s);
  }
  const chains = [];
  const segChain = new Int32Array(ns).fill(-1);
  for (const g of groups.values()) {
    const vmap = new Map();
    for (const s of g) {
      for (const v of [segs[s * 2], segs[s * 2 + 1]]) {
        let l = vmap.get(v);
        if (!l) { l = []; vmap.set(v, l); }
        l.push(s);
      }
    }
    const used = new Set();
    const walk = (startV) => {
      const verts = [startV], segList = [];
      let cur = startV;
      for (;;) {
        const l = vmap.get(cur);
        let nextS = -1;
        for (const s of l) if (!used.has(s)) { nextS = s; break; }
        if (nextS < 0) break;
        used.add(nextS);
        segList.push(nextS);
        const o = segs[nextS * 2] === cur ? segs[nextS * 2 + 1] : segs[nextS * 2];
        verts.push(o);
        cur = o;
        if ((vmap.get(cur) || []).length !== 2) break;
      }
      return { verts, segList };
    };
    const pushChain = (res) => {
      if (!res.segList.length) return;
      let closed = false;
      if (res.verts.length > 2 && res.verts[0] === res.verts[res.verts.length - 1]) { closed = true; res.verts.pop(); }
      const id = chains.length;
      let tanAll = 1;
      for (const s of res.segList) { segChain[s] = id; if (!segTangent[s]) tanAll = 0; }
      const s0 = res.segList[0];
      chains.push({ id, verts: res.verts, segs: res.segList, closed, ra: segRegA[s0], rb: segRegB[s0], tangent: !!tanAll, info: null });
    };
    for (const [v, l] of vmap) if (l.length !== 2) while (l.some((s) => !used.has(s))) pushChain(walk(v));
    for (const s of g) if (!used.has(s)) pushChain(walk(segs[s * 2]));
  }

  // corner vertices = chain endpoints
  const corner = new Set();
  for (const c of chains) if (!c.closed) { corner.add(c.verts[0]); corner.add(c.verts[c.verts.length - 1]); }
  const cornerVerts = Uint32Array.from(corner);

  // display buffers
  let nSharp = 0, nTan = 0;
  for (let s = 0; s < ns; s++) (segTangent[s] ? nTan++ : nSharp++);
  const sharpPos = new Float32Array(nSharp * 6), tanPos = new Float32Array(nTan * 6);
  let iS = 0, iT = 0;
  for (let s = 0; s < ns; s++) {
    const a = segs[s * 2] * 3, b = segs[s * 2 + 1] * 3;
    const arr = segTangent[s] ? tanPos : sharpPos;
    const o = segTangent[s] ? (iT++) * 6 : (iS++) * 6;
    arr[o] = vPos[a]; arr[o + 1] = vPos[a + 1]; arr[o + 2] = vPos[a + 2];
    arr[o + 3] = vPos[b]; arr[o + 4] = vPos[b + 1]; arr[o + 5] = vPos[b + 2];
  }

  return new Topology({
    diag, vPos, vCount: mc, tris, triN, triA, nb, triRegion, R, regionStart, regionTris,
    segs, segRegA, segRegB, segTangent, segChain, chains, cornerVerts,
    sharpPos, tanPos, openEdges, silh: silh ? Int32Array.from(silh) : null, brep: !!(brepFaces && brepFaces.length),
  });
}

export class Topology {
  constructor(o) {
    Object.assign(this, o);
    this.regionInfo = new Map();
    this.regionChains = null;
  }

  v(i, out = new THREE.Vector3()) { return out.set(this.vPos[i * 3], this.vPos[i * 3 + 1], this.vPos[i * 3 + 2]); }

  regionOf(tri) { return this.triRegion[tri]; }

  /** triangles of a region */
  trisOf(r) { return this.regionTris.subarray(this.regionStart[r], this.regionStart[r + 1]); }

  /** Float32Array of the region's triangle positions (for highlight). */
  regionPositions(r) {
    const tl = this.trisOf(r);
    const out = new Float32Array(tl.length * 9);
    for (let i = 0; i < tl.length; i++) {
      const t = tl[i];
      for (let k = 0; k < 3; k++) {
        const v = this.tris[t * 3 + k] * 3;
        out[i * 9 + k * 3] = this.vPos[v]; out[i * 9 + k * 3 + 1] = this.vPos[v + 1]; out[i * 9 + k * 3 + 2] = this.vPos[v + 2];
      }
    }
    return out;
  }

  chainPoints(c) { return this.chains[c].verts.map((v) => this.v(v)); }

  chainsOfRegion(r) {
    if (!this.regionChains) {
      this.regionChains = new Map();
      for (const c of this.chains) {
        for (const reg of [c.ra, c.rb]) {
          if (reg < 0) continue;
          let l = this.regionChains.get(reg);
          if (!l) { l = []; this.regionChains.set(reg, l); }
          l.push(c.id);
        }
      }
    }
    return this.regionChains.get(r) || [];
  }

  /** Classify an edge chain. */
  chainInfo(ci) {
    const c = this.chains[ci];
    if (c.info) return c.info;
    const pts = this.chainPoints(ci);
    let length = 0;
    for (let i = 1; i < pts.length; i++) length += pts[i].distanceTo(pts[i - 1]);
    if (c.closed && pts.length > 1) length += pts[0].distanceTo(pts[pts.length - 1]);
    const info = { kind: 'curve', length, pts, closed: c.closed };
    const tol = Math.max(this.diag * 1e-5, length * 1e-4);
    if (!c.closed) {
      const p0 = pts[0], p1 = pts[pts.length - 1];
      const dir = new THREE.Vector3().subVectors(p1, p0);
      const L = dir.length();
      if (L > 0) {
        dir.multiplyScalar(1 / L);
        let maxDev = 0;
        for (const p of pts) {
          const d = new THREE.Vector3().subVectors(p, p0);
          maxDev = Math.max(maxDev, d.sub(dir.clone().multiplyScalar(d.dot(dir))).length());
        }
        if (maxDev <= tol) {
          Object.assign(info, { kind: 'line', p0: p0.clone(), p1: p1.clone(), dir, length: L });
          c.info = info;
          return info;
        }
      }
    }
    if (pts.length >= (c.closed ? 3 : 4)) {
      const fit = fitCircle3D(pts);
      if (fit && fit.radius > 0 && fit.maxErr <= Math.max(fit.radius * 0.01, tol) && fit.planeDev <= Math.max(fit.radius * 0.01, tol)) {
        info.center = fit.center; info.radius = fit.radius; info.normal = fit.normal;
        if (c.closed) info.kind = 'circle';
        else {
          info.kind = 'arc';
          let sweep = 0;
          for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1].clone().sub(fit.center), b = pts[i].clone().sub(fit.center);
            sweep += a.angleTo(b);
          }
          info.sweep = THREE.MathUtils.radToDeg(sweep);
          info.chord = pts[0].distanceTo(pts[pts.length - 1]);
          info.p0 = pts[0].clone(); info.p1 = pts[pts.length - 1].clone();
        }
      }
    }
    c.info = info;
    return info;
  }

  /** Classify a face region. */
  faceInfo(r) {
    if (this.regionInfo.has(r)) return this.regionInfo.get(r);
    const tl = this.trisOf(r);
    let area = 0;
    const centroid = new THREE.Vector3(), nAvg = new THREE.Vector3();
    let mxx = 0, mxy = 0, mxz = 0, myy = 0, myz = 0, mzz = 0;
    const vset = new Set();
    for (const t of tl) {
      const a = this.triA[t];
      area += a;
      const nx = this.triN[t * 3], ny = this.triN[t * 3 + 1], nz = this.triN[t * 3 + 2];
      nAvg.x += nx * a; nAvg.y += ny * a; nAvg.z += nz * a;
      mxx += a * nx * nx; mxy += a * nx * ny; mxz += a * nx * nz; myy += a * ny * ny; myz += a * ny * nz; mzz += a * nz * nz;
      let cx = 0, cy = 0, cz = 0;
      for (let k = 0; k < 3; k++) {
        const v = this.tris[t * 3 + k];
        vset.add(v);
        cx += this.vPos[v * 3]; cy += this.vPos[v * 3 + 1]; cz += this.vPos[v * 3 + 2];
      }
      centroid.x += cx / 3 * a; centroid.y += cy / 3 * a; centroid.z += cz / 3 * a;
    }
    if (area > 0) centroid.multiplyScalar(1 / area);
    const info = { kind: 'curved', area, centroid, tris: tl.length };
    const nLen = nAvg.length();
    // planar?
    if (nLen > 0) {
      const n = nAvg.clone().multiplyScalar(1 / nLen);
      const cosP = Math.cos(THREE.MathUtils.degToRad(0.6));
      let planar = true;
      for (const t of tl) {
        if (this.triA[t] <= 0) continue;
        const d = this.triN[t * 3] * n.x + this.triN[t * 3 + 1] * n.y + this.triN[t * 3 + 2] * n.z;
        if (d < cosP) { planar = false; break; }
      }
      if (planar) {
        Object.assign(info, { kind: 'plane', normal: n, point: centroid.clone() });
      }
    }
    // gather points (subsampled) for fitting
    const verts = Array.from(vset);
    const step = Math.max(1, Math.floor(verts.length / 3000));
    const pts = [];
    for (let i = 0; i < verts.length; i += step) pts.push(this.v(verts[i]));
    info.points = pts;
    if (info.kind !== 'plane' && pts.length >= 6) {
      const e = eigenSym3([mxx, mxy, mxz, myy, myz, mzz]);
      const tr = e[0].value + e[1].value + e[2].value;
      const axis = e[0].vector;
      if (tr > 0 && e[0].value / tr < 0.004 && e[1].value / tr > 0.02) {
        // normals ⟂ axis → candidate cylinder (or cone with tiny half angle)
        const { u, v } = basisFromNormal(axis);
        const p2 = pts.map((p) => [p.dot(u), p.dot(v)]);
        const fit = fit2(p2);
        if (fit && fit.r > 0 && fit.maxErr / fit.r < 0.012) {
          let amin = Infinity, amax = -Infinity;
          for (const p of pts) { const s = p.dot(axis); amin = Math.min(amin, s); amax = Math.max(amax, s); }
          const center = u.clone().multiplyScalar(fit.cx).add(v.clone().multiplyScalar(fit.cy)).addScaledVector(axis, (amin + amax) / 2);
          Object.assign(info, { kind: 'cylinder', axis: axis.clone(), center, radius: fit.r, height: amax - amin });
        }
      }
      if (info.kind === 'curved') {
        const sf = fitSphere(pts);
        if (sf && sf.radius > 0 && sf.maxErr / sf.radius < 0.01 && sf.radius < this.diag * 10) {
          // a narrow torus band (fillet) also fits a sphere by position; on a true sphere every
          // facet normal points along the radius, so check that too (≤ 10°, coarse tessellation allowed)
          const cosS = Math.cos(THREE.MathUtils.degToRad(10));
          let ok = true;
          for (const t of tl) {
            if (this.triA[t] <= 0) continue;
            let gx = 0, gy = 0, gz = 0;
            for (let k = 0; k < 3; k++) { const vi = this.tris[t * 3 + k] * 3; gx += this.vPos[vi]; gy += this.vPos[vi + 1]; gz += this.vPos[vi + 2]; }
            gx = gx / 3 - sf.center.x; gy = gy / 3 - sf.center.y; gz = gz / 3 - sf.center.z;
            const gl = Math.hypot(gx, gy, gz) || 1;
            const d = Math.abs(this.triN[t * 3] * gx + this.triN[t * 3 + 1] * gy + this.triN[t * 3 + 2] * gz) / gl;
            if (d < cosS) { ok = false; break; }
          }
          if (ok) Object.assign(info, { kind: 'sphere', center: sf.center, radius: sf.radius });
        }
      }
    }
    // perimeter
    let perim = 0;
    for (const ci of this.chainsOfRegion(r)) perim += this.chainInfo(ci).length;
    info.perimeter = perim;
    this.regionInfo.set(r, info);
    return info;
  }
}

function fit2(p2) {
  // local import-free circle fit (same as geom.fitCircle2D)
  const n = p2.length;
  let mx = 0, my = 0;
  for (const [x, y] of p2) { mx += x; my += y; }
  mx /= n; my /= n;
  let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of p2) {
    const u = x - mx, v = y - my;
    suu += u * u; suv += u * v; svv += v * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-20) return null;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det, vc = (suu * b2 - suv * b1) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  const cx = uc + mx, cy = vc + my;
  let maxErr = 0;
  for (const [x, y] of p2) maxErr = Math.max(maxErr, Math.abs(Math.hypot(x - cx, y - cy) - r));
  return { cx, cy, r, maxErr };
}

/** Signed volume, area and centroid of a triangle mesh (geometry in local coords, matrix applied). */
export function massProps(geometry, matrix) {
  const pos = geometry.attributes.position, idx = geometry.index;
  const nt = idx ? idx.count / 3 : pos.count / 3;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  let vol = 0, area = 0, cx = 0, cy = 0, cz = 0;
  const cr = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  for (let t = 0; t < nt; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3, i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1, i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
    if (matrix) { a.applyMatrix4(matrix); b.applyMatrix4(matrix); c.applyMatrix4(matrix); }
    const v = a.dot(cr.crossVectors(b, c)) / 6;
    vol += v;
    cx += v * (a.x + b.x + c.x) / 4; cy += v * (a.y + b.y + c.y) / 4; cz += v * (a.z + b.z + c.z) / 4;
    area += cr.crossVectors(e1.subVectors(b, a), e2.subVectors(c, a)).length() / 2;
  }
  const com = Math.abs(vol) > 0 ? new THREE.Vector3(cx / vol, cy / vol, cz / vol) : null;
  return { volume: vol, area, com, triangles: nt };
}
