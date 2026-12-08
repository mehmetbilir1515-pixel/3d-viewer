// 3D Viewer — application shell: UI wiring, sheets, settings, file handling.
import * as THREE from 'three';
import { t, setLang, detectLang, onLangChange, fmtNum, fmtInt, parseNum, getLang } from './i18n.js';
import { Viewer } from './viewer.js';
import { SectionTool } from './section.js';
import { MeasureTool } from './measure.js';
import { ViewCube } from './viewcube.js';
import { loadFiles, fetchAsFile } from './loaders.js';
import { sampleModel } from './sample.js';
import { massProps } from './topology.js';
import * as store from './storage.js';

const APP_VERSION = '1.1.0'; // keep equal to VERSION in sw.js; desktop/build.ps1 stamps it into the .exe files
// claude.ai artifact frames block fetches to other hosts, so the STEP kernel (wasm on jsDelivr) can't load there
const SANDBOXED = /\.claudeusercontent\.com$/.test(location.hostname);
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const app = $('#app');

const S = store.loadSettings();
setLang(S.lang || detectLang());
S.lang = getLang();

const UNIT = { mm: 1, cm: 10, m: 1000, in: 25.4 };
const MATERIALS = [
  ['steel', 7.85], ['stainless', 7.93], ['aluminium', 2.7], ['brass', 8.5], ['copper', 8.96], ['titanium', 4.43],
  ['castiron', 7.2], ['pla', 1.24], ['abs', 1.04], ['nylon', 1.14], ['wood', 0.75], ['custom', null],
];

// ---------------------------------------------------------------- formatting
const toDisp = (v) => (v * viewer.unitScale) / UNIT[S.units];
const fmt = {
  len: (v) => `${fmtNum(toDisp(v), S.decimals)} ${S.units}`,
  num: (v) => fmtNum(toDisp(v), S.decimals),
  area: (v) => `${fmtNum((v * viewer.unitScale * viewer.unitScale) / (UNIT[S.units] * UNIT[S.units]), S.decimals)} ${S.units}²`,
  vol: (v) => `${fmtNum((v * Math.pow(viewer.unitScale, 3)) / Math.pow(UNIT[S.units], 3), S.decimals)} ${S.units}³`,
  angle: (deg) => `${fmtNum(deg, Math.max(1, Math.min(S.decimals, 3)))}°`,
  pt: (p) => `${fmtNum(toDisp(p.x), S.decimals)}; ${fmtNum(toDisp(p.y), S.decimals)}; ${fmtNum(toDisp(p.z), S.decimals)}`,
};

// ---------------------------------------------------------------- core objects
const viewport = $('#viewport');
const viewer = new Viewer(viewport, { t });
const section = new SectionTool(viewer);
const measure = new MeasureTool(viewer, { labelsEl: $('#labels'), t, fmt });
const cube = new ViewCube($('#viewcube'), viewer, t);
viewer.controls.mode = S.navigation;
viewer.setUpAxis(S.upAxis);
viewer.displayMode = S.display;
viewer.opts.tangentEdges = S.tangentEdges;
viewer.opts.silhouettes = S.silhouettes;
viewer.setPerspective(S.perspective);
section.cap = S.sectionCap; section.hatch = S.sectionHatch; section.showPlane = S.sectionShowPlane;
measure.showXYZ = S.showXYZ;
let lastFiles = null, lastModelInfo = null;
let currentSheet = null;
let pickMode = null; // 'normalTo' | 'sectionFace'
let selectedPart = null, lastPick = null;

// ---------------------------------------------------------------- toast / loading
let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.hidden = false;
  el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 4200 : 2200);
}
function showLoading(key, indeterminate = true) {
  $('#loading').hidden = false;
  $('#loadingText').textContent = t(key);
  $('.progress').classList.toggle('indeterminate', indeterminate);
}
function hideLoading() { $('#loading').hidden = true; }

// ---------------------------------------------------------------- settings binding
function isDarkBg() {
  return S.background === 'dark' || (S.background === 'gradient' && matchMedia('(prefers-color-scheme: dark)').matches);
}
function syncControls() {
  $$('[data-setting]').forEach((el) => {
    const k = el.dataset.setting;
    if (el.classList.contains('seg')) {
      $$('button', el).forEach((b) => { b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(b.dataset.value === String(S[k]))); });
    } else if (el.type === 'checkbox') el.checked = !!S[k];
  });
  $('#decimalsVal').textContent = S.decimals;
  viewport.dataset.bg = S.background;
}
function applySetting(k) {
  const v = S[k];
  switch (k) {
    case 'lang': setLang(v); break;
    case 'units': case 'decimals': refreshNumbers(); break;
    case 'meshUnit': viewer.unitScale = viewer.unitKind === 'mesh' ? UNIT[v] : 1; refreshNumbers(); break;
    case 'upAxis': viewer.setUpAxis(v); updateAxisLabels(); refreshProps(); break;
    case 'navigation': viewer.controls.mode = v; break;
    case 'quality': if (lastFiles && /\.(step|stp|iges|igs|brep|brp)$/i.test(lastFiles[0]?.name || '')) openFiles(lastFiles, { fromRecent: true }); break;
    case 'display': viewer.setDisplay(v); section._syncVisibility(); break;
    case 'perspective': case 'tangentEdges': case 'silhouettes': viewer.setOption(k, v); break;
    case 'background': viewport.dataset.bg = v; viewer.opts.darkBg = isDarkBg(); viewer.applyDisplay(); measure.refresh(); break;
    case 'showXYZ': measure.setShowXYZ(v); break;
    case 'sectionCap': section.setOption('cap', v); break;
    case 'sectionHatch': section.setOption('hatch', v); break;
    case 'sectionShowPlane': section.setOption('showPlane', v); break;
  }
  store.saveSettings(S);
  syncControls();
}
function setSetting(k, v) { S[k] = v; applySetting(k); }

