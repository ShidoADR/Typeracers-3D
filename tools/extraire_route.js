#!/usr/bin/env node
// Extrait le tracé d'une vraie route d'OpenStreetMap et le convertit en sprint jouable pour track.js. À lancer à la main :
//   node tools/extraire_route.js <id|tout> [--hors-ligne] [--svg <dossier>] [--sans-ecrire]
// - sans --hors-ligne : interroge Overpass (POST, puis miroir en cas d'échec) et garde la réponse brute dans tools/osm/<id>.json ;
// - avec --hors-ligne : rejoue tools/osm/<id>.json, sans réseau ;
// - les points de contrôle remplacent le bloc `// >>> <id>` ... `// <<< <id>` de track.js (sauf --sans-ecrire).
// Données © contributeurs OpenStreetMap, licence ODbL.
//
// Repère : x = est, z = SUD (nord = -z, comme une carte vue du ciel avec +z vers le bas de l'écran). Projection équirectangulaire autour du centre de la bbox.
// Chaîne : routes -> graphe -> chemin -> courbe Catmull-Rom (comme track.js) -> fenêtre glissante x échelle uniforme s >= 1 -> rééchantillon 3 m
//   -> adoucissement local (lissage des seuls points sous le rayon mini) -> rotation pour tenir dans l'emprise -> Douglas-Peucker 2 m -> contrôles.
// Choix du tronçon : l'échelle s la plus petite (pas de 0,1) pour laquelle une fenêtre respecte toutes les contraintes ; parmi les fenêtres faisables à s <= s0 + 0,3,
// la plus sinueuse (somme des changements de cap par km), pénalisée par l'adoucissement (tournant / (1 + écart d'adoucissement / 15 m)).
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const ENDPOINTS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
const USER_AGENT = 'rallye-nova-outil/1.0';
const EARTH = 6371008.8;
const LIM = { longueur: [2000, 2800], cible: 2400, rayon: 25, rayonVise: 26.5, ecart: 40, ecartVis: 41, emprise: 850, empriseVis: 840, depart: 300, deviationMax: 30, pas: 3, dp: 2 };

// Une route = une requête Overpass (bbox S,W,N,E) et un chemin : null (le plus long chemin du réseau) ou une liste de points [lat, lon] à suivre dans l'ordre (plus court chemin entre chacun).
// debutMax (m, facultatif) : le tronçon doit commencer dans les premiers `debutMax` mètres du chemin (sinon il peut commencer n'importe où).
const ROUTES = {
  turini: { bbox: [43.93, 7.33, 44.02, 7.45], filtre: '["highway"]["ref"~"^[DM] ?2566$"]', chemin: null },
  monaco: { bbox: [43.725, 7.41, 43.745, 7.435], filtre: '["highway"~"^(primary|secondary|tertiary|residential|service|unclassified|primary_link|secondary_link)$"]',
    // Sainte-Dévote, Casino, Mirabeau Haute (épingle du Fairmont juste après), chicane du port, quai (piscine), Rascasse : le circuit dans le sens de la course, sans la boucle complète
    chemin: [[43.7369, 7.4216], [43.7396, 7.4276], [43.7405, 7.4294], [43.7372, 7.4262], [43.7371, 7.4244], [43.7325, 7.4228]], debutMax: 240 },
  tichka: { bbox: [31.22, -7.45, 31.38, -7.33], filtre: '["highway"]["ref"~"^R?N ?9$"]', chemin: null },
  mulholland: { bbox: [34.09, -118.50, 34.16, -118.33], filtre: '["highway"]["name"~"Mulholland"]', chemin: null },
};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const requeteRoute = (id) => `[out:json][timeout:90];way${ROUTES[id].filtre}(${ROUTES[id].bbox.join(',')});out geom;`;
// Envoie une requête Overpass (POST, miroir et attente croissante) et rend le texte brut de la réponse ; `id` ne sert qu'aux messages.
async function telecharger(id, tentatives = 14, requete = requeteRoute(id)) {
  for (let essai = 0; essai < tentatives; essai++) {
    const url = ENDPOINTS[essai % ENDPOINTS.length];
    try {
      const reponse = await fetch(url, { method: 'POST', headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(requete), signal: AbortSignal.timeout(120000) });
      const texte = await reponse.text();
      const json = reponse.ok && texte.trimStart().startsWith('{') ? JSON.parse(texte) : null;
      if (json?.elements?.length) return texte;
      console.error(`${id} : ${url} -> ${reponse.status} ${json ? 'aucun élément' : texte.slice(0, 80).replace(/\s+/g, ' ')}`);
    } catch (error) { console.error(`${id} : ${url} -> ${error.message}`); }
    await pause(Math.min(15000 * (1 + essai), 90000));
  }
  throw new Error(`${id} : Overpass inaccessible après ${tentatives} essais`);
}

