// Assets, VFX, Textures and Materials tabs of the library browser (viewer.js runs the Animations tab, proposals.js
// the Proposals tab). Ctrl/Shift-click selects several items; Move and Delete queue actions (actions.py) shown in the
// Actions panel, where loose-file actions are applied and Unreal/Blender ones wait for Claude's executors. Items come from
// /api/lib (library.py indexes the Unreal project, the Fab packs, the Blender kit library, texture folders and zips);
// the page polls /api/lib/version and reloads when the libraries change. Left: sources and folders; middle: a grid of
// previews; right: the picked item, viewed as an image, a tiled texture, a flipbook played frame by frame, a mesh in 3D,
// or a texture set on a sphere, with its tags and paths. Picks go to library_picks.json. Shortlists in lists/*.json
// with "tab" set show at the top of that tab; ?tab=<tab>, ?list=<name>, ?q=<text>, ?src=<source>[/<folder>],
// ?item=<id> and ?view=<3D|Play|Image|Tiled|Sphere> open one.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { FBXLoader } from './FBXLoader.js';

const $ = (id) => document.getElementById(id);
const TABS = { assets: 'Assets', vfx: 'VFX', textures: 'Textures', materials: 'Materials' };
const PAGE = 240;                      // cards added per scroll step
const params = new URLSearchParams(location.search);

let items = [], sources = {}, version = -1, lists = [], picks = [];
let tab = 'anim';
let scope = { type: 'all' };           // all | picks | list (name) | src (source, prefix)
let shown = [], rendered = 0, current = null;
let selected = new Set();               // ids of a multi-selection (ctrl/shift-click); empty or one = just current
let queued = [];                        // the action queue (/api/actions)
let versions = {};
let lib_name = 'Library';
const byId = new Map();

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const thumbUrl = (it, s = 256) => `/thumb/${encodeURI(it.id)}?s=${s}`;
const fileUrl = (it) => `/file/${encodeURI(it.id)}`;
const fmtSize = (n) => n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const pickOf = (it) => picks.find((p) => p.id === it.id);

// ---------- tabs ----------
function setTab(t) {
  tab = t;
  document.body.dataset.tab = t;
  for (const b of document.querySelectorAll('#tabbar button')) b.classList.toggle('on', b.dataset.tab === t);
  $('app').hidden = t !== 'anim';
  $('prop').hidden = t !== 'proposals';
  $('lib').hidden = !TABS[t];
  if (!TABS[t]) {
    stop3d();
    if (t === 'proposals' && window.__proposals) window.__proposals.show();
    const u = new URL(location.href);
    u.searchParams.set('tab', t);
    history.replaceState(null, '', u);
    return;
  }
  $('lbTitle').textContent = TABS[t];
  selected = new Set();
  if (scope.type === 'list' && !lists.some((l) => l.name === scope.name && l.tab === t)) scope = { type: 'all' };
  if (scope.type === 'src' && !items.some((i) => i.tab === t && i.source === scope.source)) scope = { type: 'all' };
  fillKinds();
  renderTree();
  refresh();
  const u = new URL(location.href);
  u.searchParams.set('tab', t);
  history.replaceState(null, '', u);
}
for (const b of document.querySelectorAll('#tabbar button')) b.onclick = () => setTab(b.dataset.tab);

function tabItems() { return items.filter((i) => i.tab === tab); }
function visibleBase() {
  const hide = $('lbHideDup').checked;
  return tabItems().filter((i) => !(hide && i.inProject));
}

// ---------- tree ----------
function node(label, count, cls, onClick, kids) {
  // kids(container) fills the children the first time the node opens (the project has thousands of folders)
  const el = document.createElement('div');
  el.className = 'lnode ' + (cls || '') + (kids ? '' : ' leaf');
  const lab = document.createElement('div');
  lab.className = 'label';
  lab.innerHTML = `${esc(label)}<span class="n">${count ?? ''}</span>`;
  lab.title = label;
  let box = null;
  const open = (v) => {
    el.classList.toggle('open', v);
    if (v && !box) { box = document.createElement('div'); box.className = 'kids'; el.appendChild(box); kids(box); }
  };
  lab.onclick = (e) => {
    if (kids && e.offsetX < 24) { open(!el.classList.contains('open')); return; }   // the arrow only folds
    if (kids) open(true);
    onClick && onClick(lab);
  };
  el.appendChild(lab);
  return el;
}

function selectLabel(lab) {
  for (const x of document.querySelectorAll('#lbTree .label.sel')) x.classList.remove('sel');
  lab.classList.add('sel');
}