document.addEventListener('click', (e) => {
  const b = e.target.closest('.seg[data-setting] button');
  if (!b) return;
  const k = b.closest('.seg').dataset.setting;
  let v = b.dataset.value;
  setSetting(k, v);
});
$$('input.switch[data-setting]').forEach((el) => el.addEventListener('change', () => setSetting(el.dataset.setting, el.checked)));
$$('[data-step]').forEach((b) => b.addEventListener('click', () => {
  const [k, d] = b.dataset.step.split(':');
  setSetting(k, Math.max(0, Math.min(5, S[k] + Number(d))));
}));
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { viewer.opts.darkBg = isDarkBg(); viewer.applyDisplay(); });

function refreshNumbers() {
  measure.refresh();
  updateSectionUI();
  refreshProps();
  updateMeta();
}

// ---------------------------------------------------------------- display style tiles
const STYLES = ['shadedEdges', 'shaded', 'hlr', 'hlv', 'wire', 'xray', 'mesh'];
const P = { T0: '16,4', T1: '27,9', T2: '16,14', T3: '5,9', B0: '16,18', B1: '27,23', B2: '16,28', B3: '5,23' };
function pictogram(style) {
  const fills = {
    top: style === 'hlr' || style === 'hlv' ? '#fbf8ef' : '#d9dfdb',
    left: style === 'hlr' || style === 'hlv' ? '#fbf8ef' : '#aab5af',
    right: style === 'hlr' || style === 'hlv' ? '#fbf8ef' : '#7f8d86',
  };
  const op = style === 'xray' ? 0.35 : 1;
  const faces = style === 'wire' ? '' : `
    <polygon points="${P.T0} ${P.T1} ${P.T2} ${P.T3}" fill="${fills.top}" opacity="${op}"/>
    <polygon points="${P.T3} ${P.T2} ${P.B2} ${P.B3}" fill="${fills.left}" opacity="${op}"/>
    <polygon points="${P.T2} ${P.T1} ${P.B1} ${P.B2}" fill="${fills.right}" opacity="${op}"/>`;
  const vis = `M${P.T0}L${P.T1}L${P.T2}L${P.T3}Z M${P.T3}L${P.B3}L${P.B2}L${P.B1}L${P.T1} M${P.T2}L${P.B2}`;
  const hid = `M${P.B0}L${P.B1} M${P.B0}L${P.B3} M${P.B0}L${P.T0}`;
  let lines = '';
  if (['shadedEdges', 'hlr', 'hlv', 'wire', 'xray'].includes(style)) lines += `<path d="${vis}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>`;
  if (style === 'hlv') lines += `<path d="${hid}" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="2 1.6" opacity=".7"/>`;
  if (style === 'wire') lines += `<path d="${hid}" fill="none" stroke="currentColor" stroke-width="1.4"/>`;
  if (style === 'xray') lines += `<path d="${hid}" fill="none" stroke="currentColor" stroke-width="1.1" opacity=".55"/>`;
  if (style === 'mesh') lines += `<path d="M${P.T0}L${P.T2} M${P.T3}L${P.B2} M${P.T2}L${P.B1} ${vis}" fill="none" stroke="currentColor" stroke-width=".9" opacity=".75"/>`;
  return `<svg viewBox="0 0 32 32" aria-hidden="true">${faces}${lines}</svg>`;
}
function buildStyleGrid() {
  const g = $('#styleGrid');
  g.innerHTML = '';
  for (const s of STYLES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'style-tile';
    b.setAttribute('role', 'radio');
    b.dataset.style = s;
    b.innerHTML = pictogram(s) + `<span>${t('ds.' + s)}</span>`;
    b.addEventListener('click', () => setSetting('display', s));
    g.appendChild(b);
  }
  syncStyleGrid();
}
function syncStyleGrid() { $$('.style-tile').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.style === S.display))); }
viewer.addEventListener('display', syncStyleGrid);

// ---------------------------------------------------------------- sheets
// keep the model in the part of the screen the open panel leaves free
function updateInsets(opts) {
  if (app.classList.contains('no-model')) return;
  const vp = viewport.getBoundingClientRect();
  const bar = $('#topbar').getBoundingClientRect(), tool = $('#toolbar').getBoundingClientRect();
  // the floating top bar and toolbar always cover a strip of the viewport
  const top = Math.max(0, bar.bottom - vp.top);
  let bottom = Math.max(0, vp.bottom - tool.top), left = 0, right = 0;
  const el = currentSheet && $('#sheet-' + currentSheet);
  if (el && !el.hidden) {
    const r = el.getBoundingClientRect();
    if (r.width > vp.width * 0.8) {
      // bottom sheet (phone, portrait). Compact sheets grow as results appear; reserve their full
      // height up front so the model doesn't jump between the first and second tap.
      let h = r.height;
      if (el.classList.contains('compact') && !el.classList.contains('peek')) h = Math.max(h, parseFloat(getComputedStyle(el).maxHeight) || 0);
      bottom = Math.max(bottom, vp.bottom - (r.bottom - h));
    } else if (r.left + r.width / 2 < vp.left + vp.width / 2) left = r.right - vp.left; // side panel left
    else right = vp.right - r.left; // side panel right (landscape phone)
  }
  viewer.setInsets({ left, right, top, bottom }, opts);
}
window.addEventListener('resize', () => updateInsets());
const sheetRO = new ResizeObserver(() => updateInsets());
$$('.sheet').forEach((s) => s.addEventListener('animationend', updateInsets));