// ---- Géométrie ----
const projeteur = ([s, w, n, e]) => {
  const lat0 = (s + n) / 2, lon0 = (w + e) / 2, k = Math.PI / 180;
  return (lat, lon) => [EARTH * Math.cos(lat0 * k) * (lon - lon0) * k, -EARTH * (lat - lat0) * k];
};
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const longueurDe = (p) => p.reduce((t, q, i) => (i ? t + dist(q, p[i - 1]) : 0), 0);

function reechantillonner(p, pas) {
  const sortie = [p[0]];
  let restant = pas;
  for (let i = 1; i < p.length; i++) {
    let a = p[i - 1];
    const b = p[i];
    let d = dist(a, b);
    while (d >= restant && d > 0) {
      const t = restant / d;
      a = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      sortie.push(a);
      d -= restant;
      restant = pas;
    }
    restant -= d;
  }
  if (dist(sortie.at(-1), p.at(-1)) > pas * 0.3) sortie.push(p.at(-1));
  else sortie[sortie.length - 1] = p.at(-1);
  return sortie;
}

// Rayon du cercle par trois points à +-4 pas (~12 m) : la mesure du test.
const rayons = (p) => p.map((b, i) => {
  if (i < 4 || i >= p.length - 4) return Infinity;
  const a = p[i - 4], c = p[i + 4], aire2 = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  return aire2 > 1e-9 ? dist(a, b) * dist(b, c) * dist(c, a) / (2 * aire2) : Infinity;
});

function ecartMin(p, pasMin = 60, seuil = 0) { // sort dès qu'un écart passe sous `seuil` (le résultat est alors inférieur au seuil, sans être le minimum exact)
  const cum = [0];
  for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + dist(p[i], p[i - 1]));
  let mini = Infinity;
  for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) if (cum[j] - cum[i] > pasMin) { mini = Math.min(mini, dist(p[i], p[j])); if (mini < seuil) return mini; }
  return mini;
}

// Distance d'un point à une polyligne (écart à la forme réelle).
function distancePolyligne(q, p) {
  let mini = Infinity;
  for (let i = 1; i < p.length; i++) {
    const [ax, az] = p[i - 1], dx = p[i][0] - ax, dz = p[i][1] - az, l2 = dx * dx + dz * dz;
    const t = l2 ? Math.max(0, Math.min(1, ((q[0] - ax) * dx + (q[1] - az) * dz) / l2)) : 0;
    mini = Math.min(mini, Math.hypot(q[0] - ax - t * dx, q[1] - az - t * dz));
  }
  return mini;
}

// Adoucissement local : lisse (Laplacien) seulement les points dont le rayon est sous `rmin` (et leurs voisins) ; extrémités fixes. Rend null si l'objectif n'est pas atteint.
function adoucir(p0, rmin) {
  let p = p0.map((q) => [...q]);
  if (Math.min(...rayons(p)) < rmin * 0.25) return null; // épingle trop serrée pour être adoucie sans la défigurer
  for (let tour = 0; tour < 80; tour++) {
    const r = rayons(p);
    if (r.every((v) => v >= rmin)) return p;
    const marque = new Set();
    r.forEach((v, i) => { if (v < rmin) for (let k = -6; k <= 6; k++) marque.add(i + k); });
    for (let it = 0; it < 15; it++) {
      const suivant = p.map((q) => [...q]);
      for (const i of marque) if (i > 0 && i < p.length - 1) {
        suivant[i][0] = 0.5 * p[i][0] + 0.25 * (p[i - 1][0] + p[i + 1][0]);
        suivant[i][1] = 0.5 * p[i][1] + 0.25 * (p[i - 1][1] + p[i + 1][1]);
      }
      p = suivant;
    }
    p = reechantillonner(p, LIM.pas);
  }
  return null;
}

