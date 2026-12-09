#!/usr/bin/env node
// Prépare la moto, la trottinette et la F1 du jeu à partir des GLB Sketchfab (CC BY 4.0, voir les crédits d'index.html).
// Usage : node tools/preparer_vehicules.js moto|trottinette|f1 source.glb sortie.glb [photo.bmp]
//   (f1 : « Formula 1 » de RED2000, sans texture. Trajet à part, `prepareF1` : voiture à quatre roues `wheel_fl|fr|rl|rr` (l = x > 0),
//    longueur 5 m, carrosserie grise = « paint », filets cyan et reste en matériaux sombres, aucun maillage jeté.)
//   (moto : photo.bmp = la texture de couleur du châssis, convertie par `sips -s format bmp`, nécessaire pour la classer)
// Ce que ça fait, sans dépendance :
//  - fige les transformations des nœuds dans les sommets, met le véhicule à l'échelle du jeu, sol à y=0, avant vers +z ;
//  - jette ce qui est caché (maillage intérieur invisible de l'extérieur, vu par plusieurs dizaines de directions) ;
//  - REMPLACE TOUTES LES TEXTURES par des matériaux unis : c'est ce qui fait disparaître les logos et inscriptions de marque.
//    Le carénage rouge de la moto devient le matériau « paint » (repeint à la couleur du joueur par le jeu) ;
//  - sépare les roues en nœuds `wheel_f` / `wheel_r` centrés sur leur axe (ils tournent dans le jeu) ;
//  - la vitre devient un matériau « glass » à alpha simple (plus de KHR_materials_transmission, qui coûte une passe de rendu).
// dette: moto à 46 000 triangles (une voiture en a ≈ 6 000), ni décimation ni LOD | reprise: si la fluidité chute avec 4 motos ou plus en course
// Étape suivante, à lancer sur la sortie : node tools/compresser_modeles.js sortie.glb
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// Les noms ci-dessous sont ceux des maillages du fichier source.
// Garde-boue : les triangles de peinture à moins de SHELL[1] rayons du moyeu, un peu au-dessous de l'essieu au plus bas, à moins de SHELL_HALF_WIDTH du plan de la roue.
const SHELL = [0.97, 1.5]; // en multiples du rayon du pneu (le dessous de la coque épargne le pneu, le dessus épargne le carénage)
const SHELL_HALF_WIDTH = 0.18; // m

const CONFIG = {
  moto: {
    scale: 1, // la moto source fait déjà 2,06 m
    lift: 0.07, // le bas des pneus à 7 cm au-dessus de l'origine : le décalage de profondeur de la route (polygonOffset) en mange sinon quelques centimètres
    dropKickstand: true, // la béquille latérale est dépliée sur le modèle : un petit composant du châssis qui touche le sol
    drop: ['Chain', 'floor'],
    wheelMeshes: ['rims_Rim_0', 'tyres_Tyre_0', 'brakes_brake_0'],
    wheelCylinderTest: false,
    materialOf: (name) => ({ rims_Rim_0: 'rim', tyres_Tyre_0: 'tire', brakes_brake_0: 'metal', MIRRORS_Mirrors_0: 'dark', EXHAUST_Exhaust_0: 'metal', GLASS_Glass_0: 'glass', grips_Grips_0: 'dark' })[name],
    classified: 'CHASSIS_Bike_0',
    handlebar: { grips: 'grips_Grips_0', skip: ['MIRRORS_Mirrors_0', 'GLASS_Glass_0'], box: [-0.45, 0.45, 0.72, 1.06, 0.3, 0.6] }, // [x0, x1, y0, y1, z0, z1] : les pièces connexes entièrement dans cette boîte tournent avec les poignées
  },
  trottinette: {
    scale: 1.106, // 1,2 m de long et de haut à l'origine -> 1,33 m de long, guidon à 1,39 m : agrandie de 14 % pour ne pas sembler jouet à côté d'un pilote de 1,92 m (Xiaomi réelle : 1,08 x 1,14 m)
    lift: 0.07,
    dropBox: [0.0684, 0.131, -0.285, -0.228, 0.161], // [x0, x1, z0, z1, ymax] : la petite béquille sous l'arrière du plateau, soudée au maillage du cadre (pas un composant à part)
    drop: ['Xiaomi_0'], // la pastille du logo
    wheelMeshes: ['Black_0', 'Metallic_0'], // pneus et disque du moteur-roue
    wheelCylinderTest: true, // + les composants connexes d'autres maillages entièrement dans le disque d'une roue
    materialOf: (name) => (name.endsWith('Dakgrey_0') ? 'paint' : name.endsWith('Black_0') ? 'tire' : name.endsWith('Metallic_0') ? 'metal' : name.endsWith('Red_0') ? 'red' : name.endsWith('Red Light_0') ? 'red' : name.endsWith('Light White_0') ? 'light' : name.endsWith('Reflector_0') ? 'light' : name.endsWith('Grey_0') ? 'dark' : 'dark'),
  },
};

