// Animations tab of the library browser (library.js runs the other tabs): a tree of clips from /api/index (source → group → category), plays the picked clip on a capsule
// figure built from its skeleton (the packs ship no mesh, or one we don't need), with a reference sword on Manny's
// weapon_r and the sword-tip (or right-hand) arc over the whole clip. Mirror reflects the whole figure across its own
// left-right axis, so a right-hand move can be judged as a left-hand one. Clips are FBX files, or the Unreal project's
// own sequences as .json.gz (Scripts/anim/viewer_export.py). Shortlists (lists/*.json, made when the user asks for
// animations) sit at the top; ?list=<name>, ?q=<search> and ?clip=<path> open one.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { FBXLoader } from './FBXLoader.js';   // patched copy, see its header

const $ = (id) => document.getElementById(id);

// ---------- clip index ----------
const PARAGON_CATS = { attack: 'Attack', attacks: 'Attack', ability: 'Ability', abilities: 'Ability', ult: 'Ability',
  fire: 'Ability', hitreact: 'HitReact', hitreacts: 'HitReact', death: 'Death', evade: 'Evade', jog: 'Jog',
  sprint: 'Sprint', jump: 'Jump', turninplace: 'TurnInPlace', travelmode: 'TravelMode', emote: 'Emote', emotes: 'Emote',
  ao: 'AimOffset', idleao: 'AimOffset', idleaimoffset: 'AimOffset', ao_idles: 'AimOffset' };
const CAT_ORDER = ['Attack', 'Ability', 'HitReact', 'Death', 'Evade', 'Loose', 'Jog', 'Sprint', 'Jump',
  'TurnInPlace', 'TravelMode', 'Emote', 'AimOffset'];
const SOURCE_ORDER = ['unreal', 'paragon', 'motifect', 'kevin', 'mixamo', 'mixamolite'];

let sources = {};      // id -> label
let clips = [];        // {path, size, source, group, cat, name}
let visible = [];      // clips in display order, for ↑↓
let current = null;
let picks = [];
let lists = [];        // shortlists: {name, title, note, clips: [{path, note}]}
const params = new URLSearchParams(location.search);

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function parseIndex(files) {
  return files.map(({ path, size }) => {
    const [source, ...parts] = path.split('/');
    const name = parts[parts.length - 1].replace(/\.(fbx|json\.gz)$/i, '');
    const dirs = parts.slice(0, -1);
    let group, cat;
    if (source === 'paragon') {
      group = cap(dirs[0].replace(/manny$/i, ''));
      cat = dirs[1] ? (PARAGON_CATS[dirs[1].toLowerCase()] || dirs[1]) : 'Loose';
    } else if (source === 'unreal') {   // /Game paths: the animation library by its own folders, the rest by area
      if (dirs[0] === 'Combat' && dirs[1] === 'AnimLibrary') { group = dirs[2] || 'AnimLibrary'; cat = dirs.slice(3).join('/') || 'Loose'; }
      else if (dirs[0] === 'Characters') { group = 'Template mannequin'; cat = dirs.slice(3).join('/') || 'Loose'; }
      else { group = dirs[0]; cat = dirs.slice(1).join('/') || 'Loose'; }
    } else if (source === 'kevin') {
      group = dirs[0] || 'All';
      cat = dirs.length > 1 ? dirs[dirs.length - 1] : 'Loose';
    } else {
      group = dirs[0] || 'All';
      cat = dirs.length > 1 ? dirs.slice(1).join('/') : 'Loose';
    }
    return { path, size, source, group, cat, name };
  });
}

const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

function clipEl(c, flat, note) {
  const d = document.createElement('div');
  d.className = 'clip' + (isPicked(c.path) ? ' picked' : '') + (current && current.path === c.path ? ' sel' : '');
  d.dataset.path = c.path;
  if (flat) d.innerHTML = `<span class="h">${esc(c.group)} · ${esc(c.cat)} · </span>${esc(c.name)}`;
  else d.textContent = c.name;
  if (note) { d.classList.add('noted'); d.innerHTML += `<div class="note">${esc(note)}</div>`; }
  d.title = `${sources[c.source]} / ${c.path.slice(c.source.length + 1)}`;
  d.onclick = () => loadClip(c);
  return d;
}

// a collapsible tree node whose children are built on first open
function node(cls, label, count, fill) {
  const el = document.createElement('div');
  el.className = cls;
  el.innerHTML = `<div class="label">${label}<span class="n">${count}</span></div>`;
  const body = document.createElement('div');
  body.hidden = true;
  el.appendChild(body);
  el.firstChild.onclick = () => {
    if (!body.childElementCount) fill(body);
    body.hidden = !body.hidden;
    el.classList.toggle('open', !body.hidden);
    collectVisible();
  };
  return el;
}

