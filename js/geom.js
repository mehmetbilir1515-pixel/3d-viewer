// Small geometry toolkit: eigen decomposition, circle/plane/sphere fitting, closest points.
import * as THREE from 'three';

const V = () => new THREE.Vector3();

/** Jacobi eigen decomposition of a symmetric 3x3 matrix given as [a00,a01,a02,a11,a12,a22]. */
export function eigenSym3(s) {
  const a = [[s[0], s[1], s[2]], [s[1], s[3], s[4]], [s[2], s[4], s[5]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 32; sweep++) {
    const off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
    if (off < 1e-14) break;
    for (let p = 0; p < 2; p++) {
      for (let q = p + 1; q < 3; q++) {
        if (Math.abs(a[p][q]) < 1e-18) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), sn = t * c;
        for (let k = 0; k < 3; k++) {
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - sn * akq;
          a[k][q] = sn * akp + c * akq;
        }
        for (let k = 0; k < 3; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - sn * aqk;
          a[q][k] = sn * apk + c * aqk;
        }
        for (let k = 0; k < 3; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - sn * vkq;
          v[k][q] = sn * vkp + c * vkq;
        }
      }
    }
  }
  const res = [0, 1, 2].map((i) => ({ value: a[i][i], vector: new THREE.Vector3(v[0][i], v[1][i], v[2][i]).normalize() }));
  res.sort((x, y) => x.value - y.value);
  return res; // ascending
}

/** Orthonormal basis (u, v) perpendicular to n. */
export function basisFromNormal(n) {
  const u = Math.abs(n.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  u.sub(n.clone().multiplyScalar(u.dot(n))).normalize();
  const v = new THREE.Vector3().crossVectors(n, u).normalize();
  return { u, v };
}

/** Least-squares plane through points (Vector3[]). */
export function fitPlane(pts) {
  const c = V();
  for (const p of pts) c.add(p);
  c.multiplyScalar(1 / pts.length);
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (const p of pts) {
    const x = p.x - c.x, y = p.y - c.y, z = p.z - c.z;
    xx += x * x; xy += x * y; xz += x * z; yy += y * y; yz += y * z; zz += z * z;
  }
  const e = eigenSym3([xx, xy, xz, yy, yz, zz]);
  const normal = e[0].vector;
  let maxDev = 0;
  for (const p of pts) maxDev = Math.max(maxDev, Math.abs(normal.dot(V().subVectors(p, c))));
  return { point: c, normal, maxDev, spread: Math.sqrt(e[2].value / pts.length) };
}

/** Algebraic (Kåsa) circle fit in 2D. pts: [[x,y],...] */
export function fitCircle2D(pts) {
  const n = pts.length;
  if (n < 3) return null;
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += y; }
  mx /= n; my /= n;
  let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of pts) {
    const u = x - mx, v = y - my;
    suu += u * u; suv += u * v; svv += v * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-20) return null;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det;
  const vc = (suu * b2 - suv * b1) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  const cx = uc + mx, cy = vc + my;
  let maxErr = 0;
  for (const [x, y] of pts) maxErr = Math.max(maxErr, Math.abs(Math.hypot(x - cx, y - cy) - r));
  return { cx, cy, r, maxErr };
}

/** Fit a circle to 3D points lying (nearly) in a plane. */
export function fitCircle3D(pts, normalHint) {
  if (pts.length < 3) return null;
  const pl = fitPlane(pts);
  let n = pl.normal;
  if (normalHint && n.dot(normalHint) < 0) n = n.clone().negate();
  const { u, v } = basisFromNormal(n);
  const p2 = pts.map((p) => { const d = V().subVectors(p, pl.point); return [d.dot(u), d.dot(v)]; });
  const c = fitCircle2D(p2);
  if (!c) return null;
  const center = pl.point.clone().addScaledVector(u, c.cx).addScaledVector(v, c.cy);
  return { center, radius: c.r, normal: n, maxErr: c.maxErr, planeDev: pl.maxDev };
}