function douglasPeucker(p, tol) {
  const garde = new Array(p.length).fill(false);
  garde[0] = garde[p.length - 1] = true;
  const pile = [[0, p.length - 1]];
  while (pile.length) {
    const [i, j] = pile.pop();
    let pire = 0, k = -1;
    for (let m = i + 1; m < j; m++) {
      const [ax, az] = p[i], dx = p[j][0] - ax, dz = p[j][1] - az, l = Math.hypot(dx, dz) || 1;
      const d = Math.abs((p[m][0] - ax) * dz - (p[m][1] - az) * dx) / l;
      if (d > pire) { pire = d; k = m; }
    }
    if (pire > tol) { garde[k] = true; pile.push([i, k], [k, j]); }
  }
  return p.filter((_, i) => garde[i]);
}

const tournant = (p) => { // somme des changements de cap sur +-4 pas, en radians
  let total = 0;
  for (let i = 4; i < p.length - 4; i += 4) {
    const a1 = Math.atan2(p[i][1] - p[i - 4][1], p[i][0] - p[i - 4][0]), a2 = Math.atan2(p[i + 4][1] - p[i][1], p[i + 4][0] - p[i][0]);
    total += Math.abs(Math.atan2(Math.sin(a2 - a1), Math.cos(a2 - a1)));
  }
  return total;
};

const tourner = (p, deg) => { const c = Math.cos(deg * Math.PI / 180), s = Math.sin(deg * Math.PI / 180); return p.map(([x, z]) => [x * c - z * s, x * s + z * c]); };
const boite = (p) => { const xs = p.map((q) => q[0]), zs = p.map((q) => q[1]); return [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)]; };
// Plus petit angle (pas de 5 degrés) pour lequel la boîte tient dans l'emprise (+-lim) ; null sinon.
function angleQuiTient(p, lim) {
  for (let deg = 0; deg < 180; deg += 5) {
    const [x0, x1, z0, z1] = boite(tourner(p, deg));
    if (x1 - x0 <= 2 * lim && z1 - z0 <= 2 * lim) return deg;
  }
  return null;
}

// ---- Réseau routier ----
function construireGraphe(elements, projeter) {
  const noeuds = new Map(), voisins = new Map();
  for (const way of elements) {
    if (way.type !== 'way' || !way.geometry) continue;
    way.nodes.forEach((n, i) => {
      noeuds.set(n, projeter(way.geometry[i].lat, way.geometry[i].lon));
      if (i) {
        const l = dist(noeuds.get(n), noeuds.get(way.nodes[i - 1]));
        if (!voisins.has(n)) voisins.set(n, []);
        if (!voisins.has(way.nodes[i - 1])) voisins.set(way.nodes[i - 1], []);
        voisins.get(n).push([way.nodes[i - 1], l]);
        voisins.get(way.nodes[i - 1]).push([n, l]);
      }
    });
  }
  return { noeuds, voisins };
}

function dijkstra({ voisins }, depart) {
  const d = new Map([[depart, 0]]), pere = new Map(), fait = new Set(), file = [[0, depart]];
  while (file.length) {
    file.sort((a, b) => b[0] - a[0]);
    const [dn, n] = file.pop();
    if (fait.has(n)) continue;
    fait.add(n);
    for (const [m, l] of voisins.get(n) || []) if (!d.has(m) || dn + l < d.get(m)) { d.set(m, dn + l); pere.set(m, n); file.push([dn + l, m]); }
  }
  return { d, pere };
}
const remonter = (pere, a, b) => { const c = [b]; while (c[0] !== a) c.unshift(pere.get(c[0])); return c; };
const plusProche = ({ noeuds }, [x, z]) => [...noeuds].reduce((m, [n, q]) => (dist(q, [x, z]) < m[0] ? [dist(q, [x, z]), n] : m), [Infinity, null])[1];

