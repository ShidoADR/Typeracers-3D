// Calculs purs du bilan de fin de course (client et tests). Temps en secondes depuis le départ.
// Dispositions : rangées affichées, et touche qu'un chiffre tape (AZERTY : le chiffre est en majuscule sur la rangée du haut).
const azertyTop = ['&', 'é', '"', "'", '(', '-', 'è', '_', 'ç', 'à'];
const layouts = {
  azerty: { rows: [azertyTop, [...'azertyuiop'], [...'qsdfghjklm'], [...'wxcvbn'], ['space']], digits: Object.fromEntries([...'1234567890'].map((digit, i) => [digit, azertyTop[i]])) },
  qwerty: { rows: [[...'1234567890'], [...'qwertyuiop'], [...'asdfghjkl'], [...'zxcvbnm'], ['space']], digits: {} },
};
const stripAccents = (character) => character.normalize('NFD').replace(/[̀-ͯ]/g, '');

// Disposition par défaut d'après la lettre que donne la touche physique KeyQ (navigator.keyboard.getLayoutMap().get('KeyQ')).
const layoutFromKeyQ = (letter) => (letter === 'a' ? 'azerty' : 'qwerty');

// Touche d'un caractère attendu : majuscule et accent ramenés à leur touche, sinon 'other'.
function keyFor(character, layout = 'qwerty') {
  const { rows, digits } = layouts[layout];
  const lower = character.toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/[«»“”]/g, '"');
  if (lower === ' ') return 'space';
  const ids = rows.flat();
  if (digits[lower]) return digits[lower];
  if (ids.includes(lower)) return lower;
  const plain = stripAccents(lower);
  return ids.includes(plain) ? plain : 'other';
}

// Compte des crevaisons par touche + les n plus ratées (hors 'other', rendu à part).
function missedKeys(expectedCharacters, layout = 'qwerty', top = 3) {
  const counts = {};
  for (const character of expectedCharacters) {
    const key = keyFor(character, layout);
    counts[key] = (counts[key] || 0) + 1;
  }
  const worst = Object.entries(counts).filter(([key]) => key !== 'other').sort((a, b) => b[1] - a[1]).slice(0, top);
  return { counts, worst, others: counts.other || 0 };
}

// Mots/min en fenêtre glissante (même définition que typingSpeed : 5 caractères = 1 mot).
// hitTimes[i] = instant de la bonne frappe du caractère i ; moyenne sur [0, endTime].
function speedCurve(hitTimes, endTime, windowSeconds = 3, step = 0.5) {
  const points = [];
  let from = 0;
  let to = 0;
  for (let t = step; t <= endTime + 1e-9; t += step) {
    while (to < hitTimes.length && hitTimes[to] <= t) to++;
    while (hitTimes[from] <= t - windowSeconds) from++;
    points.push({ t, wpm: Math.round((to - from) / 5 / (Math.min(t, windowSeconds) / 60)) });
  }
  const average = endTime > 0 ? Math.round(hitTimes.length / 5 / (endTime / 60)) : 0;
  return { points, average, peak: Math.max(0, ...points.map((point) => point.wpm)) };
}

// Les n mots au temps par caractère le plus long, en ms/caractère. Le 1er caractère n'a pas de durée (réaction au départ).
function slowestWords(text, hitTimes, top = 3) {
  const best = {};
  for (const match of text.matchAll(/\S+/g)) {
    const first = Math.max(1, match.index);
    const last = Math.min(match.index + match[0].length, hitTimes.length) - 1;
    if (last < first) continue;
    const msPerCharacter = Math.round((1000 * (hitTimes[last] - hitTimes[first - 1])) / (last - first + 1));
    if (!(msPerCharacter <= (best[match[0]] ?? -1))) best[match[0]] = msPerCharacter;
  }
  return Object.entries(best).sort((a, b) => b[1] - a[1]).slice(0, top).map(([word, msPerCharacter]) => ({ word, msPerCharacter }));
}

if (typeof module !== 'undefined') module.exports = { layouts, layoutFromKeyQ, keyFor, missedKeys, speedCurve, slowestWords };