function folderTree(parent, list, source, prefix) {
  // children of `prefix` inside `source`: one node per next path segment, files in deeper folders counted
  const sub = new Map();
  for (const it of list) {
    const rest = prefix ? it.group.slice(prefix.length + 1) : it.group;
    if (prefix && !(it.group === prefix || it.group.startsWith(prefix + '/'))) continue;
    if (!rest || it.group === prefix) continue;
    const seg = rest.split('/')[0];
    sub.set(seg, (sub.get(seg) || 0) + 1);
  }
  for (const [seg, n] of [...sub].sort((a, b) => a[0].localeCompare(b[0]))) {
    const path = prefix ? prefix + '/' + seg : seg;
    const deeper = list.some((it) => it.group.startsWith(path + '/'));
    parent.appendChild(node(seg, n, '', (lab) => { selectLabel(lab); setScope({ type: 'src', source, prefix: path }); },
      deeper ? (k) => folderTree(k, list, source, path) : null));
  }
}

function renderTree() {
  const tree = $('lbTree');
  tree.innerHTML = '';
  const base = visibleBase();
  const all = node('All ' + TABS[tab].toLowerCase(), base.length, 'special', (lab) => { selectLabel(lab); setScope({ type: 'all' }); });
  tree.appendChild(all);
  const mine = picks.filter((p) => p.tab === tab);
  tree.appendChild(node('★ Picks', mine.length, 'special', (lab) => { selectLabel(lab); setScope({ type: 'picks' }); }));
  for (const l of lists.filter((x) => x.tab === tab)) {
    const n = node('● ' + l.title, l.items.length, 'special', (lab) => { selectLabel(lab); setScope({ type: 'list', name: l.name }); });
    n.dataset.list = l.name;
    tree.appendChild(n);
  }
  const bySrc = new Map();
  for (const it of base) { if (!bySrc.has(it.source)) bySrc.set(it.source, []); bySrc.get(it.source).push(it); }
  const order = Object.keys(sources).filter((s) => bySrc.has(s));
  for (const sid of order) {
    const list = bySrc.get(sid);
    const n = node(sources[sid], list.length, 'src', (lab) => { selectLabel(lab); setScope({ type: 'src', source: sid, prefix: '' }); },
      (k) => folderTree(k, list, sid, ''));
    tree.appendChild(n);
  }
  // re-mark the current scope
  const labs = [...tree.querySelectorAll(':scope > .lnode > .label')];
  if (scope.type === 'all') labs[0].classList.add('sel');
  else if (scope.type === 'picks') labs[1].classList.add('sel');
  else if (scope.type === 'list') { const el = tree.querySelector(`[data-list="${CSS.escape(scope.name)}"] > .label`); el && el.classList.add('sel'); }
  $('lbCount').textContent = `${base.length} items in ${order.length} sources`;
  tabCounts();
}

function tabCounts() {
  for (const b of document.querySelectorAll('#tabbar button .n')) {
    const t = b.parentElement.dataset.tab;
    b.textContent = items.filter((i) => i.tab === t && !($('lbHideDup').checked && i.inProject)).length || '';
  }
}

function setScope(s) { scope = s; refresh(); }

function fillKinds() {
  const sel = $('lbKind'), keep = sel.value;
  const kinds = [...new Set(tabItems().map((i) => i.kind))].sort();
  sel.innerHTML = '<option value="">All kinds</option>' + kinds.map((k) => `<option>${esc(k)}</option>`).join('');
  sel.value = kinds.includes(keep) ? keep : '';
}

// ---------- grid ----------
function scopedItems() {
  if (scope.type === 'picks') return picks.filter((p) => p.tab === tab).map((p) => byId.get(p.id) || { ...p, missing: true });
  if (scope.type === 'list') {
    const l = lists.find((x) => x.name === scope.name);
    return l ? l.items.map((e) => { const it = byId.get(e.path); return it ? { ...it, listNote: e.note } : { id: e.path, name: e.path.split('/').pop(), kind: 'missing', missing: true, listNote: e.note }; }) : [];
  }
  let base = visibleBase();
  if (scope.type === 'src') base = base.filter((i) => i.source === scope.source && (!scope.prefix || i.group === scope.prefix || i.group.startsWith(scope.prefix + '/')));
  return base;
}

function refresh() {
  const q = $('lbSearch').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const kind = $('lbKind').value;
  shown = scopedItems().filter((it) => {
    if (kind && it.kind !== kind) return false;
    if (!q.length) return true;
    const hay = `${it.name} ${it.group || ''} ${it.kind} ${it.ue || ''} ${sources[it.source] || ''}`.toLowerCase();
    return q.every((w) => hay.includes(w));
  });
  const scopeText = scope.type === 'all' ? 'All sources' : scope.type === 'picks' ? 'Your picks (library_picks.json)'
    : scope.type === 'list' ? (lists.find((l) => l.name === scope.name) || {}).note || scope.name
    : `${sources[scope.source]}${scope.prefix ? ' / ' + scope.prefix : ''}`;
  $('lbScope').textContent = scopeText;
  $('lbShown').textContent = `${shown.length} shown`;
  $('lbGrid').innerHTML = '';
  rendered = 0;
  more();
  $('lbGridWrap').scrollTop = 0;
}