function openSheet(name) {
  if (currentSheet === name) { closeSheet(); return; }
  closeSheet(true);
  const el = $('#sheet-' + name);
  if (!el) return;
  el.hidden = false;
  el.classList.remove('peek');
  currentSheet = name;
  sheetRO.observe(el);
  updateInsets();
  $$('.tool').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.sheet === name)));
  if (name === 'measure') { measure.setActive(true); viewer.controls.longPressEnabled = true; clearPartSelection(); updateMeasureUI(); }
  if (name === 'section') updateSectionUI();
  if (name === 'model') { buildPartList(); if (modelTab === 'props') refreshProps(); }
}
function closeSheet(switching = false) {
  if (!currentSheet) return;
  const el = $('#sheet-' + currentSheet);
  el.hidden = true;
  sheetRO.unobserve(el);
  if (currentSheet === 'measure') {
    measure.setActive(false);
    measure.clear();
    hideLoupe();
  }
  currentSheet = null;
  if (!switching) updateInsets();
  viewer.controls.longPressEnabled = !!pickMode;
  $$('.tool').forEach((b) => b.setAttribute('aria-pressed', 'false'));
}
$$('[data-sheet]').forEach((b) => b.addEventListener('click', () => openSheet(b.dataset.sheet)));
$$('[data-close]').forEach((b) => b.addEventListener('click', () => closeSheet()));

// grabber: drag down to collapse / close, tap to toggle
$$('.sheet').forEach((sheet) => {
  const handles = [$('.grabber', sheet), $('.sheet-head', sheet)];
  let start = null;
  handles.forEach((h) => {
    h.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button, input')) return;
      start = { y: e.clientY, t: performance.now() };
      h.setPointerCapture(e.pointerId);
    });
    h.addEventListener('pointerup', (e) => {
      if (!start) return;
      const dy = e.clientY - start.y;
      if (dy > 50) { if (sheet.classList.contains('peek')) closeSheet(); else sheet.classList.add('peek'); }
      else if (dy < -30) sheet.classList.remove('peek');
      else if (Math.abs(dy) < 6 && performance.now() - start.t < 300 && h.classList.contains('grabber')) sheet.classList.toggle('peek');
      start = null;
    });
    h.addEventListener('pointercancel', () => { start = null; });
  });
});

// ---------------------------------------------------------------- actions
const actions = {
  open: () => $('#fileInput').click(),
  sample: () => showModel(sampleModel(getLang()), null),
  home: () => viewer.setStandardView('home'),
  fit: () => viewer.fit(),
  normalTo: () => enterPickMode('normalTo'),
  rollLeft: () => viewer.roll(90),
  rollRight: () => viewer.roll(-90),
  setHome: () => { viewer.setHome(); toast(t('v.setHome')); },
  measureClear: () => measure.clear(),
  measurePin: () => { if (measure.pin()) toast(t('m.pinned')); },
  measureClearPinned: () => measure.clearPinned(),
  sectionFlip: () => { section.flip = !section.flip; section.update(); },
  sectionView: () => { if (section.normalW) viewer.normalTo(section.normalW.clone()); },
  sectionReset: () => section.reset(),
  showAll: () => viewer.showAll(),
  screenshot: () => screenshot(),
  fullscreen: () => { const d = document.documentElement; (document.fullscreenElement ? document.exitFullscreen() : d.requestFullscreen?.())?.catch?.(() => {}); },
  closeModel: () => closeModel(),
  closeHtml: () => { $('#htmlView').hidden = true; const f = $('#htmlFrame'); if (f.src.startsWith('blob:')) URL.revokeObjectURL(f.src); f.removeAttribute('src'); if (!viewer.parts.length) app.classList.add('no-model'); },
};
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-action]');
  if (!b) return;
  const a = actions[b.dataset.action];
  if (a) a();
});
$$('[data-view]').forEach((b) => b.addEventListener('click', () => viewer.setStandardView(b.dataset.view)));
if (!document.documentElement.requestFullscreen) $$('[data-action="fullscreen"]').forEach((b) => (b.hidden = true));

// ---------------------------------------------------------------- pick modes
function enterPickMode(mode) {
  pickMode = mode;
  viewer.controls.longPressEnabled = true;
  const hb = $('#hintbar');
  hb.textContent = t(mode === 'normalTo' ? 'v.normalHint' : 's.pickHint');
  hb.hidden = false;
}
function exitPickMode() {
  pickMode = null;
  $('#hintbar').hidden = true;
  viewer.controls.longPressEnabled = currentSheet === 'measure';
  viewer.clearHighlight('hover');
}