const MATERIALS = {
  paint: { name: 'paint', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0.3, roughnessFactor: 0.4 } },
  dark: { name: 'dark', pbrMetallicRoughness: { baseColorFactor: [0.03, 0.03, 0.035, 1], metallicFactor: 0.4, roughnessFactor: 0.5 } },
  metal: { name: 'metal', pbrMetallicRoughness: { baseColorFactor: [0.45, 0.46, 0.48, 1], metallicFactor: 0.9, roughnessFactor: 0.35 } },
  light: { name: 'light', pbrMetallicRoughness: { baseColorFactor: [0.75, 0.75, 0.75, 1], metallicFactor: 0, roughnessFactor: 0.5 } },
  red: { name: 'red', pbrMetallicRoughness: { baseColorFactor: [0.7, 0.02, 0.02, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
  tire: { name: 'tire', pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1], metallicFactor: 0, roughnessFactor: 0.95 } },
  rim: { name: 'rim', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.6, 0.62, 1], metallicFactor: 1, roughnessFactor: 0.25 } },
  glass: { name: 'glass', alphaMode: 'BLEND', doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0, 0, 0, 0.55], metallicFactor: 0, roughnessFactor: 0.05 } },
};

// ---------- lecture du GLB source : sommets déjà dans le repère du monde ----------
function loadWorld(file, { Matrix4, Vector3 }) {
  const b = fs.readFileSync(file);
  const jl = b.readUInt32LE(12);
  const j = JSON.parse(b.toString('utf8', 20, 20 + jl));
  const bin = b.subarray(20 + jl + 8);
  const read = (acc) => {
    const a = j.accessors[acc];
    const bv = j.bufferViews[a.bufferView];
    const n = { SCALAR: 1, VEC2: 2, VEC3: 3 }[a.type];
    const T = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array }[a.componentType];
    const stride = bv.byteStride || n * T.BYTES_PER_ELEMENT;
    const out = new T(a.count * n);
    const dv = new DataView(bin.buffer, bin.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0));
    const get = { 5126: 'getFloat32', 5125: 'getUint32', 5123: 'getUint16' }[a.componentType];
    for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) out[i * n + k] = dv[get](i * stride + k * T.BYTES_PER_ELEMENT, true);
    return out;
  };
  const meshes = [];
  const walk = (n, parent) => {
    const nd = j.nodes[n];
    const m = parent.clone().multiply(nd.matrix ? new Matrix4().fromArray(nd.matrix) : new Matrix4());
    if (nd.mesh != null) {
      const prim = j.meshes[nd.mesh].primitives[0];
      const pos = read(prim.attributes.POSITION);
      const nor = read(prim.attributes.NORMAL);
      const uv = prim.attributes.TEXCOORD_0 != null ? read(prim.attributes.TEXCOORD_0) : null;
      const v = new Vector3();
      for (let i = 0; i < pos.length; i += 3) pos.set(v.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(m).toArray(), i);
      const rot = new Matrix4().extractRotation(m);
      for (let i = 0; i < nor.length; i += 3) nor.set(v.set(nor[i], nor[i + 1], nor[i + 2]).applyMatrix4(rot).normalize().toArray(), i);
      meshes.push({ name: nd.name, pos, nor, uv, index: read(prim.indices) });
    }
    (nd.children || []).forEach((c) => walk(c, m));
  };
  j.scenes[0].nodes.forEach((n) => walk(n, new Matrix4()));
  return meshes;
}

// ---------- texture du châssis de la moto : BMP 24 ou 32 bits ----------
function readBmp(file) {
  const b = fs.readFileSync(file);
  const off = b.readUInt32LE(10), w = b.readInt32LE(18), signedH = b.readInt32LE(22), bpp = b.readUInt16LE(28);
  const h = Math.abs(signedH), topDown = signedH < 0; // sips écrit ses BMP de haut en bas (hauteur négative)
  const row = (w * (bpp / 8) + 3) & ~3;
  return { at: (u, v) => {
    const x = Math.min(w - 1, Math.floor(((u % 1) + 1) % 1 * w)), y = Math.min(h - 1, Math.floor(((v % 1) + 1) % 1 * h)); // glTF : v=0 en haut
    const o = off + (topDown ? y : h - 1 - y) * row + x * (bpp / 8);
    return [b[o + 2], b[o + 1], b[o]];
  } };
}
// rouge -> carénage peint par le jeu ; sinon sombre / métal / clair selon la luminance
function classOfColor([r, g, b]) {
  if (r > 110 && r > 1.8 * g && r > 1.8 * b) return 'paint';
  const l = 0.3 * r + 0.59 * g + 0.11 * b;
  return l < 60 ? 'dark' : l < 165 ? 'metal' : 'light';
}

