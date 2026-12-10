#!/usr/bin/env node
// Extrait le décor réel autour des sprints tracés d'après de vraies routes et l'écrit dans assets/maps/<id>.json, dans le MÊME repère que la piste du jeu. À lancer à la main :
//   node tools/extraire_decor.js <id|tout> [--hors-ligne]
// - sans --hors-ligne : Overpass (bâtiments, eau, sol, arbres, routes...) et tuiles d'altitude Terrarium (AWS Open Data) ; réponses brutes gardées dans tools/osm/decor-<id>.json et tools/osm/dem-<id>/ ;
// - avec --hors-ligne : rejoue ces caches, sans réseau ; le résultat est identique.
// Le tracé et sa transformation viennent de extraire_route.js (rejoué hors ligne, puis comparé à track.js : on s'arrête si les points ne sont plus ceux du jeu).
// Repère : x = est, z = sud, mètres du jeu (échelle de la carte déjà appliquée aux distances ET aux hauteurs). Format : voir FORMAT plus bas.
// Données © contributeurs OpenStreetMap (ODbL) ; altitudes : tuiles Terrain Tiles (Mapzen/Tilezen, AWS Open Data).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pathToFileURL } = require('url');
const route = require('./extraire_route.js');

const ROOT = path.join(__dirname, '..');
const L = 1200; // demi-côté de l'emprise (m du jeu) : carré de 2,4 km
const PAS_TERRAIN = 20, ZOOM_DEM = 14;
const DEMI_PISTE = 8, MARGE = 3, LIBRE = DEMI_PISTE + MARGE, LIBRE_TEST = LIBRE + 0.1; // couloir libre : piste 16 m + 3 m de chaque côté (un peu plus large au tri pour absorber l'échantillonnage)
const PROLONGEMENT = 60; // m : le couloir libre se prolonge au-delà des deux murs d'extrémité
const COULOIR_RELIEF = 15, RACCORD_RELIEF = 40; // relief aplani à 0 jusqu'à 15 m de l'axe (>= demi-diagonale d'une maille), puis raccord progressif
// Attributions exigées par https://github.com/tilezen/joerd/blob/master/docs/attribution.md pour les zones utilisées (Europe, Maroc, États-Unis).
const CREDITS = [
  "© contributeurs OpenStreetMap (ODbL)",
  "Altitudes : Terrain Tiles (AWS Open Data, https://registry.opendata.aws/terrain-tiles)",
  "Europe terrain data produced using Copernicus data and information funded by the European Union - EU-DEM layers",
  "Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration",
  "United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data courtesy of the U.S. Geological Survey",
];

// Hauteur par défaut (m réels) selon le type puis le lieu ; teintes de façade suggérées par lieu (la plupart des bâtiments d'OSM n'ont ni hauteur ni couleur).
const BASE_HAUTEURS = { house: 6.5, apartments: 15, hotel: 20, commercial: 9, church: 14, industrial: 8, small: 3, yes: 7 };
const LIEUX = {
  turini: { hauteurs: { yes: 7, house: 7 }, facades: ['#cbbba0', '#b8a88c', '#d8cdb8', '#a89a82'] }, // pierre et crépi ocre d'un village de montagne
  monaco: { hauteurs: { yes: 18, house: 10, apartments: 30, hotel: 35, commercial: 18, church: 18 }, facades: ['#ecdcb4', '#e2c48e', '#f1e8d2', '#d9b38a', '#f3d9c4'] }, // ocres et crèmes méditerranéens
  tichka: { hauteurs: { yes: 4, house: 4, apartments: 6 }, facades: ['#b5835a', '#a87450', '#c49a72', '#9c6a48'] }, // pisé ocre-rouge
  mulholland: { hauteurs: { yes: 5, house: 5 }, facades: ['#ece3d2', '#f2ede2', '#d8c9ae', '#c9b8a0', '#e4d6c0'] }, // stuc clair californien
};
const TYPE_BATI = { house: 'house', detached: 'house', residential: 'house', terrace: 'house', semidetached_house: 'house', bungalow: 'house', farm: 'house',
  apartments: 'apartments', dormitory: 'apartments', hotel: 'hotel', commercial: 'commercial', retail: 'commercial', office: 'commercial', supermarket: 'commercial',
  church: 'church', cathedral: 'church', chapel: 'church', mosque: 'church', temple: 'church', synagogue: 'church',
  industrial: 'industrial', warehouse: 'industrial', service: 'industrial', garage: 'small', garages: 'small', shed: 'small', hut: 'small', carport: 'small', roof: 'small', cabin: 'small', kiosk: 'small' };
const CLASSE_SOL = (t) => {
  if (t.landuse === 'forest' || t.natural === 'wood') return 'forest';
  if (t.natural === 'scrub' || t.natural === 'heath') return 'scrub';
  if (['meadow', 'grass', 'farmland', 'orchard', 'vineyard'].includes(t.landuse) || t.natural === 'grassland') return 'grass';
  if (['bare_rock', 'scree'].includes(t.natural)) return 'rock';
  if (['park', 'garden', 'golf_course'].includes(t.leisure) || ['village_green', 'cemetery', 'recreation_ground'].includes(t.landuse)) return 'park';
  if (['residential', 'commercial', 'retail', 'industrial'].includes(t.landuse)) return 'urban';
  return null;
};
const LARGEUR_ROUTE = { motorway: 12, trunk: 10, primary: 9, secondary: 8, tertiary: 7, unclassified: 6, residential: 6, living_street: 5, pedestrian: 5, service: 4, track: 3.5 };
const CLASSES_ROUTE = Object.keys(LARGEUR_ROUTE);

const r1 = (v) => Math.round(v * 10) / 10;
const plat = (pts) => pts.flatMap(([x, z]) => [r1(x), r1(z)]);