function card(it) {
  const el = document.createElement('div');
  el.className = 'card' + (current && current.id === it.id ? ' sel' : '') + (pickOf(it) && pickOf(it).note ? ' note' : '') +
    (selected.size > 1 && selected.has(it.id) ? ' multi' : '') + (pendingFor(it.id) ? ' queued' : '');
  el.dataset.id = it.id;
  const im = document.createElement('div');
  im.className = 'im';
  if (it.thumb && !it.missing) {
    const img = new Image();
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = thumbUrl(it);
    img.alt = '';
    img.onerror = () => { im.textContent = it.kind; };
    im.appendChild(img);
  } else if (it.view3d && !it.missing && it.size < 30e6) meshThumb(it, im);
  else im.textContent = it.missing ? 'missing' : it.kind;
  el.appendChild(im);
  el.insertAdjacentHTML('beforeend', `<div class="nm" title="${esc(it.name)}">${esc(it.name)}</div>` +
    `<div class="kd">${esc(it.kind)}${it.tags && it.tags.Dimensions ? ' · ' + esc(it.tags.Dimensions) : ''}` +
    `${it.tags && it.tags.Triangles ? ' · ' + Number(it.tags.Triangles).toLocaleString() + ' tris' : ''}</div>`);
  if (pickOf(it)) el.insertAdjacentHTML('beforeend', '<span class="star">★</span>');
  if (it.inProject) el.insertAdjacentHTML('beforeend', '<span class="badge">in project</span>');
  else if (it.flipbook) el.insertAdjacentHTML('beforeend', `<span class="badge">${it.flipbook.join('×')}</span>`);
  el.onclick = (e) => clickCard(it, e);
  const q = pendingFor(it.id);
  if (q) el.insertAdjacentHTML('beforeend', `<span class="qbadge">${q.op === 'delete' ? 'delete' : 'move'} queued</span>`);
  return el;
}

function pendingFor(id) { return queued.find((a) => a.id === id && a.status === 'pending'); }

function clickCard(it, e) {
  if (it.missing) return;
  if (e.ctrlKey || e.metaKey) {
    if (selected.size === 0 && current) selected.add(current.id);
    if (selected.has(it.id) && selected.size > 1) selected.delete(it.id); else selected.add(it.id);
  } else if (e.shiftKey && current) {
    const a = shown.findIndex((x) => x.id === current.id), b = shown.findIndex((x) => x.id === it.id);
    if (selected.size === 0) selected.add(current.id);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (!shown[i].missing) selected.add(shown[i].id);
  } else selected = new Set();
  markMulti();
  select(it, false, true);
}

function markMulti() {
  for (const c of document.querySelectorAll('#lbGrid .card')) c.classList.toggle('multi', selected.size > 1 && selected.has(c.dataset.id));
}

function selectionItems() {
  return selected.size > 1 ? [...selected].map((id) => byId.get(id)).filter(Boolean) : current ? [current] : [];
}

function more() {
  const grid = $('lbGrid');
  const end = Math.min(shown.length, rendered + PAGE);
  const frag = document.createDocumentFragment();
  for (let i = rendered; i < end; i++) frag.appendChild(card(shown[i]));
  grid.appendChild(frag);
  rendered = end;
}
new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting) && rendered < shown.length) more(); },
  { root: $('lbGridWrap'), rootMargin: '600px' }).observe($('lbMore'));

$('lbSearch').oninput = refresh;
$('lbKind').onchange = refresh;
$('lbHideDup').onchange = () => { renderTree(); refresh(); };
$('lbSize').onchange = () => document.documentElement.style.setProperty('--card', $('lbSize').value + 'px');

// ---------- detail ----------
const MAPS = [
  ['map', /(base_?colou?r|albedo|diffuse|diff|_col(or)?|_d)$/i],
  ['normalMap', /(normal|nor_gl|nor_dx|nrm|norm|_n)$/i],
  ['roughnessMap', /(roughness|rough|_r)$/i],
  ['metalnessMap', /(metallic|metalness|metal|_m)$/i],
  ['aoMap', /(ambient_?occlusion|occlusion|_ao)$/i],
];
const SET_SUFFIX = /[_\-. ]?(base_?colou?r|albedo|diffuse|diff|colou?r|col|normal|nor_gl|nor_dx|nrm|norm|roughness|rough|gloss|glossiness|metallic|metalness|metal|ao|ambient_?occlusion|occlusion|height|displacement|disp|bump|cavity|specular|spec|emissive|emission|opacity|mask|orm|arm|[dnrme])$/i;
const setStem = (name) => name.replace(SET_SUFFIX, '');

