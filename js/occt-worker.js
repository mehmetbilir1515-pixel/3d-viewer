// Web Worker: imports STEP / IGES / BREP files with OpenCascade (occt-import-js, WebAssembly).
// Runs off the main thread so the UI stays responsive on phones.
const OCCT_BASE = 'https://cdn.jsdelivr.net/npm/occt-import-js@0.0.23/dist/';
let occtPromise = null;

function getOcct() {
  if (!occtPromise) {
    importScripts(OCCT_BASE + 'occt-import-js.js');
    // eslint-disable-next-line no-undef
    occtPromise = occtimportjs({ locateFile: (p) => OCCT_BASE + p });
  }
  return occtPromise;
}

self.onmessage = async (e) => {
  const { id, format, buffer, params } = e.data;
  try {
    self.postMessage({ id, status: 'kernel' });
    let occt;
    try { occt = await getOcct(); } catch (err) { occtPromise = null; throw new Error('KERNEL:' + (err && err.message || err)); }
    self.postMessage({ id, status: 'tessellate' });
    const data = new Uint8Array(buffer);
    let result;
    if (format === 'iges') result = occt.ReadIgesFile(data, params);
    else if (format === 'brep') result = occt.ReadBrepFile(data, params);
    else result = occt.ReadStepFile(data, params);
    if (!result || !result.success) throw new Error('OpenCascade could not read the file');
    const transfer = [];
    const meshes = result.meshes.map((m) => {
      const position = new Float32Array(m.attributes.position.array);
      const normal = m.attributes.normal ? new Float32Array(m.attributes.normal.array) : null;
      const index = new Uint32Array(m.index.array);
      transfer.push(position.buffer, index.buffer);
      if (normal) transfer.push(normal.buffer);
      return {
        name: m.name || '',
        color: m.color || null,
        brep_faces: (m.brep_faces || []).map((f) => ({ first: f.first, last: f.last, color: f.color || null })),
        position, normal, index,
      };
    });
    self.postMessage({ id, ok: true, root: result.root, meshes }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