// ---------- visibilité : un triangle jamais vu de l'extérieur est jeté ----------
function visibleTriangles(tris, size = 1100, directions = 48) {
  // tris : { a:[x,y,z], b, c } ; rendu orthographique d'identifiants, profondeur la plus proche gagne
  const seen = new Uint8Array(tris.length);
  let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const t of tris) for (const p of [t.a, t.b, t.c]) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  const centre = lo.map((x, k) => (x + hi[k]) / 2);
  const radius = Math.hypot(...lo.map((x, k) => hi[k] - x)) / 2;
  const sc = (size - 4) / (2 * radius);
  const id = new Int32Array(size * size);
  const zb = new Float32Array(size * size);
  for (let d = 0; d < directions; d++) {
    const y = 1 - (2 * (d + 0.5)) / directions, rr = Math.sqrt(1 - y * y), phi = d * 2.399963;
    const f = [Math.cos(phi) * rr, y, Math.sin(phi) * rr]; // direction vers le spectateur
    const up = Math.abs(f[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
    const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    const norm = (p) => { const l = Math.hypot(...p); return p.map((x) => x / l); };
    const ex = norm(cross(up, f)), ey = cross(f, ex);
    const proj = (p) => { const q = [p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]]; return [size / 2 + (q[0] * ex[0] + q[1] * ex[1] + q[2] * ex[2]) * sc, size / 2 - (q[0] * ey[0] + q[1] * ey[1] + q[2] * ey[2]) * sc, q[0] * f[0] + q[1] * f[1] + q[2] * f[2]]; };
    id.fill(-1); zb.fill(-1e9);
    tris.forEach((t, ti) => {
      const A = proj(t.a), B = proj(t.b), C = proj(t.c);
      const den = (B[1] - C[1]) * (A[0] - C[0]) + (C[0] - B[0]) * (A[1] - C[1]);
      if (Math.abs(den) < 1e-9) return;
      const x0 = Math.max(0, Math.floor(Math.min(A[0], B[0], C[0]))), x1 = Math.min(size - 1, Math.ceil(Math.max(A[0], B[0], C[0])));
      const y0 = Math.max(0, Math.floor(Math.min(A[1], B[1], C[1]))), y1 = Math.min(size - 1, Math.ceil(Math.max(A[1], B[1], C[1])));
      for (let py = y0; py <= y1; py++) for (let px = x0; px <= x1; px++) {
        const l1 = ((B[1] - C[1]) * (px + 0.5 - C[0]) + (C[0] - B[0]) * (py + 0.5 - C[1])) / den;
        const l2 = ((C[1] - A[1]) * (px + 0.5 - C[0]) + (A[0] - C[0]) * (py + 0.5 - C[1])) / den;
        const l3 = 1 - l1 - l2;
        if (l1 < 0 || l2 < 0 || l3 < 0) continue;
        const z = l1 * A[2] + l2 * B[2] + l3 * C[2];
        const o = py * size + px;
        if (z > zb[o]) { zb[o] = z; id[o] = ti; }
      }
    });
    for (let o = 0; o < id.length; o++) if (id[o] >= 0) seen[id[o]] = 1;
  }
  return seen;
}

// ---------- composants connexes (par position soudée) ----------
function components(tris) {
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const key = (p) => `${Math.round(p[0] * 2000)},${Math.round(p[1] * 2000)},${Math.round(p[2] * 2000)}`;
  for (const t of tris) for (const p of [t.a, t.b, t.c]) if (!parent.has(key(p))) parent.set(key(p), key(p));
  for (const t of tris) { const r = find(key(t.a)); parent.set(find(key(t.b)), r); parent.set(find(key(t.c)), r); }
  return tris.map((t) => find(key(t.a)));
}