function textureSet(it) {
  if (it.tab !== 'textures' || !it.thumb) return [];
  const stem = setStem(it.name);
  if (!stem || stem === it.name && !SET_SUFFIX.test(it.name)) return [];
  return items.filter((o) => o.tab === 'textures' && o.source === it.source && o.group === it.group && o.thumb && setStem(o.name) === stem && o.ext !== 'exr');
}

function mapRole(name) { const m = MAPS.find(([, re]) => re.test(name)); return m ? m[0] : null; }

let mode = null;        // preview mode for the current item
function select(it, keepMode, keepSelection) {
  if (!it || it.missing) return;
  if (!keepSelection && selected.size) { selected = new Set(); markMulti(); }
  current = it;
  for (const c of document.querySelectorAll('#lbGrid .card.sel')) c.classList.remove('sel');
  const c = document.querySelector(`#lbGrid .card[data-id="${CSS.escape(it.id)}"]`);
  if (c) { c.classList.add('sel'); c.scrollIntoView({ block: 'nearest' }); }
  const modes = previewModes(it);
  if (!keepMode || !modes.includes(mode)) mode = modes[0];
  renderPreviewBar(modes);
  showPreview();
  renderInfo();
  const u = new URL(location.href);
  u.searchParams.set('item', it.id);
  history.replaceState(null, '', u);
}

function previewModes(it) {
  const m = [];
  if (it.view3d) m.push('3D');
  if (it.flipbook) m.push('Play');
  if (it.thumb) m.push('Image');
  if (it.tab === 'textures' && it.thumb) m.push('Tiled');
  if (textureSet(it).length > 1) m.push('Sphere');
  return m.length ? m : ['None'];
}

function renderPreviewBar(modes) {
  const bar = $('lbPrevBar');
  bar.innerHTML = '';
  if (modes[0] === 'None') return;
  for (const m of modes) {
    const b = document.createElement('button');
    b.textContent = m;
    b.className = m === mode ? 'on' : '';
    b.onclick = () => { mode = m; renderPreviewBar(modes); showPreview(); };
    bar.appendChild(b);
  }
  if (mode === 'Play') {
    bar.insertAdjacentHTML('beforeend', '<label class="tg">fps <select id="fbFps"><option>12</option><option selected>24</option><option>30</option><option>60</option></select></label>');
  }
}

function showPreview() {
  const box = $('lbPrev'), it = current;
  stop3d();
  stopFlip();
  box.innerHTML = '';
  if (mode === 'Image') {
    const img = new Image();
    img.src = it.file && it.ext && ['png', 'jpg', 'jpeg', 'webp'].includes(it.ext) && it.size < 3e6 ? fileUrl(it) : thumbUrl(it, 1024);
    box.appendChild(img);
  } else if (mode === 'Tiled') {
    const d = document.createElement('div');
    d.className = 'tiled';
    d.style.backgroundImage = `url("${thumbUrl(it, 512)}")`;
    box.appendChild(d);
  } else if (mode === 'Play') playFlip(box, it);
  else if (mode === '3D') view3d(box, it);
  else if (mode === 'Sphere') viewSphere(box, it);
  else {
    box.innerHTML = `<div class="empty">${it.ue ? 'No thumbnail saved in this package.<br>Open it in the Unreal Editor and save it once to store one.' : 'No preview'}</div>`;
  }
}

function row(k, v) { return v === undefined || v === '' ? '' : `<tr><td>${esc(k)}</td><td>${v}</td></tr>`; }

function renderInfo() {
  const it = current, p = pickOf(it);
  const set = textureSet(it);
  const absPath = it.file ? `${sources[it.source]} / ${it.id.split('/').slice(1).join('/')}` : '';
  let html = `<h2>${esc(it.name)}</h2><div class="kind">${esc(it.kind)} · ${esc(sources[it.source] || it.source)}${it.inProject ? ' · already in the project' : ''}</div>`;
  if (it.listNote) html += `<div class="listnote">${esc(it.listNote)}</div>`;
  html += '<div class="row">';
  html += `<button id="lbPickBtn" class="${p ? 'on' : ''}" title="P">${p ? '★ Picked' : '☆ Pick'}</button>`;
  if (it.ue) html += `<button data-copy="${esc(it.ue)}">Copy Unreal path</button>`;
  html += `<button data-copy="${esc(it.id)}">Copy id</button>`;
  if (it.file) html += `<a href="${fileUrl(it)}" target="_blank"><button>Open file</button></a>`;
  html += '</div>';
  html += organizeHtml();
  if (p) html += `<input type="text" id="lbNote" placeholder="note (e.g. use for the shrine floor)" value="${esc(p.note || '')}">`;
  html += '<table>';
  html += row('Folder', esc(it.group || '/'));
  if (it.ue) html += row('Unreal', esc(it.ue));
  if (it.blend) html += row('Kit .blend', esc(it.blend));
  if (it.file) html += row('File', esc(absPath));
  html += row('Size', fmtSize(it.size));
  if (it.flipbook) html += row('Flipbook', it.flipbook.join(' × ') + ' frames');
  for (const [k, v] of Object.entries(it.tags || {})) html += row(k, esc(v));
  html += '</table>';
  if (set.length > 1) {
    html += '<div class="muted">Texture set</div><div class="set">' + set.map((o) =>
      `<div class="${o.id === it.id ? 'cur' : ''}" data-id="${esc(o.id)}"><img loading="lazy" src="${thumbUrl(o, 128)}">${esc(mapRole(o.name)?.replace('Map', '') || o.name.slice(setStem(o.name).length).replace(/^[_\-. ]/, '') || 'map')}</div>`).join('') + '</div>';
  }
  $('lbInfo').innerHTML = html;
  $('lbPickBtn').onclick = togglePick;
  wireOrganize();
  const note = $('lbNote');
  if (note) note.onchange = () => { pickOf(it).note = note.value; savePicks(); };
  for (const b of $('lbInfo').querySelectorAll('[data-copy]')) b.onclick = () => {
    navigator.clipboard.writeText(b.dataset.copy).then(() => { b.textContent = 'Copied'; setTimeout(renderInfo, 900); });
  };
  for (const d of $('lbInfo').querySelectorAll('.set div')) d.onclick = () => select(byId.get(d.dataset.id), true);
}

