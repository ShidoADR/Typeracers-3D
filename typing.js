const keyEquivalents = [[/[‘’ʼ]/g, "'"], [/[«»“”]/g, '"'], [/[  ]/g, ' ']];
const normalizeKey = (character) => keyEquivalents.reduce((text, [pattern, plain]) => text.replace(pattern, plain), character).normalize('NFD').replace(/[̀-ͯ]/g, '');
const matchesKey = (typed, expected) => typed === expected || normalizeKey(typed) === normalizeKey(expected);

const customTextMin = 50;
const customTextMax = 800;
// Texte collé par le joueur : espaces unifiés, puis on ne garde que ce que le clavier sait saisir
// (ASCII imprimable, ou un caractère que normalizeKey y ramène : accents, apostrophes et guillemets typographiques).
const normalizeCustomText = (raw) => typeof raw !== 'string' ? '' : Array.from(raw.normalize('NFC').replace(/\s+/g, ' '))
  .filter((character) => /^[ -~]$/.test(normalizeKey(character))).join('').replace(/ +/g, ' ').trim();

// Classement de la course : non classés en dernier, arrivés d'abord, puis progression `typed`.
// À égalité, l'ordre des voitures, le même au serveur et sur chaque poste : rien de local (comme la
// distance animée) ne doit départager, sinon chaque poste a son classement et sa durée de crevaison.
function ranking(race) {
  return [...race.cars].sort((a, b) => {
    if (a.unranked !== b.unranked) return a.unranked ? 1 : -1;
    if (a.finished && b.finished) return a.finishTime - b.finishTime;
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    return b.typed - a.typed;
  });
}

// Durée de crevaison : fixe, ou « rattrapage » (premier = max, dernier = 0, linéaire entre les deux).
const catchUpMaxSeconds = 5;
function punctureDuration(race, car) {
  if (race.punctureMode !== 'rattrapage') return race.punctureSeconds;
  const count = race.cars.length;
  if (count <= 1) return catchUpMaxSeconds;
  const rank = ranking(race).indexOf(car);
  return Math.round(catchUpMaxSeconds * (count - 1 - rank) / (count - 1) * 10) / 10;
}

function typeCharacter(race, car, character) {
  if (race.countdown > 0 || car.finished || car.penalty > 0) return 'locked';
  if (!matchesKey(character, race.text[car.typed])) {
    car.penalty = car.penaltySpan = punctureDuration(race, car);
    car.punctures++;
    car.streak = 0;
    car.mistake = character;
    return 'puncture';
  }
  car.typed++;
  car.streak++;
  if (car.typed === race.text.length) {
    car.finished = true;
    car.finishTime = race.time;
  }
  return 'hit';
}

if (typeof module !== 'undefined') module.exports = { catchUpMaxSeconds, ranking, punctureDuration, normalizeKey, matchesKey, typeCharacter, customTextMin, customTextMax, normalizeCustomText };