// Redresse le guidon : la moto source est garée, guidon braqué. Les pièces connexes (poignées, tubes, leviers) entièrement dans la boîte tournent d'un bloc
// autour du milieu des poignées, pour que poignée droite -> poignée gauche devienne parallèle à +x, puis recentrés sur x = 0 : le guidon braqué pivotait autour de l'axe de direction,
// qui est à x = 0, et décalait son milieu. Les rétroviseurs, la vitre et le carénage ne bougent pas.
function straightenHandlebar(tris, cfg) {
  const mid = (list) => [0, 1, 2].map((k) => { const v = list.flatMap((t) => [t.a[k], t.b[k], t.c[k]]); return (Math.min(...v) + Math.max(...v)) / 2; });
  const grips = tris.filter((t) => t.mesh === cfg.grips);
  const left = mid(grips.filter((t) => t.a[0] > 0)), right = mid(grips.filter((t) => t.a[0] <= 0));
  const v = left.map((x, i) => x - right[i]);
  const length = Math.hypot(...v);
  const axis = v.map((x) => x / length);
  const angle = Math.acos(Math.min(1, axis[0]));
  const centre = left.map((x, i) => (x + right[i]) / 2);
  console.log('guidon : poignées', left.map((x) => +x.toFixed(3)), right.map((x) => +x.toFixed(3)), `écart ${((angle * 180) / Math.PI).toFixed(2)}°`);
  if (angle < 0.01) return;
  const [x0, x1, y0, y1, z0, z1] = cfg.box;
  const comp = components(tris.filter((t) => !cfg.skip.includes(t.mesh)));
  const candidates = tris.filter((t) => !cfg.skip.includes(t.mesh));
  const inside = (t) => t.mesh === cfg.grips || [t.a, t.b, t.c].every((p) => p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1 && p[2] >= z0 && p[2] <= z1);
  const outside = new Set(candidates.flatMap((t, i) => (inside(t) ? [] : [comp[i]])));
  const moved = candidates.filter((t, i) => t.part === 'body' && !outside.has(comp[i]));
  // rotation de Rodrigues autour de k = axis x +x, de l'angle `angle`
  const k = [0, axis[2], -axis[1]].map((x) => x / Math.hypot(axis[1], axis[2]));
  const sin = Math.sin(angle), cos = axis[0];
  const turn = (u) => {
    const dot = k[0] * u[0] + k[1] * u[1] + k[2] * u[2];
    const cross = [k[1] * u[2] - k[2] * u[1], k[2] * u[0] - k[0] * u[2], k[0] * u[1] - k[1] * u[0]];
    return [0, 1, 2].map((i) => u[i] * cos + cross[i] * sin + k[i] * dot * (1 - cos));
  };
  for (const t of moved) {
    for (const key of ['a', 'b', 'c']) t[key] = turn(t[key].map((x, i) => x - centre[i])).map((x, i) => (i === 0 ? x - centre[0] : x) + centre[i]);
    t.n = t.n.map(turn);
  }
  console.log('guidon redressé :', moved.length, 'triangles déplacés');
  const movedSet = new Set(moved);
  if (process.env.DEBUG_GUIDON) fs.writeFileSync(process.env.DEBUG_GUIDON, JSON.stringify(tris.map((t) => [t.a, t.b, t.c, movedSet.has(t) ? 1 : 0, t.mesh, t.material])));
}

// ---------- écriture ----------
function buildPrimitive(tris, material) {
  const vertices = new Map(); const pos = []; const nor = []; const index = [];
  for (const t of tris) for (let k = 0; k < 3; k++) {
    const p = [t.a, t.b, t.c][k], n = t.n[k];
    const key = `${Math.round(p[0] * 2000)},${Math.round(p[1] * 2000)},${Math.round(p[2] * 2000)},${Math.round(n[0] * 24)},${Math.round(n[1] * 24)},${Math.round(n[2] * 24)}`;
    if (!vertices.has(key)) { vertices.set(key, pos.length / 3); pos.push(...p); nor.push(...n); }
    index.push(vertices.get(key));
  }
  return { material, pos: new Float32Array(pos), nor: new Float32Array(nor), index: index.length / 3 > 0 && pos.length / 3 < 65536 ? new Uint16Array(index) : new Uint32Array(index) };
}

function writeGlb(file, nodesSpec) {
  const json = { asset: { version: '2.0', generator: 'tools/preparer_vehicules.js' }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: [], accessors: [], bufferViews: [], buffers: [] };
  const matIndex = {};
  const chunks = []; let length = 0;
  const addView = (arr, target) => {
    const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = (4 - (buf.length % 4)) % 4;
    json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: buf.length, target });
    chunks.push(buf, Buffer.alloc(pad)); length += buf.length + pad;
    return json.bufferViews.length - 1;
  };
  const addAccessor = (arr, type, componentType, target, minmax) => {
    json.accessors.push({ bufferView: addView(arr, target), componentType, count: arr.length / { SCALAR: 1, VEC3: 3 }[type], type, ...minmax });
    return json.accessors.length - 1;
  };
  for (const spec of nodesSpec) {
    const prims = spec.primitives.map((p) => {
      if (!(p.material in matIndex)) { matIndex[p.material] = json.materials.length; json.materials.push(MATERIALS[p.material]); }
      const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
      for (let i = 0; i < p.pos.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p.pos[i + k]); hi[k] = Math.max(hi[k], p.pos[i + k]); }
      return {
        attributes: { POSITION: addAccessor(p.pos, 'VEC3', 5126, 34962, { min: lo, max: hi }), NORMAL: addAccessor(p.nor, 'VEC3', 5126, 34962) },
        indices: addAccessor(p.index, 'SCALAR', p.index instanceof Uint16Array ? 5123 : 5125, 34963),
        material: matIndex[p.material],
      };
    });
    json.meshes.push({ name: spec.name, primitives: prims });
    json.nodes.push({ name: spec.name, mesh: json.meshes.length - 1, ...(spec.translation ? { translation: spec.translation } : {}) });
    json.scenes[0].nodes.push(json.nodes.length - 1);
  }
  json.buffers.push({ byteLength: length });
  const bin = Buffer.concat(chunks);
  let js = Buffer.from(JSON.stringify(json)); js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12); head.write('glTF'); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  const c1 = Buffer.alloc(8); c1.writeUInt32LE(js.length, 0); c1.write('JSON', 4);
  const c2 = Buffer.alloc(8); c2.writeUInt32LE(bin.length, 0); c2.write('BIN\0', 4);
  fs.writeFileSync(file, Buffer.concat([head, c1, js, c2, bin]));
  return json;
}