// ---------- move / delete ----------
const EXEC_NOTE = { files: 'applied here (Actions → Apply), after checking no .blend uses the file',
  unreal: 'applied in the Unreal Editor by Claude (references checked, redirectors fixed)',
  blender: 'applied by Claude with headless Blender, after a backup of the kit' };

function destHint(it) { return it.exec === 'unreal' ? '/Game/' : ''; }

function organizeHtml() {
  const sel = selectionItems();
  if (!sel.length) return '';
  const execs = [...new Set(sel.map((i) => i.exec || 'none'))];
  const many = sel.length > 1;
  let h = `<div class="org"><div class="muted">${many ? `${sel.length} items selected` : 'Organize'}</div>`;
  if (execs.includes('none')) {
    h += `<div class="muted small">${many ? 'Some of these are' : 'This is'} in a read-only source (Fab download or zip). Import into the project first.</div>`;
  }
  const editable = sel.filter((i) => i.exec);
  if (editable.length) {
    const it = editable.find((i) => current && i.id === current.id) || editable[0];
    const folders = [...new Set(items.filter((o) => o.source === it.source).map((o) => destHint(it) + o.group))].sort();
    const canMove = editable.some((i) => i.exec !== 'blender');
    h += '<div class="row">';
    if (canMove) {
      h += `<input type="text" id="orgDest" list="orgFolders" placeholder="${it.exec === 'unreal' ? '/Game/Folder' : 'folder inside ' + esc(sources[it.source])}" value="${esc(destHint(it) + it.group)}">`;
      h += `<datalist id="orgFolders">${folders.slice(0, 400).map((f) => `<option value="${esc(f)}">`).join('')}</datalist>`;
      h += `<button id="orgMove">Move${many ? ' ' + editable.length : ''}</button>`;
    }
    h += `<button id="orgDelete" class="danger">Delete${many ? ' ' + editable.length : ''}</button></div>`;
    h += `<div class="muted small">${[...new Set(editable.map((i) => EXEC_NOTE[i.exec]))].map(esc).join('; ')}. Nothing happens until the action is applied.</div>`;
  }
  return h + '</div>';
}

function wireOrganize() {
  const sel = selectionItems().filter((i) => i.exec);
  const send = async (op) => {
    const dest = op === 'move' ? ($('orgDest').value || '').trim() : '';
    if (op === 'move' && !dest) return;
    const r = await fetch('/api/actions', { method: 'POST', body: JSON.stringify({ queue: sel.map((i) => ({ op, id: i.id, dest })) }) }).then((x) => x.json());
    const refused = r.added.filter((a) => a.status === 'refused');
    await loadActions();
    openActions(true);
    if (refused.length) flash(`${refused.length} refused: ${refused[0].result}`);
    renderInfo();
    for (const it of sel) { const c = document.querySelector(`#lbGrid .card[data-id="${CSS.escape(it.id)}"]`); if (c) c.replaceWith(card(it)); }
  };
  if ($('orgMove')) $('orgMove').onclick = () => send('move');
  if ($('orgDelete')) $('orgDelete').onclick = () => send('delete');
}

function flash(msg) {
  const f = $('flash');
  f.textContent = msg;
  f.hidden = false;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { f.hidden = true; }, 6000);
}

async function loadActions() {
  try { queued = await fetch('/api/actions').then((r) => r.json()); } catch { queued = []; }
  renderActions();
}

function openActions(v) { $('actPanel').hidden = !v; }
$('actBtn').onclick = () => openActions($('actPanel').hidden);