// ---- Repère : (lat, lon) <-> jeu, à partir de la transformation enregistrée par extraire_route.js ----
function repere(t) {
  const k = Math.PI / 180, [lat0, lon0] = t.centre, c = Math.cos(t.angle * k), s = Math.sin(t.angle * k), cosl = Math.cos(lat0 * k);
  return {
    vers: (lat, lon) => {
      const px = t.terre * cosl * (lon - lon0) * k * t.echelle, pz = -t.terre * (lat - lat0) * k * t.echelle;
      return [px * c - pz * s - t.decalage[0], px * s + pz * c - t.decalage[1]];
    },
    geo: (x, z) => {
      const qx = x + t.decalage[0], qz = z + t.decalage[1];
      return [lat0 - (-qx * s + qz * c) / t.echelle / (t.terre * k), lon0 + (qx * c + qz * s) / t.echelle / (t.terre * cosl * k)];
    },
  };
}

// ---- Géométrie plane ----
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function distSegment(x, z, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz, t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
  const qx = ax + t * dx, qz = az + t * dz;
  return [Math.hypot(x - qx, z - qz), qx, qz];
}
const aire = (p) => p.reduce((s, q, i) => s + (p[(i + 1) % p.length][0] - q[0]) * (p[(i + 1) % p.length][1] + q[1]), 0) / -2; // m², signée
const dansPoly = (x, z, p) => { let dedans = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) if ((p[i][1] > z) !== (p[j][1] > z) && x < (p[j][0] - p[i][0]) * (z - p[i][1]) / (p[j][1] - p[i][1]) + p[i][0]) dedans = !dedans; return dedans; };

function clipPoly(poly, lim) { // Sutherland-Hodgman contre le carré [-lim, lim]²
  let sortie = poly;
  for (const [axe, signe] of [[0, 1], [0, -1], [1, 1], [1, -1]]) { // signe 1 : on garde coord >= -lim ; -1 : coord <= lim
    const dedans = (q) => (signe > 0 ? q[axe] >= -lim : q[axe] <= lim), limite = signe > 0 ? -lim : lim, entree = sortie;
    sortie = [];
    entree.forEach((b, i) => {
      const a = entree[(i + entree.length - 1) % entree.length];
      const inter = () => { const t = (limite - a[axe]) / (b[axe] - a[axe]); const q = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]; q[axe] = limite; return q; };
      if (dedans(b)) { if (!dedans(a)) sortie.push(inter()); sortie.push(b); } else if (dedans(a)) sortie.push(inter());
    });
    if (!sortie.length) return [];
  }
  return sortie;
}
function clipLigne(pts, lim) { // morceaux de polyligne dans le carré [-lim, lim]² (Liang-Barsky)
  const morceaux = []; let cur = null;
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1], dx = pts[i][0] - ax, dz = pts[i][1] - az;
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[-dx, ax + lim], [dx, lim - ax], [-dz, az + lim], [dz, lim - az]]) {
      if (p === 0) { if (q < 0) { t0 = 2; break; } } else { const t = q / p; if (p < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t); }
    }
    if (t0 > t1) { cur = null; continue; }
    const a = [ax + t0 * dx, az + t0 * dz].map((v) => Math.max(-lim, Math.min(lim, v))), b = [ax + t1 * dx, az + t1 * dz].map((v) => Math.max(-lim, Math.min(lim, v)));
    if (!cur || t0 > 0) { cur = [a]; morceaux.push(cur); }
    cur.push(b);
    if (t1 < 1) cur = null;
  }
  return morceaux;
}
function dp(p, tol) { // Douglas-Peucker sur une polyligne ouverte
  if (p.length < 3) return p;
  return route.douglasPeucker(p, tol);
}
function dpAnneau(r, tol) { // anneau sans point de fermeture : coupé au point le plus loin du premier
  if (r.length < 4) return r;
  let k = 1; r.forEach((q, i) => { if (dist(q, r[0]) > dist(r[k], r[0])) k = i; });
  const a = dp(r.slice(0, k + 1), tol), b = dp(r.slice(k).concat([r[0]]), tol);
  return a.concat(b.slice(1, -1));
}
function densifier(p, pas) {
  const s = [p[0]];
  for (let i = 1; i < p.length; i++) { const n = Math.ceil(dist(p[i - 1], p[i]) / pas); for (let k = 1; k <= n; k++) s.push([p[i - 1][0] + (p[i][0] - p[i - 1][0]) * k / n, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * k / n]); }
  return s;
}

// Index spatial de segments (une ou plusieurs polylignes) : plus proche point à moins de r.
function Index(lignes) {
  const G = 30, grille = new Map(), segs = [], cle = (a, b) => (a + 2000) * 8192 + (b + 2000);
  for (const p of lignes) for (let i = 1; i < p.length; i++) {
    const k = segs.push([p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]]) - 1;
    for (let a = Math.floor(Math.min(p[i - 1][0], p[i][0]) / G); a <= Math.floor(Math.max(p[i - 1][0], p[i][0]) / G); a++) for (let b = Math.floor(Math.min(p[i - 1][1], p[i][1]) / G); b <= Math.floor(Math.max(p[i - 1][1], p[i][1]) / G); b++) {
      if (!grille.has(cle(a, b))) grille.set(cle(a, b), []);
      grille.get(cle(a, b)).push(k);
    }
  }
  const proche = (x, z, r) => {
    let best = null;
    for (let a = Math.floor((x - r) / G); a <= Math.floor((x + r) / G); a++) for (let b = Math.floor((z - r) / G); b <= Math.floor((z + r) / G); b++) for (const k of grille.get(cle(a, b)) || []) {
      const s = segs[k], d = distSegment(x, z, s[0], s[1], s[2], s[3]);
      if (d[0] <= r && (!best || d[0] < best[0])) best = d;
    }
    return best;
  };
  return { proche, segs };
}