const groupBy = (list, key) => list.reduce((m, c) => (m.get(c[key]) || m.set(c[key], []).get(c[key])).push(c) && m, new Map());
const catSort = (a, b) => (CAT_ORDER.indexOf(a) + 99) % 99 - (CAT_ORDER.indexOf(b) + 99) % 99 || a.localeCompare(b);

function renderTree() {
  const q = $('search').value.trim().toLowerCase();
  const tree = $('tree');
  tree.innerHTML = '';
  visible = [];
  if (q) {
    const words = q.split(/\s+/);
    const hits = clips.filter((c) => words.every((w) => `${sources[c.source]} ${c.group} ${c.cat} ${c.name}`.toLowerCase().includes(w)));
    tree.className = 'flat';
    hits.slice(0, 600).forEach((c) => { tree.appendChild(clipEl(c, true)); visible.push(c); });
    $('count').textContent = `${hits.length} of ${clips.length} clips` + (hits.length > 600 ? ' (first 600 shown)' : '');
    return;
  }
  tree.className = '';
  $('count').textContent = `${clips.length} clips in ${Object.keys(sources).length} sources`;
  const byPath = new Map(clips.map((c) => [c.path, c]));
  lists.forEach((l) => {
    const el = node('src list', '★ ' + esc(l.title), l.clips.length, (body) => {
      if (l.note) body.insertAdjacentHTML('beforeend', `<div class="listnote">${esc(l.note)}</div>`);
      l.clips.forEach((e) => {
        const c = byPath.get(e.path);
        if (c) body.appendChild(clipEl(c, true, e.note));
        else body.insertAdjacentHTML('beforeend', `<div class="clip missing" title="not in the index">${esc(e.path)}</div>`);
      });
    });
    el.dataset.list = l.name;
    tree.appendChild(el);
  });
  const bySource = groupBy(clips, 'source');
  [...bySource.keys()].sort((a, b) => SOURCE_ORDER.indexOf(a) - SOURCE_ORDER.indexOf(b)).forEach((sid) => {
    const list = bySource.get(sid);
    tree.appendChild(node('src', sources[sid], list.length, (body) => {
      const byGroup = groupBy(list, 'group');
      [...byGroup.keys()].sort((a, b) => a.localeCompare(b)).forEach((g) => {
        const glist = byGroup.get(g);
        const byCat = groupBy(glist, 'cat');
        const fillCats = (gbody) => [...byCat.keys()].sort(catSort).forEach((cat) => {
          gbody.appendChild(node('cat', cat, byCat.get(cat).length, (cbody) => byCat.get(cat).forEach((c) => cbody.appendChild(clipEl(c)))));
        });
        // a single group or a group with one category skips a level
        if (byGroup.size === 1 && byCat.size === 1) glist.forEach((c) => body.appendChild(clipEl(c)));
        else if (byGroup.size === 1) fillCats(body);
        else if (byCat.size === 1) body.appendChild(node('hero', g, glist.length, (gb) => glist.forEach((c) => gb.appendChild(clipEl(c)))));
        else body.appendChild(node('hero', g, glist.length, fillCats));
      });
    }));
  });
}

function collectVisible() {
  const byPath = new Map(clips.map((c) => [c.path, c]));
  visible = [...$('tree').querySelectorAll('.clip')].filter((el) => el.offsetParent !== null).map((el) => byPath.get(el.dataset.path));
}

function markSelected() {
  document.querySelectorAll('.clip').forEach((el) => {
    el.classList.toggle('sel', !!current && el.dataset.path === current.path);
    el.classList.toggle('picked', isPicked(el.dataset.path));
  });
  const sel = document.querySelector('.clip.sel');
  if (sel) sel.scrollIntoView({ block: 'nearest' });
}

// ---------- three.js scene ----------
const view = $('view');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
view.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1b1d20);
scene.fog = new THREE.Fog(0x1b1d20, 900, 2600);
const camera = new THREE.PerspectiveCamera(40, 1, 1, 10000);
camera.position.set(340, 195, 430);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 105, 0);
controls.enableDamping = true;

