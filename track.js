// Piste du jeu : partagée par le navigateur (script classique, THREE global), le serveur et les tests (vm avec THREE injecté).
const trackWidth = 16;
const sampleCount = 800;

function buildTrack() {
  const wrapIndex = (index) => ((index % sampleCount) + sampleCount) % sampleCount;
  const controlPoints = [
    [0, -300], [180, -320], [330, -220], [300, -60], [380, 90], [300, 260], [120, 230],
    [40, 330], [-140, 340], [-300, 240], [-250, 80], [-360, -60], [-300, -230], [-150, -200],
  ].map(([x, z]) => new THREE.Vector3(x, 0, z));
  const curve = new THREE.CatmullRomCurve3(controlPoints, true, 'centripetal');
  const points = curve.getSpacedPoints(sampleCount).slice(0, sampleCount);
  const tangents = points.map((_, i) => points[wrapIndex(i + 1)].clone().sub(points[wrapIndex(i - 1)]).normalize());
  const length = points.reduce((total, point, i) => total + point.distanceTo(points[wrapIndex(i + 1)]), 0);
  return { points, tangents, length, closed: true };
}

// Sprints : tracés OUVERTS (A vers B, un seul passage) par carte. Points de contrôle (x, z) en m, Catmull-Rom centripète.
// Emprise : |x| et |z| <= 850 (sol de 2400 m, décor à <= ~260 m de la piste, brume à 900 m). Longueur ~2,3 km, rayon mini >= 25 m,
// aucun passage à moins de 40 m de soi-même. Forêt : sinueux. Ville : lignes droites et coins à 90° adoucis. Désert : grandes courbes, longue droite d'entrée.
const sprintControls = {
  foret: [[-468, -468], [-374, -403], [-310, -302], [-209, -274], [-122, -338], [-29, -288], [0, -180], [-65, -86], [-166, -43], [-238, 43], [-180, 137],
    [-72, 144], [29, 86], [122, 108], [180, 202], [137, 302], [216, 374], [331, 338], [403, 252], [461, 144], [504, 43]],
  ville: [[-520, -650], [-300, -650], [-250, -650], [-200, -640], [-170, -610], [-160, -570], [-160, -300], [-150, -265], [-120, -240], [-80, -230], [200, -230],
    [240, -220], [265, -190], [270, -150], [270, 150], [280, 190], [310, 215], [350, 225], [600, 225], [640, 235], [665, 265], [670, 305], [670, 650]],
  desert: [[-480, -650], [-200, -650], [50, -650], [280, -600], [440, -450], [490, -230], [400, -20], [200, 110], [-40, 150], [-260, 260], [-350, 400], [-330, 500]],
};
// Cartes réelles (forme vue du ciel d'une vraie route, mise à l'échelle, sans relief) : blocs générés par tools/extraire_route.js, ne pas les éditer à la main.
// Repère : x = est, z = sud (nord = -z). Données © contributeurs OpenStreetMap (ODbL).
const realControls = {
  // >>> turini
  // turini : tronçon (43.97344,7.38048) -> (43.96411,7.37643), échelle 1.3, adoucissement oui (rayon visé 27.5 m, déplacement max 14.5 m), écart max à la forme réelle mise à l'échelle 14.8 m, longueur 2683 m, rayon mini 26.1 m, 91 points
  turini: [
    [410.3, -674.2], [390.6, -652.1], [369.7, -640.9], [289.4, -648.2], [182, -620.9], [135.5, -579], [71.4, -546.3], [37.8, -533.4],
    [23.7, -518.5], [21.2, -503.8], [28.1, -487.5], [40.1, -478.6], [78, -461.1], [86.5, -452.8], [91.4, -441.9], [92, -429.9],
    [88.4, -418.5], [62.5, -378.2], [58.4, -367], [59.4, -346.2], [67.9, -327], [80.8, -310.6], [107, -290.5], [132.4, -274.6],
    [179.2, -254.5], [191.7, -238], [193.9, -220.4], [183.8, -189.2], [186, -159.5], [182.5, -148.1], [175, -138.9], [164.6, -133.1],
    [149.8, -131.2], [90.9, -141.9], [55, -140.7], [23.9, -129.9], [-13.6, -105.3], [-39.6, -98.8], [-62.1, -106.3], [-94.1, -133.2],
    [-115.1, -144.7], [-141.4, -150.5], [-165.1, -148.5], [-187.8, -134.4], [-199.9, -117.3], [-211.4, -92.9], [-224.8, -81.1], [-242, -76.7],
    [-283.8, -79.9], [-303.3, -72.9], [-339, -28.7], [-399, 20.9], [-408.6, 36], [-409.2, 53.7], [-401, 69.4], [-383.3, 80.6],
    [-344.9, 97.5], [-330.6, 112.6], [-326.1, 126.8], [-319.5, 198.4], [-313.5, 212], [-300.4, 224.1], [-277, 227], [-257.7, 219.1],
    [-233.4, 196.9], [-201.8, 157], [-183.2, 147.6], [-171.3, 147.7], [-160.2, 152], [-142.2, 167.7], [-108.3, 179.6], [-95.5, 191.8],
    [-76.8, 245.4], [-52.7, 271.9], [-44.7, 288], [-43.1, 302.8], [-51.8, 337.6], [-45.2, 360.5], [-30.5, 383], [13.4, 419.3],
    [22.1, 438.1], [17.1, 461.1], [-20.8, 507.5], [-28.8, 529.8], [-31.8, 553.6], [-28.5, 571.2], [-17.2, 595.7], [0.8, 619.7],
    [5.3, 633.8], [2.9, 651.5], [-11.2, 674.2],
  ],
  // <<< turini
  // >>> monaco
  // monaco : tronçon (43.73695,7.42152) -> (43.73726,7.42577), échelle 1.3, adoucissement oui (rayon visé 27.5 m, déplacement max 9.9 m), écart max à la forme réelle mise à l'échelle 9.7 m, longueur 2160 m, rayon mini 28.4 m, 47 points
  monaco: [
    [-461.7, 298.4], [-439.6, 290.4], [-388.8, 286.5], [-320.8, 274.8], [-179.3, 234.9], [-104.9, 225.7], [-4, 179.7], [68, 159.1],
    [95, 159.2], [121.5, 154.4], [143.8, 145.6], [161.4, 134.2], [181.4, 116.1], [197.1, 94.2], [202.1, 77], [201.4, 56.1],
    [195.7, 29.7], [183.4, 2.5], [142.4, -36.9], [133.7, -49.1], [129.3, -63.4], [131.9, -81], [144.4, -104.9], [276.4, -283.4],
    [286, -290.4], [300.5, -294.1], [315, -291], [335.5, -273.9], [349.6, -269], [364.3, -271.3], [424.1, -298.2], [444.5, -294.4],
    [453.5, -286.7], [459.4, -276.3], [461.7, -255.5], [457.4, -180.7], [449.2, -121.3], [429.6, -55.2], [399.7, 6.9], [369.5, 51.6],
    [331.8, 94.4], [291.2, 129.9], [246.5, 160.1], [156.2, 207.5], [125.8, 220.3], [65.3, 237.7], [-17.9, 252.7],
  ],
  // <<< monaco
  // >>> tichka
  // tichka : tronçon (31.32850,-7.37845) -> (31.33994,-7.39101), échelle 1.0, adoucissement oui (rayon visé 26.5 m, déplacement max 1.3 m), écart max à la forme réelle mise à l'échelle 3.6 m, longueur 2428 m, rayon mini 26.2 m, 58 points
  tichka: [
    [525.5, 609.5], [543.8, 599.9], [561.6, 601.9], [573.3, 610.8], [592.6, 641.2], [604.9, 654.2], [627.4, 661.9], [647.7, 657.3],
    [663.3, 643.7], [668, 623.6], [663, 600.1], [640.7, 544.4], [619.4, 508.4], [597.8, 492.7], [574.4, 488.4], [517.7, 492.8],
    [503.4, 488.5], [492.4, 478.5], [485.5, 465.3], [483.7, 453.4], [490.7, 400], [486.2, 340.2], [467.7, 185.3], [458.1, 157],
    [445.3, 140.5], [425.7, 126.8], [260.3, 63.9], [238.9, 53.1], [222.5, 40.1], [213, 21.5], [210.7, 6.8], [225.3, -57.4],
    [226, -75.3], [218.1, -107.3], [201.1, -131.8], [163.2, -165.9], [143.2, -179.1], [56.5, -202.8], [32.3, -214.4], [17.1, -232.7],
    [-19.1, -308.4], [-36.8, -324.4], [-222.7, -400.6], [-240.5, -401.6], [-256.7, -394.1], [-298.1, -342.9], [-336.7, -314.5], [-359.8, -308.8],
    [-380.1, -312.7], [-396.5, -325.6], [-430.1, -371.7], [-440.8, -382], [-528, -428.5], [-628, -540.2], [-641.9, -559.7], [-652, -581.5],
    [-660.1, -640.9], [-668.1, -661.9],
  ],
  // <<< tichka
  // >>> mulholland
  // mulholland : tronçon (34.12189,-118.37588) -> (34.12828,-118.36337), échelle 1.0, adoucissement oui (rayon visé 26.5 m, déplacement max 1.5 m), écart max à la forme réelle mise à l'échelle 2.9 m, longueur 2477 m, rayon mini 25.5 m, 76 points
  mulholland: [
    [-576, 511.2], [-558.4, 500.6], [-552.4, 490.2], [-550.4, 478.5], [-553.6, 457.8], [-571.3, 410.2], [-572.7, 392.3], [-569.6, 374.6],
    [-560.3, 355.9], [-548.7, 342.1], [-529.6, 327.7], [-494.8, 310.5], [-484, 300.1], [-474, 281.6], [-471.1, 264], [-474.6, 204.1],
    [-472, 180.3], [-461.4, 155.6], [-438, 124.4], [-425.2, 97.4], [-409.7, -3.2], [-402.1, -22.6], [-389.3, -35.1], [-376, -41.8],
    [-358.4, -45.4], [-337.5, -44.3], [-311.4, -30], [-283.7, 1.2], [-260.9, 7.8], [-199.4, -4.8], [-187.2, -13.4], [-180.1, -26.5],
    [-179.2, -41.4], [-184.9, -89], [-216.5, -192.2], [-214.5, -206.9], [-201.8, -230.6], [-202, -248.3], [-210.6, -263.9], [-281.8, -323.5],
    [-287.2, -337.4], [-290.4, -373.2], [-307, -414.9], [-320.7, -430.7], [-350.4, -450.9], [-358.8, -463.2], [-358.2, -483.7], [-344.2, -498.9],
    [-270.3, -511], [-255.4, -510.7], [-244.2, -506.6], [-175, -444.6], [-154.5, -422.7], [-136, -395.4], [-126.6, -387.9], [-118.4, -384.6],
    [-49.6, -378.7], [-30.8, -369.9], [-21.6, -354.7], [-19.2, -330.9], [-15, -319.7], [-7.2, -310.8], [6.4, -304.5], [30.1, -302],
    [77.3, -310.5], [122.3, -312], [165.5, -324.2], [183.4, -324.7], [205.6, -316], [236.7, -283.6], [252.2, -274.8], [330, -273.7],
    [362.6, -268.6], [483.3, -232.5], [547, -206.1], [576, -199],
  ],
  // <<< mulholland
};
Object.assign(sprintControls, realControls);
const sprintSpacing = 3;