function renderActions() {
  const pending = queued.filter((a) => a.status === 'pending');
  $('actBtn').textContent = pending.length ? `Actions (${pending.length})` : 'Actions';
  $('actBtn').classList.toggle('on', pending.length > 0);
  const nFiles = pending.filter((a) => a.exec === 'files').length;
  const nClaude = pending.filter((a) => a.exec === 'unreal' || a.exec === 'blender').length;
  let h = '<div class="acthead"><b>Actions</b><span class="grow"></span>';
  h += `<button id="actApply" ${nFiles ? '' : 'disabled'}>Apply ${nFiles} file action${nFiles === 1 ? '' : 's'}</button>`;
  h += '<button id="actClear">Clear finished</button><button id="actClose">✕</button></div>';
  if (nClaude) h += `<div class="actnote">${nClaude} Unreal/Blender action${nClaude === 1 ? '' : 's'} waiting: tell Claude <i>"apply the library actions"</i>. Claude does a dry run first and reports what it would change.</div>`;
  if (!queued.length) h += '<div class="muted" style="padding:10px">Nothing queued. Select items, then Move or Delete in the right panel.</div>';
  h += '<div class="actlist">';
  for (const a of [...queued].reverse()) {
    h += `<div class="act ${a.status}"><span class="st">${{ pending: '●', done: '✓', refused: '⊘', failed: '✕' }[a.status]}</span>` +
      `<div class="body"><div>${a.op === 'delete' ? 'Delete' : 'Move'} <b>${esc(a.name)}</b>${a.op === 'move' ? ' → ' + esc(a.dest) : ''}</div>` +
      `<div class="muted small">${esc(a.exec || 'read-only')} · ${esc(a.status)}${a.result ? ' · ' + esc(a.result) : ''} · ${esc(a.at)}</div></div>` +
      (a.status === 'pending' ? `<button data-cancel="${a.n}">Cancel</button>` : '') + '</div>';
  }
  $('actPanel').innerHTML = h + '</div>';
  $('actClose').onclick = () => openActions(false);
  $('actClear').onclick = () => post({ clear: true });
  $('actApply').onclick = () => { $('actApply').textContent = 'Applying…'; post({ apply: 'files' }); };
  for (const b of $('actPanel').querySelectorAll('[data-cancel]')) b.onclick = () => post({ cancel: [+b.dataset.cancel] });
}

async function post(body) {
  queued = await fetch('/api/actions', { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
  renderActions();
  if (TABS[tab]) refresh();
}

// ---------- picks ----------
async function loadPicks() {
  try { picks = await fetch('/api/libpicks').then((r) => r.json()); } catch { picks = []; }
  if (!Array.isArray(picks)) picks = [];
}
function savePicks() {
  fetch('/api/libpicks', { method: 'POST', body: JSON.stringify(picks) });
}
function togglePick() {
  const it = current;
  if (!it) return;
  const p = pickOf(it);
  if (p) picks = picks.filter((x) => x !== p);
  else picks.push({ tab: it.tab, id: it.id, name: it.name, kind: it.kind, ue: it.ue || '', source: sources[it.source] || it.source, note: '' });
  savePicks();
  renderInfo();
  const c = document.querySelector(`#lbGrid .card[data-id="${CSS.escape(it.id)}"]`);
  if (c) c.replaceWith(card(it));
  const lab = $('lbTree').children[1]?.querySelector('.n');
  if (lab) lab.textContent = picks.filter((x) => x.tab === tab).length;
}

// ---------- flipbook ----------
let flipTimer = null;
function stopFlip() { if (flipTimer) cancelAnimationFrame(flipTimer); flipTimer = null; }
function playFlip(box, it) {
  const cv = document.createElement('canvas');
  box.appendChild(cv);
  const img = new Image();
  img.src = it.file && it.size < 8e6 ? fileUrl(it) : thumbUrl(it, 2048);
  const [cols, rows] = it.flipbook;
  let t0 = performance.now();
  img.onload = () => {
    const fw = img.width / cols, fh = img.height / rows;
    cv.width = Math.round(fw); cv.height = Math.round(fh);
    const ctx = cv.getContext('2d');
    const draw = (now) => {
      const fps = parseFloat(($('fbFps') || {}).value || 24);
      const f = Math.floor(((now - t0) / 1000) * fps) % (cols * rows);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, (f % cols) * fw, Math.floor(f / cols) * fh, fw, fh, 0, 0, cv.width, cv.height);
      flipTimer = requestAnimationFrame(draw);
    };
    flipTimer = requestAnimationFrame(draw);
  };
}

// ---------- 3D ----------
let three = null;
function stop3d() {
  if (!three) return;
  cancelAnimationFrame(three.raf);
  three.ro.disconnect();
  three.renderer.dispose();
  three.scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  three = null;
}

function makeStage(box) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  box.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x15171a);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1e6);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  scene.add(new THREE.HemisphereLight(0xdfe6ef, 0x2a2622, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(3, 5, 4);
  scene.add(sun);
  const stage = { renderer, scene, camera, controls };
  const resize = () => {
    const w = box.clientWidth, h = box.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(h, 1);
    camera.updateProjectionMatrix();
  };
  stage.ro = new ResizeObserver(resize);
  stage.ro.observe(box);
  resize();
  const loop = () => { stage.raf = requestAnimationFrame(loop); controls.update(); renderer.render(scene, camera); };
  loop();
  return stage;
}

function frame(stage, obj) {
  const box = aim(stage.camera, obj, stage.controls);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const grid = new THREE.GridHelper(size.length() * 2, 20, 0x4a4f57, 0x2c3036);
  grid.position.set(center.x, box.min.y, center.z);
  stage.scene.add(grid);
  return size;
}

async function loadMesh(it) {
  const buf = await fetch(fileUrl(it)).then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); });
  let obj;
  if (it.ext === 'glb' || it.ext === 'gltf') obj = (await new GLTFLoader().parseAsync(buf, '')).scene;
  else if (it.ext === 'obj') obj = new OBJLoader().parse(new TextDecoder().decode(buf));
  else obj = new FBXLoader().parse(buf, '');
  let tris = 0;
  obj.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry;
    tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    if (it.ext === 'obj' || !o.material || (!Array.isArray(o.material) && !o.material.map)) {
      o.material = new THREE.MeshStandardMaterial({ color: it.tab === 'vfx' ? 0x9fc6ff : 0xb9b2a6, roughness: 0.7, side: THREE.DoubleSide });
    }
  });
  return { obj, tris };
}