function cheminDuReseau(graphe, config, projeter) {
  if (config.chemin) {
    const cibles = config.chemin.map(([lat, lon]) => plusProche(graphe, projeter(lat, lon)));
    let ids = [cibles[0]];
    for (let i = 1; i < cibles.length; i++) ids = ids.concat(remonter(dijkstra(graphe, cibles[i - 1]).pere, cibles[i - 1], cibles[i]).slice(1));
    return ids.map((n) => graphe.noeuds.get(n));
  }
  // le plus long chemin : balayage depuis un noeud quelconque, puis depuis le plus éloigné (double balayage, exact sur un arbre)
  const premier = graphe.voisins.keys().next().value;
  const loin = (depart) => [...dijkstra(graphe, depart).d].reduce((m, e) => (e[1] > m[1] ? e : m))[0];
  const a = loin(premier), { d, pere } = dijkstra(graphe, a), b = [...d].reduce((m, e) => (e[1] > m[1] ? e : m))[0];
  return remonter(pere, a, b).map((n) => graphe.noeuds.get(n));
}

// Courbe Catmull-Rom centripète par les noeuds, rééchantillonnée à ~1 m : la forme réelle lissée.
function formeReelle(THREE, noeuds) {
  const sans = noeuds.filter((q, i) => !i || dist(q, noeuds[i - 1]) > 0.5);
  const courbe = new THREE.CatmullRomCurve3(sans.map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
  return courbe.getSpacedPoints(Math.round(courbe.getLength())).map((v) => [v.x, v.z]);
}

// ---- Évaluation d'un candidat (fenêtre a, échelle s) ----
function candidat(P, a, s, rvise) {
  const n = Math.round(LIM.cible / s);
  if (a + n >= P.length) return null;
  const brut = reechantillonner(P.slice(a, a + n + 1).map(([x, z]) => [x * s, z * s]), LIM.pas);
  const lisse = adoucir(brut, rvise);
  if (!lisse) return null;
  const longueur = longueurDe(lisse);
  if (longueur < LIM.longueur[0] + 50 || longueur > LIM.longueur[1] - 50 || dist(lisse[0], lisse.at(-1)) < LIM.depart + 10) return null;
  const angle = angleQuiTient(lisse, LIM.empriseVis);
  if (angle === null || ecartMin(lisse, 60, LIM.ecartVis) < LIM.ecartVis) return null;
  const deviation = Math.max(...lisse.map((q) => distancePolyligne(q, brut))); // écart au tracé réel mis à l'échelle (après les filtres bon marché : O(n²))
  if (deviation > LIM.deviationMax) return null;
  return { a, s, brut, lisse, angle, deviation, tournant: tournant(lisse) / (longueur / 1000) };
}

const score = (c) => c.tournant / (1 + c.deviation / 15); // sinueux, mais fidèle : un adoucissement fort pèse
function choisir(P, rvise, debutMax = Infinity) {
  for (let s = 1; s <= 4.0001; s += 0.1) {
    const faisables = [];
    for (let a = 0; a < P.length && a <= debutMax; a += 45) { const c = candidat(P, a, s, rvise); if (c) faisables.push(c); }
    if (!faisables.length) continue;
    const s0 = s;
    for (let t = s0 + 0.1; t <= s0 + 0.3001; t += 0.1) for (let a = 0; a < P.length && a <= debutMax; a += 45) { const c = candidat(P, a, t, rvise); if (c) faisables.push(c); }
    return faisables.reduce((m, c) => (score(c) > score(m) ? c : m));
  }
  return null;
}

// Contrôles finaux et mesure dans les conditions du jeu (CatmullRom centripète à ~3 m, comme buildSprint).
function controlesDe(c) {
  const tournee = tourner(c.lisse, c.angle), [x0, x1, z0, z1] = boite(tournee), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  const place = (p) => tourner(p, c.angle).map(([x, z]) => [x - cx, z - cz]);
  return { cx, cz, controles: douglasPeucker(place(c.lisse), LIM.dp).map(([x, z]) => [Math.round(x * 10) / 10, Math.round(z * 10) / 10]), place };
}
function mesurer(THREE, controles) {
  const courbe = new THREE.CatmullRomCurve3(controles.map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
  const p = courbe.getSpacedPoints(Math.round(courbe.getLength() / LIM.pas)).map((v) => [v.x, v.z]);
  const [x0, x1, z0, z1] = boite(p);
  return { points: p, longueur: longueurDe(p), rayon: Math.min(...rayons(p)), ecart: ecartMin(p), emprise: Math.max(-x0, x1, -z0, z1), depart: dist(p[0], p.at(-1)) };
}
const conforme = (m) => m.longueur >= LIM.longueur[0] && m.longueur <= LIM.longueur[1] && m.rayon >= LIM.rayon + 0.2 && m.ecart >= LIM.ecart + 0.5 && m.emprise <= LIM.emprise && m.depart >= LIM.depart;

// ---- SVG de contrôle : forme réelle mise à l'échelle (gris) et tracé jouable (orange) ----
function ecrireSvg(fichier, reel, jouable, titre) {
  const tout = reel.concat(jouable), [x0, x1, z0, z1] = boite(tout), marge = 40;
  const pts = (p) => p.map(([x, z]) => `${(x - x0 + marge).toFixed(1)},${(z - z0 + marge).toFixed(1)}`).join(' ');
  const l = x1 - x0 + 2 * marge, h = z1 - z0 + 2 * marge;
  fs.writeFileSync(fichier, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${l.toFixed(0)} ${h.toFixed(0)}" width="${Math.min(l, 1000).toFixed(0)}" height="${(Math.min(l, 1000) * h / l).toFixed(0)}"><rect width="100%" height="100%" fill="#fff"/>
<polyline points="${pts(reel)}" fill="none" stroke="#999" stroke-width="5" stroke-linejoin="round"/>
<polyline points="${pts(jouable)}" fill="none" stroke="#ff7a00" stroke-width="2.5" stroke-linejoin="round"/>
<circle cx="${(jouable[0][0] - x0 + marge).toFixed(1)}" cy="${(jouable[0][1] - z0 + marge).toFixed(1)}" r="9" fill="#1a9b3a"/><circle cx="${(jouable.at(-1)[0] - x0 + marge).toFixed(1)}" cy="${(jouable.at(-1)[1] - z0 + marge).toFixed(1)}" r="9" fill="#d11"/>
<text x="10" y="22" font-family="sans-serif" font-size="16">${titre}</text></svg>\n`);
}

function ecrireTrackJs(id, controles, resume) {
  const fichier = path.join(ROOT, 'track.js'), source = fs.readFileSync(fichier, 'utf8');
  const lignes = [];
  for (let i = 0; i < controles.length; i += 8) lignes.push('    ' + controles.slice(i, i + 8).map(([x, z]) => `[${x}, ${z}]`).join(', ') + ',');
  const bloc = `// >>> ${id}\n  // ${resume}\n  ${id}: [\n${lignes.join('\n')}\n  ],\n  // <<< ${id}`;
  const re = new RegExp(`  // >>> ${id}\\n[\\s\\S]*?  // <<< ${id}`);
  if (!re.test(source)) throw new Error(`marqueurs « >>> ${id} » absents de track.js`);
  fs.writeFileSync(fichier, source.replace(re, () => '  ' + bloc));
}

async function traiter(id, options, THREE) {
  const config = ROUTES[id], cache = path.join(ROOT, 'tools/osm', `${id}.json`);
  if (!options.horsLigne) { fs.mkdirSync(path.dirname(cache), { recursive: true }); fs.writeFileSync(cache, await telecharger(id)); }
  const osm = JSON.parse(fs.readFileSync(cache, 'utf8'));
  const projeter = projeteur(config.bbox);
  const graphe = construireGraphe(osm.elements, projeter);
  const chemin = cheminDuReseau(graphe, config, projeter);
  const P = formeReelle(THREE, chemin);
  if (options.svg) { fs.mkdirSync(options.svg, { recursive: true }); ecrireSvg(path.join(options.svg, `${id}_chemin.svg`), P, P.slice(0, 2), `${id} : chemin réel complet (non mis à l'échelle)`); }
  console.log(`${id} : chemin réel ${(longueurDe(P) / 1000).toFixed(2)} km, ${P.length} échantillons`);
  let rvise = LIM.rayonVise, c, mesure, controles, place, cx, cz;
  for (let essai = 0; essai < 12; essai++) {
    c = choisir(P, rvise, config.debutMax);
    if (!c) throw new Error(`${id} : aucune fenêtre ne respecte les contraintes jusqu'à l'échelle 4`);
    ({ controles, place, cx, cz } = controlesDe(c));
    mesure = mesurer(THREE, controles);
    if (conforme(mesure)) break;
    rvise += 1;
  }
  if (!conforme(mesure)) throw new Error(`${id} : contrôles non conformes ${JSON.stringify({ ...mesure, points: undefined })}`);
  // écart à la forme réelle mise à l'échelle, mesuré sur le tracé jouable final
  const reelEchelle = place(c.brut), jouable = mesure.points;
  const ecart = Math.max(...jouable.map((q) => distancePolyligne(q, reelEchelle)));
  const debut = P[c.a], fin = P[Math.min(P.length - 1, c.a + Math.round(LIM.cible / c.s))];
  const versGeo = ([x, z]) => { const [s, w, n, e] = config.bbox, lat0b = (s + n) / 2, lon0b = (w + e) / 2; return [(lat0b - z / EARTH * 180 / Math.PI).toFixed(5), (lon0b + x / (EARTH * Math.cos(lat0b * Math.PI / 180)) * 180 / Math.PI).toFixed(5)]; };
  const adouci = c.deviation > 0.5;
  const resume = `${id} : tronçon (${versGeo(debut)}) -> (${versGeo(fin)}), échelle ${c.s.toFixed(1)}, adoucissement ${adouci ? `oui (rayon visé ${rvise} m, déplacement max ${c.deviation.toFixed(1)} m)` : 'non'}, écart max à la forme réelle mise à l'échelle ${ecart.toFixed(1)} m, longueur ${mesure.longueur.toFixed(0)} m, rayon mini ${mesure.rayon.toFixed(1)} m, ${controles.length} points`;
  console.log(resume);
  if (!options.sansEcrire) ecrireTrackJs(id, controles, resume);
  if (options.svg) { fs.mkdirSync(options.svg, { recursive: true }); ecrireSvg(path.join(options.svg, `${id}.svg`), reelEchelle, jouable, resume.slice(0, 110)); }
  // Transformation du repère OSM projeté (m depuis le centre de la bbox, x est, z sud) vers le repère du jeu : g = Rot(angle) * (s * p) - décalage. Le décor réel s'y plie (tools/extraire_decor.js).
  const transform = { centre: [(config.bbox[0] + config.bbox[2]) / 2, (config.bbox[1] + config.bbox[3]) / 2], terre: EARTH, echelle: c.s, angle: c.angle, decalage: [cx, cz] };
  return { transform, controles, reel: reelEchelle, lisse: place(c.lisse), id, echelle: c.s, adouci, deviation: c.deviation, ecart, longueur: mesure.longueur, rayon: mesure.rayon, ecartSoi: mesure.ecart, emprise: mesure.emprise, points: controles.length, debut: versGeo(debut), fin: versGeo(fin) };
}

async function main() {
  const args = process.argv.slice(2), iSvg = args.indexOf('--svg'), cible = args.find((a, i) => !a.startsWith('--') && (iSvg < 0 || i !== iSvg + 1));
  const options = { horsLigne: args.includes('--hors-ligne'), sansEcrire: args.includes('--sans-ecrire'), svg: iSvg >= 0 ? args[iSvg + 1] : null };
  if (!cible || (cible !== 'tout' && !ROUTES[cible])) { console.error(`usage : extraire_route.js <${Object.keys(ROUTES).join('|')}|tout> [--hors-ligne] [--svg <dossier>] [--sans-ecrire]`); process.exit(2); }
  const THREE = await import(pathToFileURL(path.join(ROOT, 'vendor/three/build/three.module.js')));
  const rapports = [];
  for (const id of cible === 'tout' ? Object.keys(ROUTES) : [cible]) rapports.push(await traiter(id, options, THREE));
  console.log(JSON.stringify(rapports.map(({ transform, controles, reel, lisse, ...reste }) => reste), null, 1));
}
module.exports = { traiter, telecharger, ROUTES, projeteur, tourner, EARTH, USER_AGENT, ENDPOINTS, pause, douglasPeucker, distancePolyligne };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