// ---------- F1 : quatre roues nommées d'après leur maillage source (Wheel1..4_*), carrosserie = BrightGrey ----------
const F1 = {
  length: 4.2, // m (la rallye en fait 4,2)
  lift: 0.07, // le bas des pneus à 7 cm de l'origine : le décalage de profondeur de la route en mange sinon quelques centimètres (comme moto)
  materialOf: (name) => (name.endsWith('BrightGrey_0') ? 'paint' : name.endsWith('Wheels_0') ? 'tire' : name.endsWith('Tires_0') ? 'rim' : 'dark'),
};
function prepareF1(meshes, out) {
  let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const m of meshes) for (let i = 0; i < m.pos.length; i++) { lo[i % 3] = Math.min(lo[i % 3], m.pos[i]); hi[i % 3] = Math.max(hi[i % 3], m.pos[i]); }
  const scale = F1.length / (hi[2] - lo[2]);
  const wheelOf = (m) => /^Wheel(\d)_/.exec(m.name)?.[1];
  // centre de chaque roue : milieu de la boîte de son pneu ; l'échelle et le sol sont pris sur la boîte entière, x recentré sur le milieu des roues
  const centre = {};
  for (const m of meshes.filter((m) => wheelOf(m) && m.name.endsWith('Tires_0'))) {
    const l = [1e9, 1e9, 1e9], h = [-1e9, -1e9, -1e9];
    for (let i = 0; i < m.pos.length; i++) { l[i % 3] = Math.min(l[i % 3], m.pos[i]); h[i % 3] = Math.max(h[i % 3], m.pos[i]); }
    centre[wheelOf(m)] = l.map((x, k) => ((x + h[k]) / 2) * scale);
  }
  if (Object.keys(centre).length !== 4) throw new Error('F1 : quatre roues Wheel1..4 attendues');
  const midX = Object.values(centre).reduce((a, c) => a + c[0], 0) / 4;
  const shift = [-midX, -lo[1] * scale + F1.lift, -((lo[2] + hi[2]) / 2) * scale];
  const names = {}; // numéro source -> nom de nœud
  const zs = Object.values(centre).map((c) => c[2]); const midZ = (Math.min(...zs) + Math.max(...zs)) / 2;
  for (const [n, c] of Object.entries(centre)) { names[n] = `wheel_${c[2] > midZ ? 'f' : 'r'}${c[0] > midX ? 'l' : 'r'}`; for (let k = 0; k < 3; k++) c[k] += shift[k]; }
  const specs = [{ name: 'body', primitives: [] }, ...Object.entries(names).map(([n, name]) => ({ name, translation: centre[n].map((x) => +x.toFixed(4)), primitives: [], source: n }))];
  const byNode = (spec) => meshes.filter((m) => (spec.source ? wheelOf(m) === spec.source : !wheelOf(m)));
  for (const spec of specs) {
    const origin = spec.source ? centre[spec.source] : [0, 0, 0];
    const trisByMat = {};
    for (const m of byNode(spec)) {
      const material = F1.materialOf(m.name);
      for (let t = 0; t < m.index.length; t += 3) {
        const ids = [m.index[t], m.index[t + 1], m.index[t + 2]];
        const P = ids.map((i) => [0, 1, 2].map((k) => m.pos[i * 3 + k] * scale + shift[k] - origin[k]));
        (trisByMat[material] ||= []).push({ a: P[0], b: P[1], c: P[2], n: ids.map((i) => [m.nor[i * 3], m.nor[i * 3 + 1], m.nor[i * 3 + 2]]) });
      }
    }
    spec.primitives = Object.entries(trisByMat).map(([material, ts]) => buildPrimitive(ts, material));
  }
  writeGlb(out, specs);
  const count = (p) => p.reduce((n, q) => n + q.index.length / 3, 0);
  console.log(`${path.basename(out)} : ${specs.map((s) => `${s.name} ${count(s.primitives)}`).join(', ')} ; échelle ${scale.toFixed(4)}, roues`, JSON.stringify(names), 'ancrage', JSON.stringify(shift.map((x) => +x.toFixed(3))));
}