scene.add(new THREE.HemisphereLight(0xcfd6e0, 0x2a2622, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(200, 400, 250);
scene.add(sun);
scene.add(new THREE.GridHelper(2000, 40, 0x4a4f57, 0x2c3036));   // 50 cm cells
const axisMark = new THREE.Mesh(new THREE.RingGeometry(14, 16, 32), new THREE.MeshBasicMaterial({ color: 0x4a4f57 }));
axisMark.rotation.x = -Math.PI / 2;
axisMark.position.y = 0.2;
scene.add(axisMark);

function resize() {
  const w = view.clientWidth, h = view.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / Math.max(h, 1);
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(view);

// ---------- capsule figure ----------
// Bones are matched on a normalised name (no rig prefix, no separators, lower case) so Manny (pelvis, upperarm_l),
// Mixamo (mixamorig:LeftArm), Kevin Iglesias (B-upperArm.L) and Motifect (LeftArm) all draw.
const MANNY = /^(pelvis|spine_0\d|neck_0\d|head|clavicle_[lr]|upperarm_[lr]|lowerarm_[lr]|hand_[lr]|thigh_[lr]|calf_[lr]|foot_[lr]|ball_[lr]|(thumb|index|middle|ring|pinky)_(0[1-3]|metacarpal)_[lr])$/;
const norm = (name) => name.replace(/^(mixamorig\d*|b-)/i, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
const SKIP = /(end$|nub$|proxy|eye|jaw|tongue|twist|corrective|^ik|^root$|^rig$|^armature|stickman|weapon|prop$|interaction|centerofmass|ctrl|helper)/;
function sideOf(name) {
  if (/[a-z0-9]L$/.test(name)) return 'l';   // Kevin's B-hand.L once its dot is sanitised away
  if (/[a-z0-9]R$/.test(name)) return 'r';
  if (/(^|[^a-z])(l|left)([^a-z]|$)|left|_l$|\.l$/i.test(name) && !/right/i.test(name)) return 'l';
  if (/(^|[^a-z])(r|right)([^a-z]|$)|right|_r$|\.r$/i.test(name)) return 'r';
  return 'c';
}
function radiusFor(n) {
  if (/finger|thumb|index|middle|ring|pinky|metacarpal/.test(n)) return 1.1;
  if (/hips|pelvis/.test(n)) return 11;
  if (/spine|chest|torso/.test(n)) return 12;
  if (/neck/.test(n)) return 5;
  if (/clavicle|shoulder/.test(n)) return 5;
  if (/forearm|lowerarm/.test(n)) return 4.5;
  if (/upperarm|arm/.test(n)) return 5.5;
  if (/hand|wrist/.test(n)) return 3.5;
  if (/thigh|upleg|upperleg/.test(n)) return 7.5;
  if (/calf|shin|lowerleg|leg|knee/.test(n)) return 6;
  if (/foot|ankle/.test(n)) return 4.5;
  if (/toe|ball/.test(n)) return 3.5;
  return 3;
}
const COLORS = { l: 0x5b8fd6, r: 0xd6835b, c: 0xb9b4aa };
const unitCyl = new THREE.CylinderGeometry(1, 1, 1, 12, 1);
const unitSph = new THREE.SphereGeometry(1, 16, 12);

class Figure {
  constructor(model) {
    this.root = new THREE.Group();
    this.parts = [];
    this.mats = { l: new THREE.MeshStandardMaterial({ roughness: 0.7 }), r: new THREE.MeshStandardMaterial({ roughness: 0.7 }),
      c: new THREE.MeshStandardMaterial({ color: COLORS.c, roughness: 0.7 }) };
    const bones = {}, byNorm = {};
    model.traverse((o) => { if (o.name && !o.isMesh) { bones[o.name] = bones[o.name] || o; byNorm[norm(o.name)] = byNorm[norm(o.name)] || o; } });
    this.bones = bones;
    const manny = !!bones.pelvis && !!bones.spine_01;
    const draws = (o) => (manny ? MANNY.test(o.name) : !!o.name && !o.isMesh && !SKIP.test(norm(o.name)) && o !== model);
    model.traverse((o) => {
      if (o.isMesh || !draws(o)) return;
      let p = o.parent;
      while (p && !draws(p)) p = p.parent;
      if (!p) return;
      const r = Math.min(radiusFor(norm(o.name)), radiusFor(norm(p.name)));
      const side = sideOf(o.name);
      const seg = new THREE.Mesh(unitCyl, this.mats[side]);
      const joint = new THREE.Mesh(unitSph, this.mats[side]);
      joint.scale.setScalar(r * 1.05);
      this.root.add(seg, joint);
      this.parts.push({ a: p, b: o, seg, joint, r });
    });
    const find = (re) => Object.values(bones).find((o) => !o.isMesh && re.test(norm(o.name)));
    this.headBone = bones.head || find(/^head$/);
    this.neckBone = bones.neck_01 || find(/^neck1?$/) || find(/^neck/);
    this.pelvisBone = bones.pelvis || find(/^(hips|pelvis)$/) || find(/hips|pelvis/);
    this.rootBone = bones.root || find(/^root$/) || this.pelvisBone;
    this.handR = bones.hand_r || find(/^(righthand|handr|rhand)$/);
    this.head = new THREE.Mesh(unitSph, this.mats.c);
    this.head.scale.set(10, 12, 10);
    this.root.add(this.head);
    // reference sword, roughly the player's one-handed sword; mounted only on Manny's weapon_r (measured axes)
    this.weapon = bones.weapon_r || null;
    this.sword = new THREE.Group();
    const steel = new THREE.MeshStandardMaterial({ color: 0xd0d4da, metalness: 0.8, roughness: 0.3 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x3a2e24, roughness: 0.8 });
    const blade = new THREE.Mesh(new THREE.BoxGeometry(7, 90, 1.5), steel);
    blade.position.y = 56;
    const guard = new THREE.Mesh(new THREE.BoxGeometry(22, 3, 3), dark);
    guard.position.y = 10;
    const grip = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 1.6, 20, 8), dark);
    this.tipLocal = new THREE.Vector3(0, 101, 0);
    this.sword.add(blade, guard, grip);
    // weapon_r axes (measured): -X runs along the fingers, +Z from little finger to index. Fist centre ~8 cm down
    // -X; the blade leaves the thumb side (+Z), edge toward the knuckles.
    this.sword.rotation.x = Math.PI / 2;
    this.sword.position.set(-8, 0, 0);
    this.swordHolder = new THREE.Group();
    this.swordHolder.matrixAutoUpdate = false;
    this.swordHolder.add(this.sword);
    this.root.add(this.swordHolder);
    this.setMirror(false);
  }
  setMirror(m) {   // blue stays the visible left side
    this.mats.l.color.setHex(m ? COLORS.r : COLORS.l);
    this.mats.r.color.setHex(m ? COLORS.l : COLORS.r);
  }
  update(showSword) {
    const a = new THREE.Vector3(), b = new THREE.Vector3(), dir = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    this.parts.forEach(({ a: pa, b: pb, seg, joint, r }) => {
      pa.getWorldPosition(a); pb.getWorldPosition(b);
      dir.subVectors(b, a);
      const len = dir.length();
      seg.visible = len > 0.5;
      seg.position.addVectors(a, b).multiplyScalar(0.5);
      seg.scale.set(r, len, r);
      if (len > 1e-4) seg.quaternion.setFromUnitVectors(up, dir.divideScalar(len));
      joint.position.copy(b);
    });
    if (this.headBone && this.neckBone) {
      this.headBone.getWorldPosition(a); this.neckBone.getWorldPosition(b);
      dir.subVectors(a, b).normalize();
      this.head.position.copy(a).addScaledVector(dir, 9);
      this.head.quaternion.setFromUnitVectors(up, dir);
    }
    // the bone's world matrix carries the mirror too, so the sword mirrors with the hand
    this.swordHolder.visible = !!(showSword && this.weapon);
    if (this.weapon) {
      this.weapon.updateWorldMatrix(true, false);
      this.swordHolder.matrix.copy(this.weapon.matrixWorld);
      this.swordHolder.matrixWorldNeedsUpdate = true;
    }
  }
  arcPoint(out, useSword) {
    if (useSword && this.weapon) {
      this.swordHolder.updateMatrixWorld(true);
      return out.copy(this.tipLocal).applyMatrix4(this.sword.matrixWorld);
    }
    return (this.handR || this.pelvisBone).getWorldPosition(out);
  }
}

// ---------- loading and playback ----------
const loader = new FBXLoader();
const cache = new Map();
let rig = null;   // {mirror, container, model, figure, mixer, clip, fps, base, rootRest, arc}
let time = 0, playing = true;

const fbxUrl = (p) => '/fbx/' + p.split('/').map(encodeURIComponent).join('/');

// an exported Unreal sequence: bones (parents first) with per-frame local transforms in FBX space, a constant track
// stored as one value; becomes the same kind of object tree + AnimationClip the FBX loader gives
function modelFromJson(d) {
  const model = new THREE.Group();
  const objs = {};
  const n = d.frames + 1;
  const duration = Math.max(d.duration, 1 / d.fps);
  const times = Array.from({ length: n }, (_, f) => Math.min(f / d.fps, duration));
  const tracks = [];
  for (const b of d.bones) {
    const o = new THREE.Object3D();
    o.name = THREE.PropertyBinding.sanitizeNodeName(b.name);
    objs[b.name] = o;
    (b.parent && objs[b.parent] ? objs[b.parent] : model).add(o);
    o.position.fromArray(b.p.slice(0, 3));
    o.quaternion.fromArray(b.q.slice(0, 4));
    o.scale.fromArray(b.s.slice(0, 3));
    if (b.p.length > 3) tracks.push(new THREE.VectorKeyframeTrack(`${o.name}.position`, times, b.p));
    if (b.q.length > 4) tracks.push(new THREE.QuaternionKeyframeTrack(`${o.name}.quaternion`, times, b.q));
    if (b.s.length > 3) tracks.push(new THREE.VectorKeyframeTrack(`${o.name}.scale`, times, b.s));
  }
  model.animations = [new THREE.AnimationClip(d.path || 'clip', duration, tracks)];
  model.userData.fps = d.fps;
  return model;
}

async function fetchFbx(path) {
  if (cache.has(path)) return cache.get(path);
  const res = await fetch(fbxUrl(path));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const model = /\.json\.gz$/i.test(path) ? modelFromJson(await res.json()) : loader.parse(await res.arrayBuffer(), '');
  if (cache.size > 24) cache.delete(cache.keys().next().value);
  cache.set(path, model);
  return model;
}

function longestClip(model) {
  return (model.animations || []).filter((c) => c.duration > 0).reduce((best, c) => (!best || c.duration > best.duration ? c : best), null);
}

function estimateFps(clip) {
  for (const t of clip.tracks) if (t.times.length > 2) {
    const dt = t.times[1] - t.times[0];
    if (dt > 0) return Math.round(1 / dt);
  }
  return 30;
}

// pose at time t: In place keeps the root over its first-frame spot by sliding the whole clip back, then the figure
function poseAt(t) {
  rig.mixer.setTime(t);
  rig.container.position.copy(rig.base);
  rig.mirror.updateMatrixWorld(true);
  if ($('inplace').checked) {
    const p = rig.figure.rootBone.getWorldPosition(new THREE.Vector3());
    const d = new THREE.Vector3(p.x - rig.rootRest.x, 0, p.z - rig.rootRest.z);
    rig.container.parent.worldToLocal(d.add(rig.container.parent.getWorldPosition(new THREE.Vector3())));
    rig.container.position.sub(d);
    rig.mirror.updateMatrixWorld(true);
  }
  rig.figure.update($('sword').checked);
}

function buildArc() {
  if (rig.arc) { scene.remove(rig.arc); rig.arc.geometry.dispose(); rig.arc = null; }
  if (!$('arc').checked) return;
  const n = Math.max(2, Math.min(400, Math.round(rig.clip.duration * 60)));
  const pts = [], v = new THREE.Vector3();
  for (let i = 0; i <= n; i++) {
    poseAt((rig.clip.duration * i) / n);
    pts.push(rig.figure.arcPoint(v, $('sword').checked).clone());
  }
  const geo = new THREE.BufferGeometry().setFromPoints(pts);
  const colors = [];
  pts.forEach((_, i) => { const c = new THREE.Color().setHSL(0.12 - 0.12 * (i / n), 0.8, 0.55); colors.push(c.r, c.g, c.b); });
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  rig.arc = new THREE.Line(geo, new THREE.LineBasicMaterial({ vertexColors: true }));
  scene.add(rig.arc);
  poseAt(time);
}

// reflect across the vertical plane through the root that the figure's left-right axis is normal to
function applyMirror() {
  const m = $('mirror').checked;
  rig.figure.setMirror(m);
  const M = rig.mirror.matrix.identity();
  if (m) {
    const n = rig.lateral, o = rig.rootRest;
    const R = new THREE.Matrix4().set(
      1 - 2 * n.x * n.x, -2 * n.x * n.y, -2 * n.x * n.z, 0,
      -2 * n.y * n.x, 1 - 2 * n.y * n.y, -2 * n.y * n.z, 0,
      -2 * n.z * n.x, -2 * n.z * n.y, 1 - 2 * n.z * n.z, 0, 0, 0, 0, 1);
    M.makeTranslation(o.x, o.y, o.z).multiply(R).multiply(new THREE.Matrix4().makeTranslation(-o.x, -o.y, -o.z));
  }
  rig.mirror.matrixWorldNeedsUpdate = true;
}

function status(msg) { $('status').textContent = msg || ''; }

async function loadClip(c) {
  if (!c) return;
  current = c;
  markSelected();
  $('clipName').textContent = c.name;
  $('clipMeta').textContent = `${sources[c.source]} · ${c.group} · loading…`;
  status('Loading…');
  let model;
  try { model = await fetchFbx(c.path); } catch (e) { status('Could not load: ' + e.message); return; }
  if (current !== c) return;
  const clip = longestClip(model);
  if (!clip) { status('No animation in this file'); $('clipMeta').textContent = `${sources[c.source]} · no animation`; return; }
  if (rig) { scene.remove(rig.mirror); if (rig.arc) scene.remove(rig.arc); scene.remove(rig.figure.root); rig.mixer.stopAllAction(); }

  const mirror = new THREE.Group();   // holds the reflection matrix (identity when Mirror is off)
  mirror.matrixAutoUpdate = false;
  const container = new THREE.Group();
  mirror.add(container);
  container.add(model);
  model.traverse((o) => { if (o.isMesh) o.visible = false; });   // draw the capsules, not the pack's own mesh
  scene.add(mirror);
  const mixer = new THREE.AnimationMixer(model);
  mixer.clipAction(clip).play();
  const figure = new Figure(model);
  scene.add(figure.root);
  rig = { mirror, container, model, figure, mixer, clip, fps: estimateFps(clip), base: new THREE.Vector3(), rootRest: new THREE.Vector3(), arc: null };
  if (!figure.headBone || !figure.pelvisBone) { status('Unknown skeleton: no head or hips bone'); return; }

  // Up axis: Unreal and Motifect files are Z-up, Mixamo and Kevin Y-up. Rotate so the head sits above the hips.
  mixer.setTime(0);
  mirror.updateMatrixWorld(true);
  const head = figure.headBone.getWorldPosition(new THREE.Vector3());
  const hips = figure.pelvisBone.getWorldPosition(new THREE.Vector3());
  const d = head.clone().sub(hips);
  const ax = ['x', 'y', 'z'].reduce((best, k) => (Math.abs(d[k]) > Math.abs(d[best]) ? k : best), 'y');
  if (ax === 'z') container.rotation.x = d.z > 0 ? -Math.PI / 2 : Math.PI / 2;
  else if (ax === 'x') container.rotation.z = d.x > 0 ? Math.PI / 2 : -Math.PI / 2;
  else if (d.y < 0) container.rotation.x = Math.PI;
  // Units: scale metres (or odd export scales) to centimetres by the head's height above the lowest bone
  mirror.updateMatrixWorld(true);
  let low = Infinity;
  const v = new THREE.Vector3();
  figure.parts.forEach(({ b }) => { low = Math.min(low, b.getWorldPosition(v).y); });
  const height = figure.headBone.getWorldPosition(v).y - low;
  const unit = height > 1 && height < 40 ? 100 : height > 1000 ? 0.01 : 1;
  container.scale.setScalar(unit);
  mirror.updateMatrixWorld(true);
  // stand on the grid, the root over the origin
  low = Infinity;
  figure.parts.forEach(({ b }) => { low = Math.min(low, b.getWorldPosition(v).y); });
  const r0 = figure.rootBone.getWorldPosition(new THREE.Vector3());
  rig.base.set(-r0.x, -low, -r0.z);
  container.position.copy(rig.base);
  mirror.updateMatrixWorld(true);
  rig.rootRest = figure.rootBone.getWorldPosition(new THREE.Vector3());
  // left-right axis from the hips' sides (thighs), else the shoulders, flattened
  const findSide = (s, re) => figure.parts.map((p) => p.b).find((b) => sideOf(b.name) === s && re.test(norm(b.name)));
  const L = findSide('l', /thigh|upleg|upperleg/) || findSide('l', /upperarm|arm/);
  const R = findSide('r', /thigh|upleg|upperleg/) || findSide('r', /upperarm|arm/);
  rig.lateral = L && R ? R.getWorldPosition(new THREE.Vector3()).sub(L.getWorldPosition(new THREE.Vector3())).setY(0).normalize() : new THREE.Vector3(1, 0, 0);
  applyMirror();

  time = 0;
  poseAt(0);
  const start = figure.pelvisBone.getWorldPosition(new THREE.Vector3());
  poseAt(clip.duration);
  const end = figure.pelvisBone.getWorldPosition(new THREE.Vector3());
  const travel = Math.hypot(end.x - start.x, end.z - start.z) / 100;
  poseAt(0);
  buildArc();
  frameFigure(true);
  const frames = Math.round(clip.duration * rig.fps);
  const skel = figure.weapon ? 'Manny skeleton' : 'other skeleton (no sword)';
  $('clipMeta').textContent = `${sources[c.source]} · ${c.group} · ${clip.duration.toFixed(2)} s · ${frames} frames @ ${rig.fps} fps · moves ${travel.toFixed(2)} m · ${skel}`;
  syncPickBtn();
  status('');
}

function frameFigure(keepAngle) {
  if (!rig) return;
  const p = rig.figure.pelvisBone.getWorldPosition(new THREE.Vector3());
  const offset = camera.position.clone().sub(controls.target);
  if (!keepAngle || offset.length() > 1500) offset.set(340, 90, 430);
  controls.target.set(p.x, 105, p.z);
  camera.position.copy(controls.target).add(offset);
}

let followPrev = null;
function follow() {
  if (!rig || !$('follow').checked) { followPrev = null; return; }
  const p = rig.figure.pelvisBone.getWorldPosition(new THREE.Vector3());
  p.y = 0;
  if (followPrev) {
    const d = p.clone().sub(followPrev);
    if (d.length() > 300) d.set(0, 0, 0);   // loop wrap: snap instead of sliding back
    controls.target.add(d);
    camera.position.add(d);
  }
  followPrev = p;
}

// ---------- picks ----------
const isPicked = (path) => picks.some((p) => p.path === path);
let saveTimer = null;
function savePicks() {
  $('picksToggle').textContent = `Picks (${picks.length})`;
  $('saveState').textContent = 'saving…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const r = await fetch('/api/picks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(picks) });
      $('saveState').textContent = r.ok ? 'saved' : 'save failed';
    } catch { $('saveState').textContent = 'save failed'; }
  }, 300);
}
function renderPicks() {
  const list = $('pickList');
  list.innerHTML = '';
  picks.forEach((p, i) => {
    const d = document.createElement('div');
    d.className = 'pk';
    d.innerHTML = `<div class="t"><span title="${p.path}">${p.group || p.hero} · ${p.name}${p.mirror ? ' (mirrored)' : ''}</span><span class="x" title="Remove">✕</span></div>`;
    const note = document.createElement('input');
    note.type = 'text';
    note.placeholder = 'note (e.g. heavy attack, swap for combo hit 3)';
    note.value = p.note || '';
    note.oninput = () => { p.note = note.value; savePicks(); };
    d.appendChild(note);
    d.querySelector('.t span').onclick = () => loadClip(clips.find((x) => x.path === p.path));
    d.querySelector('.x').onclick = () => { picks.splice(i, 1); renderPicks(); savePicks(); markSelected(); syncPickBtn(); };
    list.appendChild(d);
  });
  $('picksToggle').textContent = `Picks (${picks.length})`;
}
function syncPickBtn() {
  const on = current && isPicked(current.path);
  $('pickBtn').classList.toggle('on', !!on);
  $('pickBtn').textContent = on ? '★ Picked' : '☆ Pick';
}
function togglePick() {
  if (!current) return;
  const i = picks.findIndex((p) => p.path === current.path);
  if (i >= 0) picks.splice(i, 1);
  else picks.push({ path: current.path, source: sources[current.source], group: current.group, cat: current.cat,
    name: current.name, mirror: $('mirror').checked, note: '' });
  renderPicks(); savePicks(); markSelected(); syncPickBtn();
}