// Cartes proposées à l'écran et au serveur (ordre d'affichage). `style` = ambiance de décor à réutiliser (foret | ville | desert).
// kind 'base' : carte d'ambiance, avec circuit ET sprint ; kind 'reel' : forme d'une vraie route, SPRINT SEUL (pas de circuit, pas de mode frappe :
// le serveur ramène une carte réelle sur son `style` dès que le format n'est pas 'sprint'). `source` : attribution ODbL à afficher dans les crédits.
const osmSource = '© contributeurs OpenStreetMap (ODbL)';
const trackMaps = [
  { id: 'foret', label: 'Forêt', style: 'foret', kind: 'base', place: null, source: null },
  { id: 'ville', label: 'Ville', style: 'ville', kind: 'base', place: null, source: null },
  { id: 'desert', label: 'Désert', style: 'desert', kind: 'base', place: null, source: null },
  { id: 'turini', label: 'Col de Turini', style: 'foret', kind: 'reel', place: 'France', source: osmSource },
  { id: 'monaco', label: 'Monaco', style: 'ville', kind: 'reel', place: 'Monaco', source: osmSource },
  { id: 'tichka', label: "Tizi n'Tichka", style: 'desert', kind: 'reel', place: 'Maroc', source: osmSource },
  { id: 'mulholland', label: 'Mulholland Drive', style: 'ville', kind: 'reel', place: 'Los Angeles', source: osmSource },
];

