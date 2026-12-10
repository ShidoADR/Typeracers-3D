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
const sprintSpacing = 3;

function buildSprint(map) {
  if (!sprintControls[map]) throw new Error(`sprint inconnu : ${map}`);
  const curve = new THREE.CatmullRomCurve3(sprintControls[map].map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
  const points = curve.getSpacedPoints(Math.round(curve.getLength() / sprintSpacing));
  const last = points.length - 1;
  const tangents = points.map((_, i) => points[Math.min(i + 1, last)].clone().sub(points[Math.max(i - 1, 0)]).normalize());
  const length = points.reduce((total, point, i) => (i ? total + point.distanceTo(points[i - 1]) : 0), 0);
  return { points, tangents, length, closed: false, map };
}