function faceFromPick(pk) {
  if (!pk || pk.type !== 'face') return null;
  const info = pk.part.topo && pk.region >= 0 ? pk.part.topo.faceInfo(pk.region) : null;
  let nW;
  if (info && info.kind === 'plane') nW = info.normal.clone().transformDirection(pk.part.mesh.matrixWorld);
  else if (!info) nW = pk.normal.clone();
  else return { planar: false };
  const cam = viewer.camera.getWorldPosition(new THREE.Vector3());
  if (nW.dot(cam.clone().sub(pk.point)) < 0) nW.negate();
  return { planar: true, nW, pW: pk.point.clone() };
}

// ---------------------------------------------------------------- gestures
const ctl = viewer.controls;
ctl.addEventListener('tap', (e) => handleTap(e.detail.x, e.detail.y));
ctl.addEventListener('doubletap', () => { if (currentSheet !== 'measure' && !pickMode) viewer.fit(); });
let hoverRaf = 0, hoverXY = null;
ctl.addEventListener('hover', (e) => {
  if (!(currentSheet === 'measure' || pickMode)) return;
  hoverXY = e.detail;
  if (!hoverRaf) hoverRaf = requestAnimationFrame(() => {
    hoverRaf = 0;
    if (!hoverXY) return;
    previewAt(hoverXY.x, hoverXY.y);
  });
});
ctl.addEventListener('hoverend', () => { hoverXY = null; viewer.clearHighlight('hover'); });

function previewAt(x, y) {
  if (currentSheet === 'measure') {
    const pk = viewer.pick(x, y, { snap: 'smart', radius: 14 });
    measure.preview(pk);
    return pk;
  }
  if (pickMode) {
    const pk = viewer.pick(x, y, { snap: 'face' });
    if (pk && pk.type === 'face') viewer.highlight('hover', pk, '#ffe08a'); else viewer.clearHighlight('hover');
    return pk;
  }
  return null;
}

function handleTap(x, y, fromLoupe = false) {
  if (!viewer.parts.length) return;
  if (pickMode) {
    const pk = viewer.pick(x, y, { snap: 'face' });
    const f = faceFromPick(pk);
    if (!f) return;
    if (!f.planar) { toast(t('s.needPlanar')); return; }
    if (pickMode === 'normalTo') viewer.normalTo(f.nW, f.pW);
    else {
      // section normal points to the removed side (outward from the picked face)
      section.setFace(viewer.dirWorldToModel(f.nW), viewer.worldToModel(f.pW));
      if (!section.enabled) setSectionEnabled(true);
      openSheet('section');
    }
    exitPickMode();
    return;
  }
  if (currentSheet === 'measure') {
    const touch = !fromLoupe && matchMedia('(pointer: coarse)').matches;
    const pk = viewer.pick(x, y, { snap: 'smart', radius: touch ? 24 : 14 });
    measure.select(pk);
    return;
  }
  // part selection
  const pk = viewer.pick(x, y, { snap: 'part' });
  if (!pk || !pk.part) { clearPartSelection(); return; }
  lastPick = pk;
  selectPart(pk.part);
}

// long press → loupe (precise picking)
const loupe = $('#loupe');
let loupeAt = null;
ctl.addEventListener('pressstart', (e) => { loupeAt = e.detail; showLoupe(); previewAt(loupeAt.x, loupeAt.y); navigator.vibrate?.(10); });
ctl.addEventListener('pressmove', (e) => { loupeAt = e.detail; previewAt(loupeAt.x, loupeAt.y); viewer.requestRender(); });
ctl.addEventListener('pressend', (e) => { const p = e.detail; hideLoupe(); handleTap(p.x, p.y, true); });
ctl.addEventListener('presscancel', () => { hideLoupe(); viewer.clearHighlight('hover'); });
function showLoupe() {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  loupe.width = loupe.height = Math.round(132 * dpr);
  loupe.hidden = false;
  viewer.requestRender();
}
function hideLoupe() { loupe.hidden = true; loupeAt = null; }
viewer.addEventListener('render', () => {
  if (loupe.hidden || !loupeAt) return;
  const src = viewer.renderer.domElement;
  const r = src.getBoundingClientRect();
  const k = src.width / r.width;
  const zoom = 2.4;
  const sz = loupe.width / zoom;
  const cx = (loupeAt.x - r.left) * k, cy = (loupeAt.y - r.top) * k;
  const g = loupe.getContext('2d');
  const cs = getComputedStyle(viewport);
  g.fillStyle = S.background === 'dark' ? '#121614' : S.background === 'light' ? '#f4f5f3' : (cs.getPropertyValue('--vp-bottom').trim() || '#c3d1c8');
  g.fillRect(0, 0, loupe.width, loupe.height);
  g.drawImage(src, cx - sz / 2, cy - sz / 2, sz, sz, 0, 0, loupe.width, loupe.height);
  const m = loupe.width / 2;
  g.strokeStyle = '#ff3b30'; g.lineWidth = Math.max(1.5, loupe.width / 110);
  g.beginPath(); g.moveTo(m - 14, m); g.lineTo(m - 4, m); g.moveTo(m + 4, m); g.lineTo(m + 14, m);
  g.moveTo(m, m - 14); g.lineTo(m, m - 4); g.moveTo(m, m + 4); g.lineTo(m, m + 14); g.stroke();
  let ly = loupeAt.y - 110;
  if (ly < 80) ly = loupeAt.y + 110;
  loupe.style.left = loupeAt.x + 'px';
  loupe.style.top = ly + 'px';
});