function buildSprint(map) {
  if (!sprintControls[map]) throw new Error(`sprint inconnu : ${map}`);
  const curve = new THREE.CatmullRomCurve3(sprintControls[map].map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
  const points = curve.getSpacedPoints(Math.round(curve.getLength() / sprintSpacing));
  const last = points.length - 1;
  const tangents = points.map((_, i) => points[Math.min(i + 1, last)].clone().sub(points[Math.max(i - 1, 0)]).normalize());
  const length = points.reduce((total, point, i) => (i ? total + point.distanceTo(points[i - 1]) : 0), 0);
  return { points, tangents, length, closed: false, map };
}

// Barrières latérales d'une piste : où le bord de la route est un mur (partagé navigateur / serveur / tests, déterministe).
// Forme : liste de { side: -1 | 1 | 0, i0, i1, kind } ; i0..i1 = indices de `track.points` (inclus) ; side = signe de `lateral` d'arcade.js
// (+1 = côté (-tz, tx) de la tangente, la droite de la piste) ; kind = 'wall' (immeubles, murets, tunnel) | 'guardrail' (glissière côté vallée) | 'end'
// (mur d'extrémité d'un sprint : side 0, un intervalle d'un seul indice à chaque bout ; arcade.js le joue toujours, il n'est là que pour le dessin).
// Hors de ces intervalles le bord est franchissable (accotement puis hors piste, voir arcade.js).
// `map` : id de carte, ou son style (foret | ville | desert) pour un circuit. Cartes de base : ville = murs des deux côtés partout, foret et desert = rien.
// Carte réelle : `realBarriers` = le champ `barriers` de assets/maps/<id>.json (le serveur le lit sur disque ; le navigateur l'a avec le décor qu'il charge
// déjà, ou le reçoit dans le message `race` du lobby) ; sans lui, erreur plutôt qu'un bord sans barrière en silence.
function trackBarriers(track, map, realBarriers) {
  const info = trackMaps.find((m) => m.id === map);
  if (!info) throw new Error(`carte inconnue : ${map}`);
  const n = track.points.length;
  const ends = track.closed === false ? [{ side: 0, i0: 0, i1: 0, kind: 'end' }, { side: 0, i0: n - 1, i1: n - 1, kind: 'end' }] : [];
  if (info.kind === 'reel') {
    if (!Array.isArray(realBarriers)) throw new Error(`barrières de ${map} absentes (assets/maps/${map}.json : champ barriers)`);
    return [...realBarriers.map(({ side, i0, i1, kind }) => ({ side, i0, i1, kind })), ...ends];
  }
  return [...(info.id === 'ville' ? [-1, 1].map((side) => ({ side, i0: 0, i1: n - 1, kind: 'wall' })) : []), ...ends];
}