// ---------- UI wiring ----------
function setPlaying(v) { playing = v; $('playBtn').textContent = playing ? '❚❚' : '▶'; }
$('playBtn').onclick = () => setPlaying(!playing);
$('scrub').oninput = () => { if (!rig) return; setPlaying(false); time = ($('scrub').value / 1000) * rig.clip.duration; poseAt(time); };
$('search').oninput = renderTree;
$('pickBtn').onclick = togglePick;
$('picksToggle').onclick = () => { $('app').classList.toggle('nopicks'); resize(); };
$('copyBtn').onclick = async () => {
  const text = picks.map((p) => `${p.path}${p.mirror ? '  [mirrored]' : ''}${p.note ? '  # ' + p.note : ''}`).join('\n');
  try { await navigator.clipboard.writeText(text); $('saveState').textContent = 'copied'; } catch { $('saveState').textContent = 'copy blocked; list is in picks.json'; }
};
['inplace', 'sword', 'arc'].forEach((id) => { $(id).onchange = () => { if (rig) { poseAt(time); buildArc(); } }; });
$('mirror').onchange = () => {
  if (!rig) return;
  applyMirror(); poseAt(time); buildArc();
  const p = picks.find((x) => current && x.path === current.path);
  if (p) { p.mirror = $('mirror').checked; renderPicks(); savePicks(); }
};