// Loose mesh files have no stored preview: render one per card with a small shared renderer, one at a time.
const meshThumbs = new Map();
let thumbStage = null, thumbQueue = Promise.resolve();
function meshThumb(it, im) {
  if (meshThumbs.has(it.id)) { im.innerHTML = `<img src="${meshThumbs.get(it.id)}">`; return; }
  im.textContent = 'rendering…';
  thumbQueue = thumbQueue.then(async () => {
    if (!im.isConnected) return;
    if (!thumbStage) {
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: true });
      renderer.setSize(256, 256, false);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1e6);
      thumbStage = { renderer, camera };
    }
    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xdfe6ef, 0x2a2622, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(3, 5, 4);
    scene.add(sun);
    const { obj } = await loadMesh(it);
    scene.add(obj);
    aim(thumbStage.camera, obj, null);
    thumbStage.renderer.render(scene, thumbStage.camera);
    const url = thumbStage.renderer.domElement.toDataURL('image/png');
    scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
    meshThumbs.set(it.id, url);
    im.innerHTML = `<img src="${url}">`;
  }).catch(() => { im.textContent = it.kind; });
}

// camera on a 3/4 view that fits the whole bounding sphere in both directions
function aim(camera, obj, controls) {
  const box = new THREE.Box3().setFromObject(obj);
  const center = box.getCenter(new THREE.Vector3());
  const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-3);
  const vfov = THREE.MathUtils.degToRad(camera.fov);
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
  const dist = (r / Math.sin(Math.min(vfov, hfov) / 2)) * 1.05;
  camera.position.copy(center).add(new THREE.Vector3(1, 0.6, 1.2).normalize().multiplyScalar(dist));
  camera.near = r / 100; camera.far = r * 100;
  camera.updateProjectionMatrix();
  camera.lookAt(center);
  if (controls) controls.target.copy(center);
  return box;
}

async function view3d(box, it) {
  if (it.size > 120e6) { box.innerHTML = `<div class="empty">${fmtSize(it.size)} is too big to view here</div>`; return; }
  const stage = three = makeStage(box);
  const msg = document.createElement('div');
  msg.className = 'empty';
  msg.textContent = 'Loading…';
  box.appendChild(msg);
  try {
    const { obj, tris } = await loadMesh(it);
    if (three !== stage) return;
    stage.scene.add(obj);
    const size = frame(stage, obj);
    msg.textContent = '';
    const info = document.createElement('div');
    info.className = 'muted';
    info.style.cssText = 'position:absolute;left:8px;bottom:6px;font-size:11px;pointer-events:none';
    info.textContent = `${Math.round(tris).toLocaleString()} tris · ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} (file units)`;
    box.appendChild(info);
  } catch (e) {
    msg.textContent = 'Could not load: ' + e.message;
  }
}