// ---------------------------------------------------------------- part selection
function selectPart(p) {
  selectedPart = p;
  viewer.highlight('part', { type: 'part', part: p }, '#3d9bff');
  $('#selName').textContent = p.name;
  const f = faceFromPick(lastPick);
  const kind = lastPick && lastPick.type === 'face' && p.topo && lastPick.region >= 0 ? t('ent.' + (p.topo.faceInfo(lastPick.region).kind)) : '';
  $('#selSub').textContent = [kind, t('g.tris', { n: fmtInt(p.triCount) })].filter(Boolean).join(' · ');
  $('[data-sel="normal"]').hidden = !(f && f.planar);
  $('#selbar').hidden = false;
  if (currentSheet === 'model') buildPartList();
}
function clearPartSelection() {
  selectedPart = null;
  viewer.clearHighlight('part');
  $('#selbar').hidden = true;
  if (currentSheet === 'model') buildPartList();
}
$$('[data-sel]').forEach((b) => b.addEventListener('click', () => {
  const p = selectedPart;
  if (!p) return;
  switch (b.dataset.sel) {
    case 'hide': viewer.setPartVisible(p, false); clearPartSelection(); break;
    case 'isolate': viewer.isolate(p); break;
    case 'transparent': viewer.setPartTransparent(p, !p.transparent); section._syncVisibility(); break;
    case 'normal': { const f = faceFromPick(lastPick); if (f && f.planar) viewer.normalTo(f.nW, f.pW); break; }
    case 'pivot': if (lastPick) { viewer.setPivot(lastPick.point); toast(t('c.pivotSet')); } break;
    case 'close': clearPartSelection(); break;
  }
}));

// ---------------------------------------------------------------- measure UI
function updateMeasureUI() {
  $$('#measureMode button').forEach((b) => { b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(b.dataset.value === measure.mode)); });
  $('#measureHint').textContent = t('m.hint.' + measure.mode);
  $('#measureHint').hidden = measure.sel.length > 0;
  const chips = $('#measureChips');
  chips.innerHTML = '';
  measure.sel.forEach((e, i) => {
    const c = document.createElement('span');
    c.className = 'chip c' + (i + 1);
    c.innerHTML = `<b>${i + 1}</b><span></span><button type="button" aria-label="${t('m.clear')}"><svg class="ic"><use href="#i-close"/></svg></button>`;
    $('span', c).textContent = t('ent.' + e.kind) + (e.part && viewer.parts.length > 1 ? ' · ' + e.part.name : '');
    $('button', c).addEventListener('click', () => measure.removeAt(i));
    chips.appendChild(c);
  });
  const dl = $('#measureResults');
  dl.innerHTML = '';
  for (const r of measure.rows) {
    if (r.head) { const h = document.createElement('div'); h.className = 'head'; h.textContent = r.head; dl.appendChild(h); continue; }
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = r.label; dd.textContent = r.value;
    if (r.cls) { dt.classList.add(r.cls); dd.classList.add(r.cls); }
    if (r.primary) dd.classList.add('primary');
    dd.title = r.value;
    dd.addEventListener('click', () => copyText(r.value));
    dl.append(dt, dd);
  }
}
measure.addEventListener('change', updateMeasureUI);
$$('#measureMode button').forEach((b) => b.addEventListener('click', () => { measure.setMode(b.dataset.value); updateMeasureUI(); }));
function copyText(s) {
  const clean = s.replace(/^(Ø|R|SØ|SR|∠|dX|dY|dZ)\s*/, '');
  navigator.clipboard?.writeText(clean).then(() => toast(t('m.copied', { v: clean })), () => {});
}

// ---------------------------------------------------------------- section UI
function setSectionEnabled(on) {
  section.setEnabled(on);
  $('#sectionOn').checked = on;
  $('#sectionDot').hidden = !on;
}
$('#sectionOn').addEventListener('change', (e) => {
  if (!viewer.parts.length) { e.target.checked = false; return; }
  setSectionEnabled(e.target.checked);
  updateSectionUI();
});
$$('#sectionPlane button').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.value === 'face') { enterPickMode('sectionFace'); return; }
  section.setKind(b.dataset.value);
  if (!section.enabled) setSectionEnabled(true);
  updateSectionUI();
}));
const secOffset = $('#secOffset'), secNum = $('#secOffsetNum');
function sliderFill(el) { const p = ((el.value - el.min) / (el.max - el.min)) * 100; el.style.setProperty('--p', p + '%'); }
secOffset.addEventListener('input', () => { section.offset = Number(secOffset.value); if (!section.enabled) setSectionEnabled(true); section.update(); });
secNum.addEventListener('change', () => {
  const v = parseNum(secNum.value);
  if (!isFinite(v)) return;
  section.offset = (v * UNIT[S.units]) / viewer.unitScale;
  if (!section.enabled) setSectionEnabled(true);
  section.update();
});
[['#secAngA', 'angA'], ['#secAngB', 'angB']].forEach(([sel, k]) => {
  $(sel).addEventListener('input', (e) => { section[k] = Number(e.target.value); if (!section.enabled) setSectionEnabled(true); section.update(); });
});
section.addEventListener('change', () => { if (currentSheet === 'section') updateSectionUI(); });
function updateAxisLabels() {
  const z = S.upAxis === 'z';
  const map = { front: z ? 'XZ' : 'XY', top: z ? 'XY' : 'XZ', right: 'YZ' };
  $$('small.axis[data-axis]').forEach((s) => { s.textContent = map[s.dataset.axis]; });
}
function updateSectionUI() {
  $$('#sectionPlane button').forEach((b) => { b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(b.dataset.value === section.kind)); });
  $('#sectionOn').checked = section.enabled;
  if (!viewer.parts.length) return;
  const f = section.frame();
  secOffset.min = f.min; secOffset.max = f.max; secOffset.step = (f.max - f.min) / 1000 || 0.001;
  secOffset.value = section.offset;
  sliderFill(secOffset);
  if (document.activeElement !== secNum) secNum.value = fmt.num(section.offset);
  $('#secOffsetUnit').textContent = S.units;
  $('#secAngA').value = section.angA; $('#secAngB').value = section.angB;
  sliderFill($('#secAngA')); sliderFill($('#secAngB'));
  $('#secAngAVal').textContent = fmtNum(section.angA, 1) + '°';
  $('#secAngBVal').textContent = fmtNum(section.angB, 1) + '°';
}

