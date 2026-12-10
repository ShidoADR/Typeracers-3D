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
  return { points, tangents, length };
}