/** Least squares sphere fit. */
export function fitSphere(pts) {
  // Solve for (a,b,c,d): x²+y²+z² = 2ax + 2by + 2cz + d
  const n = pts.length;
  if (n < 4) return null;
  const c0 = V();
  for (const p of pts) c0.add(p);
  c0.multiplyScalar(1 / n);
  const A = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  const B = [0, 0, 0, 0];
  for (const p of pts) {
    const x = p.x - c0.x, y = p.y - c0.y, z = p.z - c0.z;
    const row = [2 * x, 2 * y, 2 * z, 1];
    const rhs = x * x + y * y + z * z;
    for (let i = 0; i < 4; i++) {
      B[i] += row[i] * rhs;
      for (let j = 0; j < 4; j++) A[i][j] += row[i] * row[j];
    }
  }
  const sol = solveLinear(A, B);
  if (!sol) return null;
  const center = new THREE.Vector3(sol[0], sol[1], sol[2]);
  const r = Math.sqrt(sol[3] + center.lengthSq());
  center.add(c0);
  let maxErr = 0;
  for (const p of pts) maxErr = Math.max(maxErr, Math.abs(p.distanceTo(center) - r));
  return { center, radius: r, maxErr };
}

export function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** Closest point on segment ab to point p. */
export function closestOnSegment(p, a, b, out = V()) {
  const ab = V().subVectors(b, a);
  const l2 = ab.lengthSq();
  let t = l2 > 0 ? V().subVectors(p, a).dot(ab) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return out.copy(a).addScaledVector(ab, t);
}

/** Closest points between segments p1-q1 and p2-q2. Returns {a, b, dist}. */
export function closestSegSeg(p1, q1, p2, q2) {
  const d1 = V().subVectors(q1, p1), d2 = V().subVectors(q2, p2), r = V().subVectors(p1, p2);
  const a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r);
  let s, t;
  const EPS = 1e-12;
  if (a <= EPS && e <= EPS) { s = t = 0; }
  else if (a <= EPS) { s = 0; t = Math.max(0, Math.min(1, f / e)); }
  else {
    const c = d1.dot(r);
    if (e <= EPS) { t = 0; s = Math.max(0, Math.min(1, -c / a)); }
    else {
      const b = d1.dot(d2), denom = a * e - b * b;
      s = denom !== 0 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.max(0, Math.min(1, -c / a)); }
      else if (t > 1) { t = 1; s = Math.max(0, Math.min(1, (b - c) / a)); }
    }
  }
  const pa = p1.clone().addScaledVector(d1, s), pb = p2.clone().addScaledVector(d2, t);
  return { a: pa, b: pb, dist: pa.distanceTo(pb) };
}

/** Closest points between two infinite lines (point+dir). Returns null if parallel. */
export function closestLineLine(p1, d1, p2, d2) {
  const r = V().subVectors(p1, p2);
  const a = d1.dot(d1), b = d1.dot(d2), c = d1.dot(r), e = d2.dot(d2), f = d2.dot(r);
  const den = a * e - b * b;
  if (Math.abs(den) < 1e-12) return null;
  const s = (b * f - c * e) / den, t = (a * f - b * c) / den;
  const pa = p1.clone().addScaledVector(d1, s), pb = p2.clone().addScaledVector(d2, t);
  return { a: pa, b: pb, dist: pa.distanceTo(pb) };
}

export function pointLineFoot(p, lp, ld) {
  const d = ld.clone().normalize();
  return lp.clone().addScaledVector(d, V().subVectors(p, lp).dot(d));
}

/** Angle in degrees between two directions, in [0, 180]. */
export function angleDeg(a, b) {
  const c = a.dot(b) / (a.length() * b.length());
  return THREE.MathUtils.radToDeg(Math.acos(Math.max(-1, Math.min(1, c))));
}

/** Brute-force-ish minimum distance between two point sets (subsampled). */
export function minDistSets(A, B, maxN = 1500) {
  const sa = subsample(A, maxN), sb = subsample(B, maxN);
  let best = Infinity, ba = null, bb = null;
  for (const p of sa) for (const q of sb) {
    const d = p.distanceToSquared(q);
    if (d < best) { best = d; ba = p; bb = q; }
  }
  return { a: ba, b: bb, dist: Math.sqrt(best) };
}

export function subsample(arr, maxN) {
  if (arr.length <= maxN) return arr;
  const step = arr.length / maxN, out = [];
  for (let i = 0; i < maxN; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}