// ---------------------------------------------------------------- model sheet
let modelTab = 'parts';
$$('#modelTabs button').forEach((b) => b.addEventListener('click', () => {
  modelTab = b.dataset.value;
  syncModelTabs();
  if (modelTab === 'props') refreshProps();
}));
function syncModelTabs() {
  $$('#modelTabs button').forEach((b) => { b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(b.dataset.value === modelTab)); });
  $('#modelParts').hidden = modelTab !== 'parts';
  $('#modelProps').hidden = modelTab !== 'props';
}
const explode = $('#explode');
explode.addEventListener('input', () => {
  viewer.setExplode(Number(explode.value));
  $('#explodeVal').textContent = Math.round(explode.value * 100) + '%';
  sliderFill(explode);
});
function buildPartList() {
  const ul = $('#partList');
  ul.innerHTML = '';
  const many = viewer.parts.length > 300;
  viewer.parts.slice(0, 600).forEach((p) => {
    const li = document.createElement('li');
    li.classList.toggle('off', !p.visible);
    li.classList.toggle('selected', p === selectedPart);
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = p.vertexColors ? 'conic-gradient(#c33, #3a3, #33c, #c33)' : '#' + p.color.getHexString();
    if (p.depth) li.style.paddingLeft = 14 + Math.min(p.depth, 6) * 12 + 'px';
    const nb = document.createElement('button');
    nb.type = 'button';
    nb.className = 'name-btn';
    nb.innerHTML = '<span class="name"></span><span class="meta"></span>';
    $('.name', nb).textContent = p.name;
    $('.meta', nb).textContent = t('g.tris', { n: fmtInt(p.triCount) }) + (p.transparent ? ' · ' + t('mo.transparent') : '');
    nb.addEventListener('click', () => { lastPick = null; selectPart(p); });
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'icon-btn sm';
    eye.setAttribute('aria-label', p.visible ? t('mo.hide') : t('mo.show'));
    eye.innerHTML = `<svg class="ic"><use href="#${p.visible ? 'i-eye' : 'i-eye-off'}"/></svg>`;
    eye.addEventListener('click', () => { viewer.setPartVisible(p, !p.visible); if (!p.visible && p === selectedPart) clearPartSelection(); buildPartList(); });
    li.append(sw, nb, eye);
    ul.appendChild(li);
  });
  if (many) { /* very large assemblies: list is capped for performance */ }
}
viewer.addEventListener('visibility', () => {
  if (currentSheet === 'model') { buildPartList(); if (modelTab === 'props') refreshProps(); }
  section._syncVisibility();
});