async function main([kind, source, out, photo]) {
  if (kind === 'f1' && source && out) {
    const three = await import(pathToFileURL(path.join(__dirname, '..', 'vendor', 'three', 'build', 'three.module.js')));
    return prepareF1(loadWorld(source, three), out);
  }
  const cfg = CONFIG[kind];
  if (!cfg || !source || !out) throw new Error('usage : preparer_vehicules.js moto|trottinette|f1 source.glb sortie.glb [photo.bmp]');
  const three = await import(pathToFileURL(path.join(__dirname, '..', 'vendor', 'three', 'build', 'three.module.js')));
  const meshes = loadWorld(source, three).filter((m) => !cfg.drop.some((d) => m.name.includes(d)));
  const photoOf = cfg.classified && photo ? readBmp(photo) : null;
  if (cfg.classified && !photoOf) throw new Error('la moto demande la texture du châssis en BMP (4e argument)');

  // échelle, sol à y=0, centré en x et z
  let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const m of meshes) for (let i = 0; i < m.pos.length; i++) { m.pos[i] *= cfg.scale; lo[i % 3] = Math.min(lo[i % 3], m.pos[i]); hi[i % 3] = Math.max(hi[i % 3], m.pos[i]); }
  const shift = [-(lo[0] + hi[0]) / 2, -lo[1] + cfg.lift, -(lo[2] + hi[2]) / 2];
  // l'avant est +z : sur ces deux modèles c'est déjà le cas (vérifié sur rendu), pas d'inversion à coder

  const tris = []; // { a, b, c, n:[3], mesh, material, part }
  for (const m of meshes) {
    const fixedMaterial = cfg.materialOf(m.name);
    for (let t = 0; t < m.index.length; t += 3) {
      const ids = [m.index[t], m.index[t + 1], m.index[t + 2]];
      const P = ids.map((i) => [m.pos[i * 3] + shift[0], m.pos[i * 3 + 1] + shift[1], m.pos[i * 3 + 2] + shift[2]]);
      let material = fixedMaterial;
      if (m.name === cfg.classified) {
        const votes = [...ids.map((i) => m.uv && photoOf.at(m.uv[i * 2], m.uv[i * 2 + 1])), photoOf.at((m.uv[ids[0] * 2] + m.uv[ids[1] * 2] + m.uv[ids[2] * 2]) / 3, (m.uv[ids[0] * 2 + 1] + m.uv[ids[1] * 2 + 1] + m.uv[ids[2] * 2 + 1]) / 3)].map(classOfColor);
        const count = {}; for (const v of votes) count[v] = (count[v] || 0) + 1;
        material = Object.entries(count).sort((x, y) => y[1] - x[1])[0][0];
      }
      tris.push({ a: P[0], b: P[1], c: P[2], n: ids.map((i) => [m.nor[i * 3], m.nor[i * 3 + 1], m.nor[i * 3 + 2]]), mesh: m.name, material, part: 'body' });
    }
  }
  const before = tris.length;

  // roues : centres lus sur les pneus (deux moitiés séparées par le milieu en z)
  const wheelTris = tris.filter((t) => cfg.wheelMeshes.some((w) => t.mesh.endsWith(w) || t.mesh === w));
  const tyres = wheelTris.filter((t) => t.material === 'tire');
  const zs = tyres.flatMap((t) => [t.a[2], t.b[2], t.c[2]]);
  const midZ = (Math.min(...zs) + Math.max(...zs)) / 2;
  const sideOf = (t) => ((t.a[2] + t.b[2] + t.c[2]) / 3 > midZ ? 'f' : 'r');
  const centers = {};
  for (const s of ['f', 'r']) {
    const pts = tyres.filter((t) => sideOf(t) === s).flatMap((t) => [t.a, t.b, t.c]);
    const rng = (k) => [Math.min(...pts.map((p) => p[k])), Math.max(...pts.map((p) => p[k]))];
    centers[s] = { x: (rng(0)[0] + rng(0)[1]) / 2, y: (rng(1)[0] + rng(1)[1]) / 2, z: (rng(2)[0] + rng(2)[1]) / 2, r: (rng(1)[1] - rng(1)[0]) / 2 };
  }
  // redresse chaque roue : l'axe réel de l'essieu (plus petite composante principale des sommets du pneu) doit être l'axe x du nœud, autour duquel le jeu la fait tourner.
  // Sur la moto d'origine l'avant est penché de ~17° et l'arrière de ~7° : en tournant autour de x, le pneu balayait le côté (voile, vu de face). Sous 0,5° (la trottinette) on ne touche à rien.
  for (const s of ['f', 'r']) {
    const wheel = wheelTris.filter((t) => sideOf(t) === s);
    const tyrePts = wheel.filter((t) => t.material === 'tire').flatMap((t) => [t.a, t.b, t.c]);
    const mean = [0, 1, 2].map((k) => tyrePts.reduce((sum, p) => sum + p[k], 0) / tyrePts.length);
    const cov = [0, 1, 2].map((i) => [0, 1, 2].map((j) => tyrePts.reduce((sum, p) => sum + (p[i] - mean[i]) * (p[j] - mean[j]), 0)));
    const trace = cov[0][0] + cov[1][1] + cov[2][2];
    let axis = [1, 0.3, 0.2]; // itération sur (trace·I − cov) : converge vers le vecteur propre de la plus petite valeur propre
    for (let i = 0; i < 300; i++) {
      const next = [0, 1, 2].map((r) => trace * axis[r] - [0, 1, 2].reduce((sum, c) => sum + cov[r][c] * axis[c], 0));
      const norm = Math.hypot(...next);
      axis = next.map((x) => x / norm);
    }
    if (axis[0] < 0) axis = axis.map((x) => -x);
    const tyreRadius = (Math.max(...tyrePts.map((p) => p[1])) - Math.min(...tyrePts.map((p) => p[1]))) / 2;
    const tilt = (Math.acos(Math.min(1, axis[0])) * 180) / Math.PI;
    console.log(`roue ${s} : axe`, axis.map((x) => +x.toFixed(4)), `écart ${tilt.toFixed(2)}°`);
    if (tilt < 0.5) continue;
    // rotation de Rodrigues qui amène `axis` sur +x, autour du centre des sommets du pneu
    const k = [0, axis[2], -axis[1]].map((x) => x / Math.hypot(axis[1], axis[2])); // axis × x, normalisé
    const sin = Math.sin((tilt * Math.PI) / 180), cos = axis[0];
    const turn = (v) => {
      const dot = k[0] * v[0] + k[1] * v[1] + k[2] * v[2];
      const cross = [k[1] * v[2] - k[2] * v[1], k[2] * v[0] - k[0] * v[2], k[0] * v[1] - k[1] * v[0]];
      return [0, 1, 2].map((i) => v[i] * cos + cross[i] * sin + k[i] * dot * (1 - cos));
    };
    // le garde-boue épousait la roue penchée : on le redresse avec elle (il reste fixe dans le jeu)
    const follows = (t) => [t.a, t.b, t.c].every((p) => {
      const v = p.map((x, i) => x - mean[i]);
      const along = v[0] * axis[0] + v[1] * axis[1] + v[2] * axis[2];
      const radial = Math.hypot(v[0] - along * axis[0], v[1] - along * axis[1], v[2] - along * axis[2]);
      return p[1] >= mean[1] - 0.12 && radial >= tyreRadius * SHELL[0] && radial <= tyreRadius * SHELL[1] && Math.abs(along) <= SHELL_HALF_WIDTH;
    });
    // parmi ces triangles, seul le garde-boue (la pièce connexe qui passe au-dessus du pneu) suit la roue : le bas du carénage reste en place
    const candidates = tris.filter((t) => t.part === 'body' && t.material === 'paint' && !wheelTris.includes(t) && follows(t));
    const apex = [mean[0], mean[1] + tyreRadius * 1.15, mean[2]];
    const distance = (t) => Math.hypot(...[0, 1, 2].map((k) => (t.a[k] + t.b[k] + t.c[k]) / 3 - apex[k]));
    const parts = components(candidates);
    const fender = parts[candidates.reduce((best, t, i) => (distance(t) < distance(candidates[best]) ? i : best), 0)];
    const hugging = candidates.filter((t, i) => parts[i] === fender);
    if (process.env.DEBUG_COQUE) { const m = {}; for (const t of hugging) m[t.material] = (m[t.material] || 0) + 1; console.log('coque roue', s, hugging.length, JSON.stringify(m)); }
    for (const t of [...wheel, ...hugging]) {
      for (const key of ['a', 'b', 'c']) t[key] = turn(t[key].map((x, i) => x - mean[i])).map((x, i) => x + mean[i]);
      t.n = t.n.map(turn);
    }
  }
  for (const s of ['f', 'r']) {
    const pts = tyres.filter((t) => sideOf(t) === s).flatMap((t) => [t.a, t.b, t.c]);
    const rng = (k) => [Math.min(...pts.map((p) => p[k])), Math.max(...pts.map((p) => p[k]))];
    centers[s] = { x: (rng(0)[0] + rng(0)[1]) / 2, y: (rng(1)[0] + rng(1)[1]) / 2, z: (rng(2)[0] + rng(2)[1]) / 2, r: (rng(1)[1] - rng(1)[0]) / 2 };
  }
  // le plan de symétrie du véhicule passe par le milieu des deux roues (le cadre brut est décentré par les accessoires latéraux) : le pilote est posé sur x = 0
  const recentre = -(centers.f.x + centers.r.x) / 2;
  for (const t of tris) for (const p of [t.a, t.b, t.c]) p[0] += recentre;
  for (const s of ['f', 'r']) centers[s].x += recentre;
  for (const t of wheelTris) t.part = sideOf(t);
  if (cfg.handlebar) straightenHandlebar(tris, cfg.handlebar);
  if (cfg.wheelCylinderTest) {
    // les jantes de la trottinette sont dans le maillage du cadre : on reprend les composants connexes entièrement dans le disque d'une roue
    const comp = components(tris);
    const inside = new Map();
    // un composant n'est une pièce de roue que s'il est centré sur l'axe : les bouts de fourche, étriers et garde-boue ne tournent pas
    const box = new Map();
    tris.forEach((t, i) => {
      const b = box.get(comp[i]) ?? { lo: [1e9, 1e9], hi: [-1e9, -1e9] };
      for (const p of [t.a, t.b, t.c]) for (const k of [0, 1]) { b.lo[k] = Math.min(b.lo[k], p[k + 1]); b.hi[k] = Math.max(b.hi[k], p[k + 1]); }
      box.set(comp[i], b);
    });
    const onAxis = (key, c) => { const b = box.get(key); return [[0, c.y], [1, c.z]].every(([k, at]) => Math.abs((b.lo[k] + b.hi[k]) / 2 - at) <= 0.2 * ((b.hi[k] - b.lo[k]) / 2) + 0.003); };
    tris.forEach((t, i) => {
      for (const s of ['f', 'r']) {
        const c = centers[s];
        const ok = [t.a, t.b, t.c].every((p) => Math.hypot(p[1] - c.y, p[2] - c.z) <= c.r * 1.01 && Math.abs(p[0]) < 0.12);
        inside.set(comp[i] + s, (inside.get(comp[i] + s) ?? true) && ok);
      }
    });
    tris.forEach((t, i) => { if (t.part === 'body') for (const s of ['f', 'r']) if (inside.get(comp[i] + s) && onAxis(comp[i], centers[s])) t.part = s; });
  }

  if (cfg.dropKickstand) {
    // petit composant du châssis (hors roues) dont le point bas est à moins de 5 cm du sol : la béquille
    const comp = components(tris);
    const low = new Map(), size = new Map();
    tris.forEach((t, i) => { low.set(comp[i], Math.min(low.get(comp[i]) ?? 1e9, t.a[1], t.b[1], t.c[1])); size.set(comp[i], (size.get(comp[i]) ?? 0) + 1); });
    const stand = (t, i) => t.part === 'body' && low.get(comp[i]) < cfg.lift + 0.05 && size.get(comp[i]) < 400;
    const before = tris.length;
    tris.splice(0, tris.length, ...tris.filter((t, i) => !stand(t, i)));
    console.log('béquille retirée :', before - tris.length, 'triangles');
  }

  if (cfg.dropBox) {
    const [x0, x1, z0, z1, y1] = cfg.dropBox;
    const before = tris.length;
    tris.splice(0, tris.length, ...tris.filter((t) => t.part !== 'body' || ![t.a, t.b, t.c].every((p) => p[0] >= x0 && p[0] <= x1 && p[2] >= z0 && p[2] <= z1 && p[1] <= y1)));
    console.log('béquille retirée (boîte) :', before - tris.length, 'triangles');
  }

  // jette l'invisible (la vitre reste : elle est dessinée par-dessus). Les roues restent entières : elles tournent, et le haut du pneu caché sous le garde-boue
  // passe en bas à chaque tour (pneu avant dentelé sinon)
  const seen = visibleTriangles(tris);
  const kept = tris.filter((t, i) => seen[i] || t.material === 'glass' || t.part !== 'body');

  const specs = [{ name: 'body', primitives: [] }];
  const group = (list, centre) => {
    const byMat = {};
    for (const t of list) (byMat[t.material] ||= []).push(centre ? { ...t, a: sub(t.a, centre), b: sub(t.b, centre), c: sub(t.c, centre) } : t);
    return Object.entries(byMat).map(([m, ts]) => buildPrimitive(ts, m));
  };
  const sub = (p, c) => [p[0] - c.x, p[1] - c.y, p[2] - c.z]; // roue recentrée sur son moyeu : l'origine du nœud est le centre de l'essieu
  specs[0].primitives = group(kept.filter((t) => t.part === 'body'));
  for (const s of ['f', 'r']) specs.push({ name: `wheel_${s}`, translation: [centers[s].x, centers[s].y, centers[s].z], primitives: group(kept.filter((t) => t.part === s), centers[s]) });
  writeGlb(out, specs);
  const count = (p) => p.reduce((n, q) => n + q.index.length / 3, 0);
  console.log(`${path.basename(out)} : ${before} -> ${kept.length} triangles (${specs.map((s) => `${s.name} ${count(s.primitives)}`).join(', ')}), roues`, JSON.stringify(centers), 'ancrage', JSON.stringify(shift.map((x) => +x.toFixed(3))));
}
main(process.argv.slice(2)).catch((e) => { console.error('ÉCHEC', e.message); process.exit(1); });