function step(dir) {
  const i = visible.findIndex((c) => current && c.path === current.path);
  const next = visible[Math.min(visible.length - 1, Math.max(0, (i < 0 ? -1 : i) + dir))];
  if (next) loadClip(next);
}
addEventListener('keydown', (e) => {
  if (document.body.dataset.tab !== 'anim') return;   // the library tabs have their own keys
  if (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && e.target.type !== 'range') return;
  if (e.code === 'Space') { setPlaying(!playing); e.preventDefault(); }
  else if (e.key === 'ArrowDown') { step(1); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { step(-1); e.preventDefault(); }
  else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && rig) {
    setPlaying(false);
    time = Math.min(rig.clip.duration, Math.max(0, time + (e.key === 'ArrowRight' ? 1 : -1) / rig.fps));
    poseAt(time); e.preventDefault();
  }
  else if (e.key === 'p' || e.key === 'P') togglePick();
  else if (e.key === 'm' || e.key === 'M') { $('mirror').checked = !$('mirror').checked; $('mirror').onchange(); }
  else if (e.key === 'f' || e.key === 'F') frameFigure(false);
});

const clock = new THREE.Clock();
function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.1);
  if (rig && rig.figure.headBone) {
    if (playing) {
      time += dt * parseFloat($('speed').value);
      if (time > rig.clip.duration) time = 0;
      poseAt(time);
    }
    follow();
    $('scrub').value = Math.round((time / Math.max(rig.clip.duration, 1e-6)) * 1000);
    $('time').textContent = `${time.toFixed(2)} / ${rig.clip.duration.toFixed(2)} s · f${Math.round(time * rig.fps)}`;
  }
  if (document.body.dataset.tab !== 'anim') return;   // hidden behind a library tab
  controls.update();
  renderer.render(scene, camera);
}