// mass properties
const matSel = $('#matSelect'), densityIn = $('#density');
function buildMaterials() {
  matSel.innerHTML = '';
  for (const [k, d] of MATERIALS) {
    const o = document.createElement('option');
    o.value = k;
    o.textContent = t('mat.' + k) + (d ? ` (${fmtNum(d, 2)})` : '');
    matSel.appendChild(o);
  }
  matSel.value = S.material;
  densityIn.value = fmtNum(S.density, 3);
}
matSel.addEventListener('change', () => {
  S.material = matSel.value;
  const m = MATERIALS.find((x) => x[0] === S.material);
  if (m && m[1]) S.density = m[1];
  densityIn.value = fmtNum(S.density, 3);
  store.saveSettings(S);
  refreshProps();
});
densityIn.addEventListener('change', () => {
  const v = parseNum(densityIn.value);
  if (!(v > 0)) { densityIn.value = fmtNum(S.density, 3); return; }
  S.density = v; S.material = 'custom'; matSel.value = 'custom';
  store.saveSettings(S);
  refreshProps();
});
let propsCache = null;
viewer.addEventListener('model', () => { propsCache = null; });
viewer.addEventListener('visibility', () => { propsCache = null; });
function refreshProps() {
  if (currentSheet !== 'model' || modelTab !== 'props' || !viewer.parts.length) return;
  const vis = viewer.visibleParts();
  if (!propsCache) {
    let vol = 0, area = 0, tris = 0, open = 0;
    const com = new THREE.Vector3();
    const box = new THREE.Box3();
    for (const p of vis) {
      const r = massProps(p.geometry, null);
      vol += r.volume; area += r.area; tris += r.triangles;
      if (r.com) com.addScaledVector(r.com, r.volume);
      if (p.topo) open += p.topo.openEdges;
      box.union(p.geometry.boundingBox);
    }
    if (Math.abs(vol) > 0) com.multiplyScalar(1 / vol);
    propsCache = { vol: Math.abs(vol), area, tris, open, com, box, n: vis.length };
  }
  const c = propsCache;
  const size = c.box.getSize(new THREE.Vector3());
  const z = S.upAxis === 'z';
  const dims = z ? [size.x, size.z, size.y] : [size.x, size.y, size.z];
  const volMM3 = c.vol * Math.pow(viewer.unitScale, 3);
  const grams = (volMM3 / 1000) * S.density;
  const mass = grams >= 1000 ? `${fmtNum(grams / 1000, Math.max(2, S.decimals))} kg` : `${fmtNum(grams, S.decimals)} g`;
  const rows = [
    [t('p.scope'), t('p.scopeVisible', { n: c.n })],
    [t('p.mass'), mass, true],
    [t('p.volume'), fmt.vol(c.vol)],
    [t('p.area'), fmt.area(c.area)],
    [t('p.bbox'), `${dims.map((d) => fmt.num(d)).join(' × ')} ${S.units}`],
    [t('p.com'), fmt.pt(c.com) + ' ' + S.units],
    [t('p.triangles'), fmtInt(c.tris)],
  ];
  const dl = $('#propResults');
  dl.innerHTML = '';
  for (const [k, v, primary] of rows) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = k; dd.textContent = v;
    if (primary) dd.classList.add('primary');
    dd.addEventListener('click', () => copyText(v));
    dl.append(dt, dd);
  }
  const note = $('#propNote');
  note.textContent = c.open ? t('p.open', { n: fmtInt(c.open) }) : t('p.note');
  note.classList.toggle('warn', !!c.open);
}

// ---------------------------------------------------------------- files
const STATUS_KEY = { reading: 'l.reading', parsing: 'l.parsing', kernel: 'l.kernel', step: 'l.step', topology: 'l.topology', html: 'l.html' };
async function openFiles(fileList, { fromRecent = false } = {}) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  closeSheet();
  exitPickMode();
  showLoading('l.reading');
  try {
    const model = await loadFiles(files, { onStatus: (s) => showLoading(STATUS_KEY[s] || 'l.parsing'), quality: S.quality });
    if (model.html) {
      hideLoading();
      showHtml(model.html);
      if (!fromRecent) store.addRecent(files).then(refreshRecent);
      return;
    }
    if (!model.parts.length) throw Object.assign(new Error('empty'), { code: 'empty' });
    await showModel(model, files, fromRecent);
  } catch (e) {
    console.error(e);
    hideLoading();
    const code = e.code || 'failed';
    const msg = code === 'unsupported' ? t('e.unsupported', { ext: e.message }) : code === 'empty' ? t('e.empty') : code === 'kernel' ? t(SANDBOXED ? 'e.kernelSandbox' : 'e.kernel') : code === 'url' ? t('e.url') : t('e.failed', { msg: e.message || e });
    toast(msg, true);
  }
}

async function showModel(model, files, fromRecent = false) {
  $('#htmlView').hidden = true;
  showLoading('l.parsing');
  setSectionEnabled(false);
  measure.clearPinned();
  clearPartSelection();
  explode.value = 0; $('#explodeVal').textContent = '0%'; sliderFill(explode); viewer.explode = 0;
  const unitScale = model.unitKind === 'mesh' ? UNIT[S.meshUnit] : 1;
  viewer.opts.darkBg = isDarkBg();
  await viewer.loadModel(model, { onStatus: (s) => showLoading(STATUS_KEY[s] || 'l.parsing'), unitScale });
  section.reset(true);
  app.classList.remove('no-model');
  updateInsets({ instant: true });
  lastModelInfo = { name: model.name, kind: model.unitKind, sample: !!model.sample };
  $('#fileName').textContent = model.name;
  document.title = model.name + ' · 3D Viewer';
  updateMeta();
  hideLoading();
  lastFiles = files;
  if (files && !fromRecent) store.addRecent(files).then(refreshRecent);
}

function updateMeta() {
  if (!viewer.parts.length) { $('#fileMeta').textContent = ''; return; }
  const tris = viewer.parts.reduce((s, p) => s + p.triCount, 0);
  const box = viewer.modelBox().getSize(new THREE.Vector3());
  const z = S.upAxis === 'z';
  const dims = z ? [box.x, box.z, box.y] : [box.x, box.y, box.z];
  $('#fileMeta').textContent = [
    viewer.parts.length > 1 ? t('g.parts', { n: fmtInt(viewer.parts.length) }) : null,
    `${dims.map((d) => fmtNum(toDisp(d), Math.min(S.decimals, 1))).join(' × ')} ${S.units}`,
    t('g.tris', { n: fmtInt(tris) }),
  ].filter(Boolean).join(' · ');
}

function showHtml(html) {
  const f = $('#htmlFrame');
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  f.src = url;
  $('#htmlView').hidden = false;
  app.classList.remove('no-model');
}

