// Settings (localStorage) and recent files (IndexedDB). Every access is guarded: private mode,
// blocked storage or quota errors must never break the viewer.
const KEY = '3dviewer.settings.v1';

export const DEFAULTS = {
  lang: null,
  units: 'mm',
  decimals: 2,
  meshUnit: 'mm',
  upAxis: 'y',
  navigation: 'free',
  quality: 'normal',
  display: 'shadedEdges',
  perspective: true,
  tangentEdges: true,
  silhouettes: true,
  background: 'gradient',
  showXYZ: false,
  sectionCap: true,
  sectionHatch: true,
  sectionShowPlane: false,
  material: 'steel',
  density: 7.85,
};

export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    return { ...DEFAULTS, ...s };
  } catch (e) {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------- recent files
const DB = '3dviewer', STORE = 'recent', MAX_ITEMS = 8, MAX_BYTES = 60 * 1024 * 1024;

function openDB() {
  return new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open(DB, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const st = t.objectStore(STORE);
    const out = fn(st);
    t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export async function listRecent() {
  try {
    const db = await openDB();
    const items = await tx(db, 'readonly', (st) => st.getAll());
    return (items || []).sort((a, b) => b.date - a.date).map(({ id, name, size, date }) => ({ id, name, size, date }));
  } catch (e) {
    return [];
  }
}

export async function addRecent(files) {
  try {
    const list = Array.from(files);
    const size = list.reduce((s, f) => s + (f.size || 0), 0);
    if (!size || size > MAX_BYTES) return;
    const name = list.map((f) => f.name).sort((a, b) => (/\.mtl$/i.test(a) ? 1 : 0) - (/\.mtl$/i.test(b) ? 1 : 0))[0];
    const blobs = await Promise.all(list.map(async (f) => ({ name: f.name, type: f.type || '', data: f instanceof Blob ? f : new Blob([await f.arrayBuffer()]) })));
    const db = await openDB();
    const all = await tx(db, 'readonly', (st) => st.getAll());
    const dup = (all || []).filter((r) => r.name === name && r.size === size);
    await tx(db, 'readwrite', (st) => {
      dup.forEach((d) => st.delete(d.id));
      st.put({ id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), name, size, date: Date.now(), files: blobs });
    });
    const rest = (all || []).filter((r) => !dup.includes(r)).sort((a, b) => b.date - a.date);
    if (rest.length >= MAX_ITEMS) await tx(db, 'readwrite', (st) => rest.slice(MAX_ITEMS - 1).forEach((r) => st.delete(r.id)));
  } catch (e) { /* storage unavailable */ }
}

export async function getRecentFiles(id) {
  const db = await openDB();
  const rec = await tx(db, 'readonly', (st) => st.get(id));
  if (!rec) return null;
  return rec.files.map((f) => new File([f.data], f.name, { type: f.type }));
}

export async function removeRecent(id) {
  try {
    const db = await openDB();
    await tx(db, 'readwrite', (st) => st.delete(id));
  } catch (e) { /* ignore */ }
}