// ---- Overpass ----
const bboxRequete = (b) => `(${b.join(',')})`;
function requeteDecor(b) {
  const bb = bboxRequete(b), sol = 'wood|scrub|heath|grassland|bare_rock|scree|water|coastline|tree_row', usage = 'forest|meadow|grass|farmland|orchard|vineyard|residential|commercial|retail|industrial|village_green|cemetery|recreation_ground|reservoir|basin', loisir = 'park|garden|golf_course|swimming_pool';
  return `[out:json][timeout:240];(
way["building"]${bb};relation["building"]["type"="multipolygon"]${bb};
way["natural"~"^(${sol})$"]${bb};relation["type"="multipolygon"]["natural"~"^(wood|scrub|heath|grassland|bare_rock|scree|water)$"]${bb};
way["landuse"~"^(${usage})$"]${bb};relation["type"="multipolygon"]["landuse"~"^(${usage})$"]${bb};
way["leisure"~"^(${loisir})$"]${bb};relation["type"="multipolygon"]["leisure"~"^(park|garden)$"]${bb};
way["waterway"~"^(riverbank|dock)$"]${bb};
way["highway"~"^(${CLASSES_ROUTE.join('|')}|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]${bb};
way["barrier"~"^(guard_rail|wall|retaining_wall)$"]${bb};
node["natural"="tree"]${bb};node["highway"="street_lamp"]${bb};
);out geom;`;
}