function closeModel() {
  closeSheet();
  setSectionEnabled(false);
  measure.clear(); measure.clearPinned();
  clearPartSelection();
  viewer.clear();
  lastFiles = null;
  app.classList.add('no-model');
  document.title = '3D Viewer';
  refreshRecent();
}

$('#fileInput').addEventListener('change', (e) => { openFiles(e.target.files); e.target.value = ''; });

// drag & drop
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; $('#dropzone').hidden = false; e.preventDefault(); } });
window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#dropzone').hidden = true; });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dropzone').hidden = true;
  if (e.dataTransfer?.files?.length) openFiles(e.dataTransfer.files);
});

// recent files
async function refreshRecent() {
  const list = await store.listRecent();
  const wrap = $('#recentWrap'), ul = $('#recentList');
  wrap.hidden = !list.length;
  ul.innerHTML = '';
  for (const r of list) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'name-btn';
    b.innerHTML = '<span class="name"></span><span class="meta"></span>';
    $('.name', b).textContent = r.name;
    $('.meta', b).textContent = `${fmtBytes(r.size)} · ${new Date(r.date).toLocaleDateString(getLang() === 'en' ? 'en-US' : getLang() === 'de' ? 'de-DE' : 'tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
    b.addEventListener('click', async () => {
      try { const files = await store.getRecentFiles(r.id); if (files) openFiles(files, { fromRecent: true }); } catch (e) { toast(t('e.failed', { msg: e.message }), true); }
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon-btn sm';
    del.setAttribute('aria-label', t('w.removeRecent'));
    del.innerHTML = '<svg class="ic"><use href="#i-close"/></svg>';
    del.addEventListener('click', async () => { await store.removeRecent(r.id); refreshRecent(); });
    li.append(b, del);
    ul.appendChild(li);
  }
}
function fmtBytes(n) {
  if (n > 1048576) return fmtNum(n / 1048576, 1) + ' MB';
  return fmtNum(Math.max(1, n / 1024), 0) + ' KB';
}

// screenshot
async function screenshot() {
  const blob = await viewer.screenshot($('#labels'));
  if (!blob) return;
  const name = (lastModelInfo?.name || '3d-viewer').replace(/\.[^.]+$/, '') + '.png';
  const file = new File([blob], name, { type: 'image/png' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      toast(t('a.shared'));
      return;
    }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(t('a.saved'));
}

// ---------------------------------------------------------------- keyboard (desktop)
const KEYVIEWS = { 1: 'front', 2: 'back', 3: 'left', 4: 'right', 5: 'top', 6: 'bottom', 7: 'iso', 0: 'iso' };
window.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') { if (pickMode) exitPickMode(); else if (currentSheet) closeSheet(); else clearPartSelection(); return; }
  if (!viewer.parts.length) return;
  if (KEYVIEWS[e.key]) viewer.setStandardView(KEYVIEWS[e.key]);
  else if (e.key === 'f' || e.key === 'F') viewer.fit();
  else if (e.key === 'm' || e.key === 'M') openSheet('measure');
  else if (e.key === 'p' || e.key === 'P') setSetting('perspective', !S.perspective);
});

// ---------------------------------------------------------------- language refresh
onLangChange(() => {
  S.lang = getLang();
  if (lastModelInfo && lastModelInfo.sample && viewer.parts.length) {
    // the built-in sample has localized part names
    const m = sampleModel(getLang());
    viewer.parts.forEach((p, i) => { if (m.parts[i]) p.name = m.parts[i].name; });
    m.parts.forEach((d) => d.geometry.dispose());
    lastModelInfo.name = m.name;
    $('#fileName').textContent = m.name;
    document.title = m.name + ' · 3D Viewer';
    if (selectedPart) $('#selName').textContent = selectedPart.name;
  }
  buildStyleGrid();
  buildMaterials();
  cube.redrawLabels();
  updateMeasureUI();
  measure.refresh();
  updateAxisLabels();
  updateMeta();
  refreshRecent();
  if (currentSheet === 'model') { buildPartList(); refreshProps(); }
  if (pickMode) enterPickMode(pickMode);
});

// ---------------------------------------------------------------- init
$('#appVersion').textContent = 'v' + APP_VERSION;
viewer.opts.darkBg = isDarkBg();
buildStyleGrid();
buildMaterials();
syncControls();
syncModelTabs();
updateAxisLabels();
updateMeasureUI();
refreshRecent();
store.saveSettings(S);

// ?url=… / ?sample on a normal host; #sample / #sample-step where only the hash survives
// (claude.ai artifacts may deliver the hash after load, so hashchange is handled too)
async function openFromAddress(fromHashChange) {
  const params = new URLSearchParams(fromHashChange ? '' : location.search);
  const url = params.get('url') || (location.hash === '#sample-step' ? 'samples/silindir.step' : null);
  if (url) {
    showLoading('l.reading');
    try { const f = await fetchAsFile(url); await openFiles([f]); }
    catch (e) { hideLoading(); toast(t('e.url'), true); }
  } else if (params.has('sample') || location.hash === '#sample') {
    showModel(sampleModel(getLang()), null);
  }
}
openFromAddress(false);
window.addEventListener('hashchange', () => openFromAddress(true));

// installed desktop PWA: "Open with 3D Viewer"
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (params.files && params.files.length) openFiles(await Promise.all(params.files.map((h) => h.getFile())));
  });
}

if ('serviceWorker' in navigator &&(location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

// expose for debugging in the console
window.__viewer = viewer;