// Clip data for Unreal (Scripts/anim/viewer_clips.py builds a sequence from it, no importer involved): every bone's
// local transform in the FBX's own space at each frame 0..N, plus the hierarchy. Saved by the server into
// Saved/ViewerClips/<file>.json.
async function exportClip(path, file) {
  const res = await fetch(fbxUrl(path));   // a fresh parse: the cached model may be posed by the mixer
  const model = loader.parse(await res.arrayBuffer(), '');
  const clip = longestClip(model);
  const fps = estimateFps(clip), n = Math.round(clip.duration * fps);
  const tracks = new Map(clip.tracks.map((t) => [t.name, t]));
  const bones = [];
  model.traverse((o) => {
    if (o === model.parent || o.isMesh || !o.name) return;
    const b = { name: o.name, parent: o.parent && o.parent !== model.parent ? o.parent.name : '', p: [], q: [], s: [] };
    for (const [key, def] of [['p', o.position.toArray()], ['q', o.quaternion.toArray()], ['s', o.scale.toArray()]]) {
      const t = tracks.get(`${o.name}.${{ p: 'position', q: 'quaternion', s: 'scale' }[key]}`);
      const it = t && t.createInterpolant();
      for (let f = 0; f <= n; f++) {
        const v = it ? Array.from(it.evaluate(Math.min(f / fps, clip.duration))) : def;
        if (key === 'q') { const l = Math.hypot(...v); v.forEach((x, i) => { v[i] = x / l; }); }
        b[key].push(...v.map((x) => +x.toFixed(6)));
      }
    }
    bones.push(b);
  });
  const body = JSON.stringify({ path, fps, frames: n, duration: clip.duration, bones });
  const r = await fetch('/api/clipdata?file=' + encodeURIComponent(file), { method: 'POST', body });
  return r.json();
}

async function init() {
  resize();
  tick();
  status('Reading clip list…');
  const [idx, saved, ls] = await Promise.all([fetch('/api/index').then((r) => r.json()),
    fetch('/api/picks').then((r) => r.json()), fetch('/api/lists').then((r) => r.json())]);
  sources = idx.sources;
  clips = parseIndex(idx.files);
  picks = Array.isArray(saved) ? saved : [];
  lists = Array.isArray(ls) ? ls.filter((l) => (l.tab || 'anim') === 'anim') : [];   // the rest belong to library tabs
  if (params.get('q')) $('search').value = params.get('q');
  renderTree();
  renderPicks();
  status('');
  // ?list=<name>: that shortlist opened, its first clip playing; ?clip=<path>: that clip
  const want = params.get('list');
  const el = want && [...document.querySelectorAll('#tree .list')].find((x) => x.dataset.list === want);
  if (el) { el.firstChild.click(); const first = el.querySelector('.clip:not(.missing)'); if (first) first.click(); }
  else if (params.get('clip')) loadClip(clips.find((c) => c.path === params.get('clip')));
  window.__viewer = { loadPath: (p) => loadClip(clips.find((c) => c.path === p)), get rig() { return rig; }, THREE, exportClip };
}
init();