function viewSphere(box, it) {
  const stage = three = makeStage(box);
  const set = textureSet(it);
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0 });
  const loader = new THREE.TextureLoader();
  const dx = !!it.ue || set.some((o) => /nor_dx/i.test(o.name));    // Unreal normal maps are DirectX (green down)
  for (const o of set) {
    const role = mapRole(o.name);
    if (!role || mat[role]) continue;
    const tex = loader.load(thumbUrl(o, 1024));
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(2, 1);
    if (role === 'map') tex.colorSpace = THREE.SRGBColorSpace;
    mat[role] = tex;
    if (role === 'roughnessMap') mat.roughness = 1;
    if (role === 'metalnessMap') mat.metalness = 1;
    if (role === 'normalMap' && dx) mat.normalScale.set(1, -1);
  }
  mat.needsUpdate = true;
  const geo = new THREE.SphereGeometry(1, 128, 64);
  geo.setAttribute('uv2', geo.attributes.uv);
  const mesh = new THREE.Mesh(geo, mat);
  stage.scene.add(mesh);
  stage.camera.position.set(0, 0.4, 3.4);
  stage.controls.target.set(0, 0, 0);
  stage.controls.autoRotate = true;
  stage.controls.autoRotateSpeed = 1.2;
  const used = set.filter((o) => mapRole(o.name)).map((o) => mapRole(o.name).replace('Map', '')).join(', ');
  box.insertAdjacentHTML('beforeend', `<div class="muted" style="position:absolute;left:8px;bottom:6px;font-size:11px">${esc(used || 'no recognised maps')}</div>`);
}

// ---------- keys ----------
addEventListener('keydown', (e) => {
  if (!TABS[tab]) return;
  if (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' || e.target.tagName === 'SELECT') return;
  const i = current ? shown.findIndex((x) => x.id === current.id) : -1;
  const cols = Math.max(1, getComputedStyle($('lbGrid')).gridTemplateColumns.split(' ').length);
  let j = null;
  if (e.key === 'ArrowRight') j = i + 1;
  else if (e.key === 'ArrowLeft') j = i - 1;
  else if (e.key === 'ArrowDown') j = i < 0 ? 0 : i + cols;
  else if (e.key === 'ArrowUp') j = i - cols;
  else if (e.key === 'p' || e.key === 'P') { togglePick(); return; }
  else if (e.key === '/') { $('lbSearch').focus(); e.preventDefault(); return; }
  else if (e.key === 'Escape') { openActions(false); if (selected.size) { selected = new Set(); markMulti(); renderInfo(); } return; }
  if (j === null) return;
  e.preventDefault();
  j = Math.max(0, Math.min(shown.length - 1, j));
  while (j >= rendered && rendered < shown.length) more();
  if (shown[j]) select(shown[j], true);
});

// ---------- loading ----------
async function load() {
  const [lib, ls] = await Promise.all([fetch('/api/lib').then((r) => r.json()), fetch('/api/lists').then((r) => r.json())]);
  items = lib.items;
  sources = lib.sources;
  version = lib.version;
  lib_name = lib.name || 'Library';
  lists = (Array.isArray(ls) ? ls : []).filter((l) => l.tab && l.tab !== 'anim');
  byId.clear();
  for (const it of items) byId.set(it.id, it);
  $('lbLive').textContent = `${items.length.toLocaleString()} library items · live`;
  tabCounts();
}

async function poll() {
  try {
    const all = await fetch('/api/version').then((r) => r.json());
    if (all.actions !== versions.actions) await loadActions();
    if (all.proposals !== versions.proposals && window.__proposals) window.__proposals.reload();
    versions = all;
    const v = all.lib;
    if (v !== version) {
      const keep = current && current.id;
      await load();
      if (TABS[tab]) { fillKinds(); renderTree(); refresh(); }
      if (keep && byId.has(keep)) { current = byId.get(keep); renderInfo(); }
      $('lbLive').textContent += ' · updated ' + new Date().toLocaleTimeString();
    }
  } catch { /* server restarting */ }
}

async function init() {
  await Promise.all([load(), loadPicks(), loadActions()]);
  document.title = `${lib_name} · Hoard`;
  if (params.get('q')) $('lbSearch').value = params.get('q');
  const want = params.get('list');
  const l = want && lists.find((x) => x.name === want);
  const t = l ? l.tab : params.get('tab');
  if (l) scope = { type: 'list', name: l.name };
  const src = params.get('src');
  if (src) { const [source, ...rest] = src.split('/'); scope = { type: 'src', source, prefix: rest.join('/') }; }
  if (TABS[t] || t === 'proposals') setTab(t);
  const item = params.get('item');
  if (item && byId.has(item)) {
    select(byId.get(item));
    const v = params.get('view');
    if (v && previewModes(current).includes(v)) { mode = v; renderPreviewBar(previewModes(current)); showPreview(); }
  }
  else if (l && shown[0]) select(shown[0]);
  poll();
  setInterval(poll, 5000);
  window.__library = { select: (id) => { const it = byId.get(id); if (it && it.tab !== tab) setTab(it.tab); select(it); }, setTab, get items() { return items; } };
}
init();