// ---- Tuiles Terrarium (altitude = R*256 + G + B/256 - 32768) ----
function decoderPng(buf) {
  let o = 8, w = 0, h = 0, type = 0; const idat = [];
  while (o < buf.length) {
    const n = buf.readUInt32BE(o), nom = buf.toString('latin1', o + 4, o + 8), d = buf.subarray(o + 8, o + 8 + n);
    if (nom === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); type = d[9]; if (d[8] !== 8 || d[12] !== 0 || ![2, 6].includes(type)) throw new Error(`PNG non géré (profondeur ${d[8]}, type ${type}, entrelacé ${d[12]})`); }
    if (nom === 'IDAT') idat.push(d);
    o += 12 + n;
  }
  const bpp = type === 2 ? 3 : 4, ligne = w * bpp, brut = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(h * ligne);
  for (let y = 0; y < h; y++) {
    const f = brut[y * (ligne + 1)], src = y * (ligne + 1) + 1, dst = y * ligne;
    for (let i = 0; i < ligne; i++) {
      const a = i >= bpp ? px[dst + i - bpp] : 0, b = y ? px[dst - ligne + i] : 0, c = i >= bpp && y ? px[dst - ligne + i - bpp] : 0;
      let pr = 0;
      if (f === 3) pr = (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; } else if (f === 1) pr = a; else if (f === 2) pr = b;
      px[dst + i] = (brut[src + i] + pr) & 255;
    }
  }
  const alt = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) alt[i] = px[i * bpp] * 256 + px[i * bpp + 1] + px[i * bpp + 2] / 256 - 32768;
  return { w, h, alt };
}
function Dem(id, horsLigne) {
  const dossier = path.join(ROOT, 'tools/osm', `dem-${id}`), tuiles = new Map(), n = 2 ** ZOOM_DEM, rad = Math.PI / 180;
  const pixel = (lat, lon) => [(lon + 180) / 360 * n * 256, (1 - Math.asinh(Math.tan(lat * rad)) / Math.PI) / 2 * n * 256];
  const nom = (x, y) => path.join(dossier, `${ZOOM_DEM}-${x}-${y}.png`);
  async function charger(points) { // points : [lat, lon] ; télécharge (sauf hors ligne) et décode les tuiles couvrant les points +-1 pixel
    const voulues = new Set();
    for (const [lat, lon] of points) { const [px, py] = pixel(lat, lon); for (const dx of [-1, 1]) for (const dy of [-1, 1]) voulues.add(`${Math.floor((px + dx) / 256)},${Math.floor((py + dy) / 256)}`); }
    fs.mkdirSync(dossier, { recursive: true });
    for (const v of voulues) {
      const [x, y] = v.split(',').map(Number);
      if (!fs.existsSync(nom(x, y))) {
        if (horsLigne) throw new Error(`${id} : tuile d'altitude absente du cache (${nom(x, y)}), lancer sans --hors-ligne`);
        let ok = false;
        for (let essai = 0; essai < 6 && !ok; essai++) {
          try {
            const r = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${ZOOM_DEM}/${x}/${y}.png`, { headers: { 'User-Agent': route.USER_AGENT }, signal: AbortSignal.timeout(60000) });
            if (r.ok) { fs.writeFileSync(nom(x, y), Buffer.from(await r.arrayBuffer())); ok = true; } else console.error(`${id} : tuile ${x}/${y} -> ${r.status}`);
          } catch (error) { console.error(`${id} : tuile ${x}/${y} -> ${error.message}`); }
          if (!ok) await route.pause(3000 * (essai + 1));
        }
        if (!ok) throw new Error(`${id} : tuile d'altitude ${x}/${y} inaccessible`);
      }
      tuiles.set(v, decoderPng(fs.readFileSync(nom(x, y))));
    }
    return voulues.size;
  }
  const px = (X, Y) => { const t = tuiles.get(`${Math.floor(X / 256)},${Math.floor(Y / 256)}`); if (!t) throw new Error(`${id} : tuile d'altitude non chargée (${Math.floor(X / 256)},${Math.floor(Y / 256)})`); return t.alt[(Y - Math.floor(Y / 256) * 256) * 256 + (X - Math.floor(X / 256) * 256)]; };
  const altitude = (lat, lon) => { // bilinéaire, m réels ; la mer (profondeurs d'ETOPO) est ramenée à 0
    const [x, y] = pixel(lat, lon), X = Math.floor(x - 0.5), Y = Math.floor(y - 0.5), fx = x - 0.5 - X, fy = y - 0.5 - Y;
    const v = (px(X, Y) * (1 - fx) + px(X + 1, Y) * fx) * (1 - fy) + (px(X, Y + 1) * (1 - fx) + px(X + 1, Y + 1) * fx) * fy;
    return Math.max(0, v);
  };
  return { charger, altitude };
}

// ---- Anneaux (relations multipolygon) et trait de côte ----
const memeNoeud = (a, b) => a[0] === b[0] && a[1] === b[1];
function assembler(segs) { // morceaux de ways [lat, lon] -> anneaux fermés
  const reste = segs.map((s) => s.slice()), anneaux = [];
  while (reste.length) {
    let cur = reste.pop(), avance = true;
    while (!memeNoeud(cur[0], cur.at(-1)) && avance) {
      avance = false;
      for (let i = 0; i < reste.length; i++) {
        const s = reste[i];
        if (memeNoeud(cur.at(-1), s[0])) { cur = cur.concat(s.slice(1)); reste.splice(i, 1); avance = true; break; }
        if (memeNoeud(cur.at(-1), s.at(-1))) { cur = cur.concat(s.slice(0, -1).reverse()); reste.splice(i, 1); avance = true; break; }
      }
    }
    if (memeNoeud(cur[0], cur.at(-1)) && cur.length >= 4) anneaux.push(cur);
  }
  return anneaux;
}
const latlon = (g) => g.map((q) => [q.lat, q.lon]);
function anneauxDe(el) { // anneaux [lat, lon] extérieurs d'un way fermé ou d'une relation (les trous sont ignorés)
  if (el.type === 'way') return el.geometry && el.geometry.length >= 4 && memeNoeud([el.geometry[0].lat, el.geometry[0].lon], [el.geometry.at(-1).lat, el.geometry.at(-1).lon]) ? [latlon(el.geometry)] : [];
  return assembler((el.members || []).filter((m) => m.type === 'way' && m.geometry && m.role !== 'inner').map((m) => latlon(m.geometry)));
}
const perimetre = ([x, z]) => { // abscisse sur le bord du carré, le dedans à DROITE : bord nord (z=-L) d'ouest en est, puis est, sud, ouest
  const e = 1e-6;
  if (Math.abs(z + L) < e) return x + L;
  if (Math.abs(x - L) < e) return 2 * L + z + L;
  if (Math.abs(z - L) < e) return 4 * L + L - x;
  if (Math.abs(x + L) < e) return 6 * L + L - z;
  return null;
};
// Polygones de mer : le trait de côte est orienté terre à GAUCHE, mer à DROITE ; on referme chaque morceau sur le bord du carré en suivant le bord dans le sens où le dedans est à droite.
function polygonesMer(chaines) {
  const P = 8 * L, coins = [[0, [-L, -L]], [2 * L, [L, -L]], [4 * L, [L, L]], [6 * L, [-L, L]]];
  const pieces = [];
  for (const ch of chaines) for (const seg of clipLigne(ch, L)) { const a = perimetre(seg[0]), b = perimetre(seg.at(-1)); if (a !== null && b !== null && seg.length >= 2) pieces.push({ pts: seg, tin: a, tout: b }); }
  const faits = new Set(), polys = [], cyc = (a, b) => (((a - b) % P) + P) % P;
  for (const depart of pieces) {
    if (faits.has(depart)) continue;
    const poly = []; let cur = depart;
    for (let garde = 0; garde <= pieces.length; garde++) {
      faits.add(cur); poly.push(...cur.pts);
      const suivante = pieces.map((p) => ({ p, d: cyc(p.tin, cur.tout) })).sort((a, b) => a.d - b.d)[0];
      poly.push(...coins.map(([t, q]) => ({ d: cyc(t, cur.tout), q })).filter(({ d }) => d > 0 && d < suivante.d).sort((a, b) => a.d - b.d).map(({ q }) => q));
      cur = suivante.p;
      if (cur === depart) break;
    }
    polys.push(poly);
  }
  return polys;
}
function chainer(ways) { // relie les ways du trait de côte bout à bout par leurs noeuds
  const debuts = new Map(ways.map((w) => [w.nodes[0], w])), fins = new Set(ways.map((w) => w.nodes.at(-1))), suivis = new Set(), chaines = [];
  for (const w of ways.filter((v) => !fins.has(v.nodes[0]))) {
    let cur = w, g = latlon(w.geometry); suivis.add(w);
    for (let n = 0; n < ways.length; n++) { const s = debuts.get(cur.nodes.at(-1)); if (!s || suivis.has(s)) break; suivis.add(s); g = g.concat(latlon(s.geometry).slice(1)); cur = s; }
    chaines.push(g);
  }
  for (const w of ways) if (!suivis.has(w)) chaines.push(latlon(w.geometry)); // boucles fermées
  return chaines;
}

// ---- Barrières latérales : où le bord de la piste est un mur (consommé par track.js, trackBarriers, et arcade.js) ----
// Chaque côté (side +1 = (-tz, tx) de la tangente, comme `lateral` d'arcade.js) est marqué point par point, par source :
//  - vallée : le relief stocké (celui qu'on voit à l'écran : aplani près de la piste puis raccordé) descend de plus de 3 m à 30 m de l'axe (glissière) ;
//    talus : il monte de plus de 6 m à 30 m (muret). Mesuré à 30 m et non à 25/20 m : le raccord progressif écrase le relief à 20-25 m (seuils du bon de commande
//    sur le relief stocké : 3 % de bord seulement à Tichka, 0 % de talus) ;
//  - bâti : un bâtiment à moins de 16 m de l'axe, du côté concerné (mur) ; tunnel : murs des deux côtés.
// Les marques de chaque source sont fusionnées sous 30 m d'écart, les tronçons de moins de 20 m ignorés (sauf tunnel) ; mur l'emporte sur glissière.
const BARRIERES = { distance: 30, descente: 3, montee: 6, batiment: 16, fusion: 30, minimum: 20 };
function calculerBarrieres(piste, d) { // piste : { points: [{x, z}], tangents: [{x, z}], length } ; d : { terrain, buildings, tunnels }
  const n = piste.points.length, pas = piste.length / (n - 1), T = d.terrain;
  const hauteur = (x, z) => {
    const fx = Math.max(0, Math.min(T.nx - 1.001, (x - T.origin[0]) / T.step)), fz = Math.max(0, Math.min(T.nz - 1.001, (z - T.origin[1]) / T.step));
    const i = Math.floor(fx), j = Math.floor(fz), a = fx - i, b = fz - j, v = (k, l) => T.h[l * T.nx + k] * T.unit;
    return (v(i, j) * (1 - a) + v(i + 1, j) * a) * (1 - b) + (v(i, j + 1) * (1 - a) + v(i + 1, j + 1) * a) * b;
  };
  const marques = { vallee: [new Uint8Array(n), new Uint8Array(n)], talus: [new Uint8Array(n), new Uint8Array(n)], bati: [new Uint8Array(n), new Uint8Array(n)], tunnel: [new Uint8Array(n), new Uint8Array(n)] };
  const cote = (s) => (s > 0 ? 1 : 0);
  // relief
  for (let i = 0; i < n; i++) for (const s of [-1, 1]) {
    const c = piste.points[i], t = piste.tangents[i], h = hauteur(c.x + -t.z * s * BARRIERES.distance, c.z + t.x * s * BARRIERES.distance);
    if (h < -BARRIERES.descente) marques.vallee[cote(s)][i] = 1; else if (h > BARRIERES.montee) marques.talus[cote(s)][i] = 1;
  }
  // bâtiments : points de leur contour (tous les 3 m) dans une grille de 20 m
  const grille = new Map(), cle = (a, b) => a * 100003 + b;
  for (const b of d.buildings) for (let k = 0; k < b.p.length; k += 2) {
    const A = [b.p[k], b.p[k + 1]], B = [b.p[(k + 2) % b.p.length], b.p[(k + 3) % b.p.length]];
    for (const q of densifier([A, B], 3)) { const g = cle(Math.floor(q[0] / 20), Math.floor(q[1] / 20)); if (!grille.has(g)) grille.set(g, []); grille.get(g).push(q); }
  }
  for (let i = 0; i < n; i++) {
    const c = piste.points[i], t = piste.tangents[i], R = BARRIERES.batiment;
    for (let a = Math.floor((c.x - R) / 20); a <= Math.floor((c.x + R) / 20); a++) for (let b = Math.floor((c.z - R) / 20); b <= Math.floor((c.z + R) / 20); b++) for (const q of grille.get(cle(a, b)) || []) {
      if (Math.hypot(q[0] - c.x, q[1] - c.z) < R) marques.bati[cote((q[0] - c.x) * -t.z + (q[1] - c.z) * t.x)][i] = 1;
    }
  }
  for (const [a, b] of d.tunnels) for (let i = a; i <= b; i++) { marques.tunnel[0][i] = 1; marques.tunnel[1][i] = 1; }
  // fusion (trous < 30 m) puis suppression (tronçons < 20 m, sauf tunnel)
  const nettoie = (f, garde) => {
    const g = Uint8Array.from(f), runs = [];
    for (let i = 0; i < n; i++) if (g[i] && (!i || !g[i - 1])) { let j = i; while (j + 1 < n && g[j + 1]) j++; runs.push([i, j]); }
    for (let k = 1; k < runs.length; k++) if ((runs[k][0] - runs[k - 1][1] - 1) * pas < BARRIERES.fusion) for (let i = runs[k - 1][1] + 1; i < runs[k][0]; i++) g[i] = 1;
    if (garde) return g;
    for (let i = 0; i < n; i++) if (g[i] && (!i || !g[i - 1])) { let j = i; while (j + 1 < n && g[j + 1]) j++; if ((j - i + 1) * pas < BARRIERES.minimum) for (let k = i; k <= j; k++) g[k] = 0; i = j; }
    return g;
  };
  const liste = [];
  for (const [s, k] of [[-1, 0], [1, 1]]) {
    const vallee = nettoie(marques.vallee[k]), talus = nettoie(marques.talus[k]), bati = nettoie(marques.bati[k]), tunnel = nettoie(marques.tunnel[k], true);
    let cur = null;
    for (let i = 0; i <= n; i++) {
      const genre = i === n ? null : (bati[i] || talus[i] || tunnel[i]) ? 'wall' : vallee[i] ? 'guardrail' : null;
      if (cur && cur.kind !== genre) { liste.push({ side: s, i0: cur.i0, i1: i - 1, kind: cur.kind }); cur = null; }
      if (genre && !cur) cur = { i0: i, kind: genre };
    }
  }
  return liste;
}

// Mode rapide : ne recalcule que `barriers` à partir du terrain, des bâtiments et des tunnels déjà présents dans assets/maps/<id>.json.
function traiterBarrieres(id, THREE) {
  const fichier = path.join(ROOT, 'assets/maps', `${id}.json`), m = JSON.parse(fs.readFileSync(fichier, 'utf8'));
  const piste = new Function('THREE', `${fs.readFileSync(path.join(ROOT, 'track.js'), 'utf8')}; return buildSprint;`)(THREE)(id);
  const barriers = calculerBarrieres(piste, m), sortie = {};
  for (const k of Object.keys(m)) { if (k === 'barriers') continue; sortie[k] = m[k]; if (k === 'tunnels') sortie.barriers = barriers; }
  fs.writeFileSync(fichier, JSON.stringify(sortie));
  const part = (s) => barriers.filter((b) => b.side === s).reduce((t, b) => t + b.i1 - b.i0 + 1, 0) / piste.points.length;
  const rapport = { id, intervalles: barriers.length, gauche: r1(part(-1) * 100), droite: r1(part(1) * 100), murs: barriers.filter((b) => b.kind === 'wall').length, glissieres: barriers.filter((b) => b.kind === 'guardrail').length };
  console.log(JSON.stringify(rapport));
  return rapport;
}

// ---- Extraction d'une carte ----
const hauteurDe = (t, type, id) => {
  const nombre = (v) => { const n = parseFloat(String(v).replace(',', '.')); return Number.isFinite(n) && n > 0 && n < 400 ? n : null; };
  return nombre(t.height) ?? (nombre(t['building:levels']) ? nombre(t['building:levels']) * 3.2 : null) ?? LIEUX[id].hauteurs[type] ?? BASE_HAUTEURS[type];
};

async function traiter(id, options, THREE) {
  const rep = await route.traiter(id, { horsLigne: true, sansEcrire: true }, THREE);
  const { transform, lisse } = rep, s = transform.echelle, { vers, geo } = repere({ ...transform });
  // les points du jeu : buildSprint de track.js, vérifié contre le tracé que l'outil de route vient de recalculer
  const piste = new Function('THREE', `${fs.readFileSync(path.join(ROOT, 'track.js'), 'utf8')}; return { sprintControls, buildSprint };`)(THREE);
  if (JSON.stringify(piste.sprintControls[id]) !== JSON.stringify(rep.controles)) throw new Error(`${id} : les points de track.js ne sont plus ceux que recalcule extraire_route.js (cache OSM modifié ?)`);
  const pts = piste.buildSprint(id).points.map((v) => [v.x, v.z]), n = pts.length;
  const prolonge = (a, b) => { const d = dist(a, b) || 1; return [b[0] + (b[0] - a[0]) / d * PROLONGEMENT, b[1] + (b[1] - a[1]) / d * PROLONGEMENT]; };
  const axe = [prolonge(pts[2], pts[0]), ...pts, prolonge(pts[n - 3], pts[n - 1])]; // axe + prolongements derrière les murs d'extrémité
  const index = Index([axe]);
  const proche = (x, z, r) => index.proche(x, z, r);
  const libre = ([x, z]) => !proche(x, z, LIBRE_TEST);

  // 1. données brutes
  const dec = path.join(ROOT, 'tools/osm', `decor-${id}.json`), coins = [[-L, -L], [L, -L], [L, L], [-L, L]].map(([x, z]) => geo(x, z));
  const lats = coins.map((c) => c[0]), lons = coins.map((c) => c[1]), marge = 0.0005;
  const bbox = [Math.min(...lats) - marge, Math.min(...lons) - marge, Math.max(...lats) + marge, Math.max(...lons) + marge].map((v) => +v.toFixed(5));
  if (!options.horsLigne) { fs.mkdirSync(path.dirname(dec), { recursive: true }); fs.writeFileSync(dec, await route.telecharger(`${id} (décor)`, 14, requeteDecor(bbox))); }
  const osm = JSON.parse(fs.readFileSync(dec, 'utf8'));
  const g = (geom) => geom.map((q) => vers(q[0], q[1]));
  const hash = (v) => { let h = 2166136261; for (const c of String(v)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };

  // 2. tri des éléments
  const batiments = [], eau = [], sol = [], arbres = [], rangs = [], lampes = [], barrieres = { guardrail: [], wall: [], retaining: [] }, routes = [], cote = [];
  const stat = { batimentsBruts: 0, batimentsRetires: 0, sansHauteurTag: 0 };
  for (const el of osm.elements) {
    const t = el.tags || {};
    if (el.type === 'node') {
      if (t.natural === 'tree') arbres.push(vers(el.lat, el.lon)); else if (t.highway === 'street_lamp') lampes.push(vers(el.lat, el.lon));
    } else if (t.building && t.building !== 'no') {
      for (const a of anneauxDe(el)) {
        stat.batimentsBruts++;
        let anneau = g(a).slice(0, -1);
        if (anneau.some((q) => Math.abs(q[0]) > L || Math.abs(q[1]) > L) || Math.abs(aire(anneau)) < 10) continue; // les bâtiments à cheval sur le bord de l'emprise sont écartés
        anneau = dpAnneau(anneau, 1.3);
        if (anneau.length < 3) continue;
        const type = TYPE_BATI[t.building] || 'yes';
        if (!t.height && !t['building:levels']) stat.sansHauteurTag++;
        batiments.push({ anneau, type, h: r1(hauteurDe(t, type, id) * s), c: hash(el.id) % LIEUX[id].facades.length });
      }
    } else if (el.type === 'way' && t.natural === 'coastline') cote.push(el);
    else if (el.type === 'way' && t.natural === 'tree_row' && el.geometry) rangs.push(g(latlon(el.geometry)));
    else if (el.type === 'way' && t.highway && el.geometry) routes.push({ pts: g(latlon(el.geometry)), t });
    else if (el.type === 'way' && t.barrier && el.geometry) barrieres[t.barrier === 'guard_rail' ? 'guardrail' : t.barrier === 'wall' ? 'wall' : 'retaining'].push(g(latlon(el.geometry)));
    else if (t.natural === 'water' || t.waterway || t.leisure === 'swimming_pool' || ['reservoir', 'basin'].includes(t.landuse)) for (const a of anneauxDe(el)) eau.push({ k: t.leisure === 'swimming_pool' ? 'pool' : 'water', anneau: g(a).slice(0, -1) });
    else { const k = CLASSE_SOL(t); if (k) for (const a of anneauxDe(el)) sol.push({ k, anneau: g(a).slice(0, -1) }); }
  }

  // 3. couloir libre : les bâtiments gênants sont retirés
  const gene = (anneau) => {
    for (let i = 0; i < anneau.length; i++) {
      const a = anneau[i], b = anneau[(i + 1) % anneau.length];
      for (const q of densifier([a, b], 1.5)) if (proche(q[0], q[1], LIBRE_TEST)) return true;
    }
    const [x0, x1, z0, z1] = [Math.min(...anneau.map((q) => q[0])), Math.max(...anneau.map((q) => q[0])), Math.min(...anneau.map((q) => q[1])), Math.max(...anneau.map((q) => q[1]))];
    return axe.some((q) => q[0] >= x0 && q[0] <= x1 && q[1] >= z0 && q[1] <= z1 && dansPoly(q[0], q[1], anneau)); // la piste traverse le bâtiment
  };
  const bat = batiments.filter((b) => !gene(b.anneau));
  stat.batimentsRetires = batiments.length - bat.length;

  // 4. eau : mer refermée sur l'emprise + plans d'eau, écartés du couloir
  const polysMer = polygonesMer(chainer(cote).map((ch) => g(ch)));
  const reculer = (poly) => densifier(poly.concat([poly[0]]), 3).map((q) => { const p = proche(q[0], q[1], LIBRE_TEST); if (!p) return q; const d = p[0] || 1e-6; return [p[1] + (q[0] - p[1]) / d * (LIBRE_TEST + 0.2), p[2] + (q[1] - p[2]) / d * (LIBRE_TEST + 0.2)]; }).slice(0, -1);
  const eaux = [...polysMer.map((anneau) => ({ k: 'sea', anneau })), ...eau].map((e) => ({ k: e.k, anneau: clipPoly(e.anneau, L) })).filter((e) => e.anneau.length >= 3 && Math.abs(aire(e.anneau)) >= 20)
    .map((e) => ({ k: e.k, anneau: dpAnneau(reculer(e.anneau), 1.5) })).filter((e) => e.anneau.length >= 3);

  // 5. couverture du sol, du plus grand au plus petit (ordre de peinture)
  const sols = sol.map((e) => ({ k: e.k, anneau: clipPoly(e.anneau, L) })).filter((e) => e.anneau.length >= 3 && Math.abs(aire(e.anneau)) >= 80)
    .map((e) => ({ k: e.k, anneau: dpAnneau(e.anneau, 1.5) })).filter((e) => e.anneau.length >= 3).sort((a, b) => Math.abs(aire(b.anneau)) - Math.abs(aire(a.anneau)));

  // 6. arbres (isolés et alignements échantillonnés tous les 6 m), lampadaires, glissières et murets au plus à 50 m du tracé
  const dedans = (q) => Math.abs(q[0]) <= L && Math.abs(q[1]) <= L;
  const arbresIsoles = arbres.filter((q) => dedans(q) && libre(q));
  const arbresRangs = rangs.map((r) => clipLigne(r, L).flatMap((m) => { const d = densifier(m, 6); return d.filter((q) => libre(q)); })).filter((r) => r.length);
  const lamp = lampes.filter((q) => dedans(q) && libre(q) && proche(q[0], q[1], 50));
  const decoupe = (lignes, garde, tol) => lignes.flatMap((l) => clipLigne(l, L)).flatMap((m) => {
    const sortie = []; let cur = [];
    for (const q of densifier(m, 3)) { if (garde(q)) cur.push(q); else { if (cur.length > 1) sortie.push(cur); cur = []; } }
    if (cur.length > 1) sortie.push(cur);
    return sortie.map((c) => dp(c, tol));
  });
  const bordRoute = (q) => libre(q) && proche(q[0], q[1], 50);
  const bords = Object.fromEntries(Object.entries(barrieres).map(([k, v]) => [k, decoupe(v, bordRoute, 0.5)]));

  // 7. autres routes : hors tunnel, hors couloir du jeu et hors tracé réel (sinon la vraie route double celle du jeu)
  const reelIndex = Index([rep.reel]);
  const tunnelOsm = routes.filter((r) => r.t.tunnel === 'yes'), surfaceOsm = routes.filter((r) => r.t.tunnel !== 'yes');
  const autres = {};
  for (const r of surfaceOsm) {
    const classe = r.t.highway.replace('_link', '');
    if (!LARGEUR_ROUTE[classe]) continue;
    const w = [r.t.width].map((v) => parseFloat(v)).find((v) => v >= 2 && v <= 30) ?? LARGEUR_ROUTE[classe];
    for (const l of decoupe([r.pts], (q) => libre(q) && !reelIndex.proche(q[0], q[1], 6), 1)) { const cle = `${classe}|${r1(w * s)}`; (autres[cle] ||= []).push(plat(l)); }
  }
  const otherRoads = Object.entries(autres).map(([cle, lines]) => { const [k, w] = cle.split('|'); return { k, w: +w, lines }; }).sort((a, b) => b.w - a.w);

  // 8. tunnels : un sommet du tracé réel est « en tunnel » si une route à tunnel=yes passe à moins de 3 m (réels) et aucune route de surface
  const idxTunnel = Index(tunnelOsm.map((r) => r.pts)), idxSurface = Index(surfaceOsm.map((r) => r.pts)), rayon = 3 * s;
  const reelEnTunnel = rep.reel.map(([x, z]) => !!idxTunnel.proche(x, z, rayon) && !idxSurface.proche(x, z, rayon));
  const enTunnel = pts.map(([x, z]) => { let best = 0, d = Infinity; rep.reel.forEach((q, j) => { const e = Math.hypot(q[0] - x, q[1] - z); if (e < d) { d = e; best = j; } }); return d < 25 && reelEnTunnel[best]; });
  const tunnels = [];
  for (let i = 0, debut = -1, trou = 0; i <= n; i++) {
    if (i < n && enTunnel[i]) { if (debut < 0) debut = i; trou = 0; } else if (debut >= 0 && (++trou > 3 || i === n)) { const fin = i - trou; if (fin - debut >= 5) tunnels.push([debut, fin]); debut = -1; trou = 0; }
  }

  // 9. relief : altitude réelle - altitude de référence (moyenne pondérée 1/d² de l'altitude de la route : continue, égale à celle de la route sur l'axe), x échelle, aplati autour de l'axe
  const dem = Dem(id, options.horsLigne), nx = 2 * L / PAS_TERRAIN + 1;
  const grille = []; for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) grille.push([-L + i * PAS_TERRAIN, -L + j * PAS_TERRAIN]);
  await dem.charger([...grille, ...pts, ...rep.reel].map(([x, z]) => geo(x, z)));
  const altRoute = pts.map(([x, z]) => { let best = rep.reel[0], d = Infinity; for (const q of rep.reel) { const e = Math.hypot(q[0] - x, q[1] - z); if (e < d) { d = e; best = q; } } return dem.altitude(...geo(best[0], best[1])); });
  const lisseAlt = altRoute.map((_, i) => { let somme = 0, c = 0; for (let k = Math.max(0, i - 8); k <= Math.min(n - 1, i + 8); k++) { somme += altRoute[k]; c++; } return somme / c; });
  const tops = pts.map((q, i) => [q, lisseAlt[i]]).filter((_, i) => i % 2 === 0);
  const hauteurs = [], refs = [];
  let min = Infinity, max = -Infinity;
  for (const [x, z] of grille) {
    let sw = 0, sa = 0;
    for (const [q, a] of tops) { const w = 1 / ((q[0] - x) ** 2 + (q[1] - z) ** 2 + 25); sw += w; sa += w * a; }
    const ref = sa / sw, p = proche(x, z, COULOIR_RELIEF + RACCORD_RELIEF), u = p ? Math.max(0, Math.min(1, (p[0] - COULOIR_RELIEF) / RACCORD_RELIEF)) : 1;
    const h = (dem.altitude(...geo(x, z)) - ref) * s * (u * u * (3 - 2 * u));
    refs.push(ref); hauteurs.push(Math.round(h * 10)); min = Math.min(min, h); max = Math.max(max, h);
  }
  let seaLevel = null;
  const mers = eaux.filter((e) => e.k === 'sea');
  if (mers.length) {
    const vals = grille.map((q, k) => [q, k]).filter(([q, k]) => mers.some((e) => dansPoly(q[0], q[1], e.anneau)) && !proche(q[0], q[1], COULOIR_RELIEF + RACCORD_RELIEF)).map(([, k]) => -refs[k] * s * 10).sort((a, b) => a - b);
    if (vals.length) seaLevel = Math.round(vals[vals.length >> 1]) / 10;
  }

  // 10. écriture
  const ecartReel = Math.max(...pts.map((q) => Math.min(...rep.reel.map((r) => dist(q, r))))), ecartLisse = Math.max(...pts.map((q) => Math.min(...lisse.map((r) => dist(q, r)))));
  const ecartMoyen = pts.reduce((t, q) => t + Math.min(...rep.reel.map((r) => dist(q, r))), 0) / n;
  const sortie = {
    format: 1, id, unites: 'mètres du jeu (échelle de la carte appliquée aux distances et aux hauteurs) ; x est, z sud ; terrain.h en dm',
    transform: { centre: transform.centre, terre: transform.terre, echelle: s, angle: transform.angle, decalage: transform.decalage.map((v) => Math.round(v * 1e6) / 1e6) },
    emprise: L, couloirLibre: LIBRE, prolongement: PROLONGEMENT,
    calage: { ecartMaxTraceReel: r1(ecartReel), ecartMoyenTraceReel: r1(ecartMoyen), ecartMaxTraceLisse: r1(ecartLisse), points: n },
    facades: LIEUX[id].facades,
    buildings: bat.map((b) => ({ p: plat(b.anneau), h: b.h, t: b.type, c: b.c })),
    water: eaux.map((e) => ({ k: e.k, p: plat(e.anneau) })),
    landcover: sols.map((e) => ({ k: e.k, p: plat(e.anneau) })),
    trees: { isolated: plat(arbresIsoles), rows: arbresRangs.map(plat) },
    roadside: { guardrail: bords.guardrail.map(plat), wall: bords.wall.map(plat), retaining: bords.retaining.map(plat), lamps: plat(lamp) },
    tunnels,
    barriers: calculerBarrieres(piste.buildSprint(id), { terrain: { origin: [-L, -L], step: PAS_TERRAIN, nx, nz: nx, unit: 0.1, h: hauteurs }, buildings: bat.map((b) => ({ p: plat(b.anneau) })), tunnels }),
    otherRoads,
    terrain: { origin: [-L, -L], step: PAS_TERRAIN, nx, nz: nx, unit: 0.1, seaLevel, min: r1(min), max: r1(max), h: hauteurs },
    credits: CREDITS,
  };
  const fichier = path.join(ROOT, 'assets/maps', `${id}.json`);
  fs.mkdirSync(path.dirname(fichier), { recursive: true });
  const texte = JSON.stringify(sortie);
  fs.writeFileSync(fichier, texte);
  const rapport = { id, kio: Math.round(texte.length / 1024), batiments: bat.length, batimentsRetiresCouloir: stat.batimentsRetires, sansHauteurOSM: stat.sansHauteurTag, eau: eaux.length, sol: sols.length, arbres: arbresIsoles.length, arbresRangs: arbresRangs.reduce((t, r) => t + r.length, 0),
    glissieres: bords.guardrail.length, murs: bords.wall.length, soutenements: bords.retaining.length, lampadaires: lamp.length, routes: otherRoads.reduce((t, r) => t + r.lines.length, 0), tunnels, relief: [r1(min), r1(max)], seaLevel, ecartReel: r1(ecartReel), ecartLisse: r1(ecartLisse) };
  console.log(JSON.stringify(rapport));
  return rapport;
}

async function main() {
  const args = process.argv.slice(2), cible = args.find((a) => !a.startsWith('--')), options = { horsLigne: args.includes('--hors-ligne'), barrieres: args.includes('--barrieres') };
  if (!cible || (cible !== 'tout' && !route.ROUTES[cible])) { console.error(`usage : extraire_decor.js <${Object.keys(route.ROUTES).join('|')}|tout> [--hors-ligne | --barrieres (ne recalcule que barriers dans le JSON existant)]`); process.exit(2); }
  const THREE = await import(pathToFileURL(path.join(ROOT, 'vendor/three/build/three.module.js')));
  for (const id of cible === 'tout' ? Object.keys(route.ROUTES) : [cible]) { if (options.barrieres) traiterBarrieres(id, THREE); else await traiter(id, options, THREE); }
}
module.exports = { repere, CREDITS, LIBRE, L, calculerBarrieres };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
