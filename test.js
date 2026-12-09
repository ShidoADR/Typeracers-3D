const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { server, corpus: liveCorpus, drawRaceText, looksInhuman, replayKey } = require('./server');
const { punctureDuration, normalizeKey, matchesKey, normalizeCustomText, customTextMin, customTextMax } = require('./typing');
const { layoutFromKeyQ, keyFor, missedKeys, speedCurve, slowestWords } = require('./stats');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let simulation;
async function loadSimulation() {
  if (simulation) return simulation;
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const threeUrl = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
  const scripts = [...html.matchAll(/<script(?: id="simulation")?>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  new Function(scripts.join('\n'));
  const context = vm.createContext({});
  vm.runInContext(await (await fetch(threeUrl)).text(), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'typing.js'), 'utf8'), context);
  vm.runInContext(`${scripts[0]}; track = buildTrack(); globalThis.api = { createCar, stepRace, typeCharacter, pressKey, adoptRemoteCar };`, context);
  simulation = context.api;
  return simulation;
}

async function checkPunctureRule() {
  const { createCar, stepRace, typeCharacter } = await loadSimulation();
  const dt = 1 / 60;
  const car = createCar({ id: 'me', lane: 0 });
  const race = { text: 'abc', startAt: 1000, punctureSeconds: 2, countdown: Infinity, time: 0, cars: [car] };
  let now = 0;
  const advance = (seconds) => {
    for (let elapsed = 0; elapsed < seconds; elapsed += dt) {
      now += dt * 1000;
      stepRace(race, now, dt, 'me');
    }
  };

  advance(0.5);
  assert.equal(typeCharacter(race, car, 'a'), 'locked', 'clavier bloqué pendant le compte à rebours');
  advance(0.6);
  assert.equal(typeCharacter(race, car, 'a'), 'hit');
  assert.equal(typeCharacter(race, car, '#'), 'puncture');
  advance(1.9);
  assert.equal(typeCharacter(race, car, 'b'), 'locked', 'toujours bloqué avant 2 s');
  assert(car.speed < 1, 'voiture à l’arrêt pendant la crevaison');
  advance(0.2);
  assert.equal(typeCharacter(race, car, 'b'), 'hit', 'clavier débloqué après 2 s');
  assert.equal(typeCharacter(race, car, 'c'), 'hit');
  assert(car.finished && car.punctures === 1);
  assert.equal(car.streak, 2, 'la série repart de zéro après une crevaison');
  const accented = createCar({ id: 'me', lane: 0 });
  const accentRace = { text: 'été', startAt: 0, punctureSeconds: 2, countdown: 0, time: 1, cars: [accented] };
  const outcomes = ['e', 't', 'é'].map((key) => typeCharacter(accentRace, accented, key));
  assert.deepEqual(outcomes, ['hit', 'hit', 'hit'], `les accents sont facultatifs : ${outcomes}`);
}

function checkKeyNormalization() {
  assert(matchesKey('\u2019', "'") && matchesKey("'", '\u2019'), 'apostrophe typographique');
  assert(matchesKey('\u00a0', ' ') && matchesKey('\u202f', ' '), 'espaces insécables');
  assert(matchesKey('\u00ab', '"') && matchesKey('\u00bb', '"') && matchesKey('"', '\u201c'), 'guillemets');
  assert(matchesKey('e', '\u00e9') && !matchesKey('E', 'e') && !matchesKey('a', 'b'), 'accents tolérés, casse et lettres exigées');
  assert.equal(normalizeKey('\u2019'), "'");
}

function checkServerReplay() {
  const race = { text: 'abc', startAt: 1000, punctureSeconds: 2 };
  const car = { typed: 0, punctures: 0, penaltyUntil: 0, finished: false, finishTime: 0 };
  replayKey(race, car, 'a', 500);
  assert.equal(car.typed, 0, 'frappe avant le départ ignorée');
  replayKey(race, car, 'a', 1500);
  replayKey(race, car, '#', 1600);
  assert.deepEqual([car.typed, car.punctures, car.penaltyUntil], [1, 1, 3600], 'erreur : crevaison chronométrée par le serveur');
  replayKey(race, car, 'b', 2000);
  assert.deepEqual([car.typed, car.punctures], [1, 1], 'frappe ignorée pendant la crevaison');
  replayKey(race, car, 'b', 3400);
  replayKey(race, car, 'c', 3500);
  assert(car.finished && car.typed === 3 && car.finishTime === 2.5, 'temps = heure serveur de la dernière frappe − départ');
}

function checkCatchUpMode() {
  const makeRace = (mode, max, typed) => ({ text: 'abcdefghij', startAt: 1000, punctureSeconds: max, punctureMode: mode, cars: typed.map((count) => ({ typed: count, punctures: 0, penaltyUntil: 0, finished: false, finishTime: 0, unranked: false })) });
  const five = makeRace('rattrapage', 2, [8, 6, 4, 2, 0]);
  assert.deepEqual(five.cars.map((car) => punctureDuration(five, car)), [5, 3.8, 2.5, 1.3, 0], 'rattrapage : linéaire du premier au dernier, au dixième');
  const solo = makeRace('rattrapage', 2, [0]);
  assert.equal(punctureDuration(solo, solo.cars[0]), 5, 'seul en course : durée max');
  const fixed = makeRace('fixe', 3, [8, 0]);
  assert.deepEqual(fixed.cars.map((car) => punctureDuration(fixed, car)), [3, 3], 'mode fixe inchangé');
  const racing = makeRace('rattrapage', 2, [5, 1]);
  const [leader, last] = racing.cars;
  replayKey(racing, leader, '#', 1500);
  assert.equal(leader.penaltyUntil, 6500, 'le premier prend la durée max');
  replayKey(racing, last, '#', 1500);
  assert.deepEqual([last.punctures, last.penaltyUntil], [1, 1500], 'le dernier : faute comptée, aucun blocage');
  replayKey(racing, last, 'b', 1600);
  assert.equal(last.typed, 2, 'le dernier retape tout de suite');
}

// Un poste et le serveur jouent la même course en rattrapage : le poste ne voit les autres qu'avec retard,
// et départage les égalités à sa façon. Le joueur doit vivre la crevaison que le serveur a décidée,
// celle que voient tous les autres postes, sans qu'une seule de ses frappes soit perdue en route.
async function checkClientMatchesServer() {
  const { createCar, stepRace, pressKey, adoptRemoteCar } = await loadSimulation();
  const text = 'abcdefghij';
  const play = (clientTyped, serverTyped, clientDistances) => {
    const rules = { text, startAt: 0, punctureSeconds: 2, punctureMode: 'rattrapage' };
    const server = { ...rules, cars: serverTyped.map((typed, i) => ({ id: i ? `rival${i}` : 'me', typed, punctures: 0, penaltyUntil: 0, penaltySpan: 0, finished: false, finishTime: 0, unranked: false })) };
    const client = { ...rules, countdown: Infinity, time: 0, cars: server.cars.map(({ id }, i) => Object.assign(createCar({ id, lane: i * 3 }), { typed: clientTyped[i], distance: clientDistances[i] })) };
    const [me, serverMe] = [client.cars[0], server.cars[0]];
    let now = 10000;
    stepRace(client, now, 0, 'me');
    const press = (key) => {
      if (pressKey(client, me, key) !== 'locked') replayKey(server, serverMe, key, now);
      adoptRemoteCar(me, JSON.parse(JSON.stringify(serverMe)), 'me');
    };
    const wait = (seconds) => {
      for (let step = 0; step < Math.round(seconds * 100); step++) stepRace(client, (now += 10), 0.01, 'me');
    };
    return { me, serverMe, press, wait, serverPenalty: () => Math.max(0, (serverMe.penaltyUntil - now) / 1000) };
  };

  // Le poste voit encore le rival derrière lui (5 s), le serveur le sait déjà devant (0 s).
  const late = play([3, 2], [3, 4], [0, 0]);
  late.press('#');
  late.wait(0.5);
  assert.equal(late.me.penalty, late.serverPenalty(), `crevaison du joueur : ${late.me.penalty} s sur son poste, ${late.serverPenalty()} s pour le serveur et les autres postes`);
  late.press('d');
  assert.equal(late.me.typed, late.serverMe.typed, 'frappe acceptée des deux côtés');

  // Égalité : le poste départageait par la distance animée, le serveur n'en a pas.
  const tied = play([3, 3], [3, 3], [10, 12]);
  tied.press('#');
  assert.equal(tied.me.penaltySpan, tied.serverMe.penaltySpan, `à égalité, même durée prévue sur le poste (${tied.me.penaltySpan} s) qu'au serveur (${tied.serverMe.penaltySpan} s)`);
  for (let i = 0; i < 12; i++) {
    tied.wait(0.7);
    tied.press(text[tied.me.typed]);
  }
  assert.deepEqual([tied.me.typed, tied.me.punctures], [tied.serverMe.typed, tied.serverMe.punctures], `progression : ${tied.me.typed} sur le poste, ${tied.serverMe.typed} au serveur`);
}

// La série (et le turbo) d'un autre pilote : celle du serveur, pas une reconstitution entre deux diffusions.
async function checkRemoteStreak() {
  const { createCar, adoptRemoteCar } = await loadSimulation();
  const rival = createCar({ id: 'rival', lane: 0, typed: 3, streak: 3 });
  adoptRemoteCar(rival, { typed: 5, punctures: 1, penaltyUntil: 0, penaltySpan: 0, finished: false, finishTime: 0, unranked: false, streak: 2 }, 'me');
  assert.equal(rival.streak, 2, `faute puis deux frappes dans la même diffusion : série ${rival.streak}, 2 au serveur`);
}

function checkPlausibility() {
  const at = (count, interval, jitter = 0) => Array.from({ length: count }, (_, i) => Math.round(i * interval + (i % 2) * jitter));
  assert(looksInhuman(at(60, 40)), '25 frappes/s soutenues : non classé');
  assert(looksInhuman(at(40, 150)), 'intervalles strictement réguliers : non classé');
  assert(!looksInhuman(at(100, 100, 60)), 'rythme humain alterné : classé');
  assert(!looksInhuman(at(41, 50, 30)), '20 frappes/s irrégulières : classé');
  assert(!looksInhuman(at(10, 10)), 'trop peu de frappes pour juger');
}

async function join(base, name, room) {
  const response = await fetch(`${base}/events?name=${name}&room=${room}`);
  if (response.status !== 200) return { status: response.status };
  const reader = response.body.getReader();
  let received = '';
  while (!received.includes('\n\n')) received += Buffer.from((await reader.read()).value).toString();
  reader.read().catch(() => {});
  return { ...JSON.parse(received.match(/data: (.*)/)[1]), leave: () => reader.cancel() };
}

async function checkNetworkRace() {
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const get = async (route) => (await fetch(base + route)).json();

  const ana = await join(base, 'Ana', 'new');
  const bao = await join(base, 'Bao', `${ana.roomId}&color=${0xb04dff}&model=buggy`);
  const cy = await join(base, 'Cy', `${ana.roomId}&color=${0xb04dff}&model=fusee`);
  const solo = await join(base, 'Solo', 'solo&map=ville');
  for (const model of ['moto', 'trottinette', 'f1']) {
    const rider = await join(base, 'Pilote', `solo&model=${model}`);
    const car = (await get(`/state?room=${rider.roomId}`)).cars.find((c) => c.id === rider.id);
    assert.equal(car.model, model, `le véhicule ${model} est accepté par le serveur`);
  }
  assert.equal((await join(base, 'Zed', 'inexistante')).status, 404, 'une course fermée ne se rejoint pas');
  assert.equal((await join(base, 'Zed', solo.roomId)).status, 503, 'une course solo ne se rejoint pas');

  const listed = await get('/rooms');
  assert.deepEqual(listed.map((room) => [room.host, room.players]), [['Ana', 3]], 'seule la course ouverte est listée');
  let soloState = await get(`/state?room=${solo.roomId}`);
  for (let waited = 0; soloState.startAt === 0 && waited < 12000; waited += 100) {
    await pause(100);
    soloState = await get(`/state?room=${solo.roomId}`);
  }
  assert(soloState.startAt > 0 && soloState.cars.length === 5, 'le solo démarre tout seul avec 4 bots');
  assert.equal(soloState.map, 'ville', 'la carte choisie à la création est celle de la course');

  assert.equal((await post('/start', { token: bao.token })).status, 409, 'seul l’hôte lance la course');
  assert.equal((await post('/settings', { token: bao.token, botsEnabled: false })).status, 409, 'seul l’hôte règle la course');
  for (const forged of [{}, { token: ana.id }, { id: ana.id }, { token: 'x' }]) {
    assert.equal((await post('/start', forged)).status, 409, 'start refusé sans jeton valide');
    assert.equal((await post('/settings', { ...forged, botsEnabled: false })).status, 409, 'settings refusé sans jeton valide');
  }
  assert(!JSON.stringify(await get(`/state?room=${ana.roomId}`)).includes(ana.token), 'le jeton n’est jamais diffusé');
  await post('/settings', { token: ana.token, punctureSeconds: 3 });
  await post('/settings', { token: ana.token, punctureSeconds: 999 });
  assert.equal((await get(`/state?room=${ana.roomId}`)).punctureSeconds, 3, 'durée de crevaison réglable, valeurs hors liste refusées');
  assert.equal((await get(`/state?room=${ana.roomId}`)).punctureMode, 'fixe', 'mode de crevaison fixe par défaut');
  assert.equal((await post('/settings', { token: bao.token, punctureMode: 'rattrapage' })).status, 409, 'un invité ne change pas le mode');
  await post('/settings', { token: ana.token, punctureMode: 'rattrapage' });
  assert.equal((await get(`/state?room=${ana.roomId}`)).punctureMode, 'rattrapage', 'l’hôte choisit le rattrapage');
  await post('/settings', { token: ana.token, punctureMode: 'nimporte' });
  assert.equal((await get(`/state?room=${ana.roomId}`)).punctureMode, 'rattrapage', 'mode hors liste refusé');
  await post('/settings', { token: ana.token, punctureMode: 'fixe' });
  assert.equal((await get(`/state?room=${ana.roomId}`)).map, 'foret', 'la carte par défaut est la forêt');
  await post('/settings', { token: ana.token, map: 'desert' });
  await post('/settings', { token: ana.token, map: 'lune' });
  await post('/settings', { token: bao.token, map: 'ville' });
  assert.equal((await get(`/state?room=${ana.roomId}`)).map, 'desert', 'carte réglable par l’hôte seul, valeurs hors liste refusées');
  assert.equal((await post('/start', { token: ana.token })).status, 204);

  const started = await get(`/state?room=${ana.roomId}`);
  console.log(`texte tiré (${started.text.length} caractères) : ${started.text.slice(0, 90)}…`);
  assert.equal(started.cars.length, 5, '3 humains + 2 bots');
  const skinOf = (id) => started.cars.filter((car) => car.id === id).map((car) => [car.color, car.model])[0];
  assert.deepEqual(skinOf(bao.id), [0xb04dff, 'buggy'], 'le pilote garde la couleur et le modèle choisis');
  assert.deepEqual(skinOf(cy.id), [0x2f7bff, 'rallye'], 'couleur déjà prise ou modèle inconnu : repli sur le premier libre');
  cy.leave();
  await pause(200);
  assert.equal(new Set(started.cars.map((car) => car.color)).size, 5, 'une couleur par voiture');
  assert.equal((await post('/start', { token: ana.token })).status, 409, 'pas de relance tant que des humains courent');
  assert((await get('/rooms'))[0].racing, 'la liste signale la course en cours');

  await pause(started.startAt - Date.now() + 1500);
  const length = started.text.length;
  assert.equal(started.racePunctureSeconds, 3, 'la course garde la durée choisie');
  const text = started.text;
  const keys = (characters) => characters.map((character) => [character, Date.now()]);
  const progress = (player, from, characters, extra = {}) => post('/progress', { token: player.token, startAt: started.startAt, from, keys: keys(characters), ...extra });
  assert.equal((await progress(ana, 0, [text[0], '#', text[1]])).status, 204);
  assert.equal((await progress(ana, 0, [text[0], '#', text[1]])).status, 204, 'un lot rejoué est ignoré');
  assert.equal((await progress(ana, 9, [text[1]])).status, 409, 'un lot avec trou est refusé');
  assert.equal((await post('/progress', { token: ana.id, startAt: started.startAt, from: 3, keys: keys([text[1]]) })).status, 409, 'l’id ne sert pas de jeton');
  assert.equal((await post('/progress', { startAt: started.startAt, from: 3, keys: keys([text[1]]) })).status, 409, 'sans jeton, refus');
  assert.equal((await progress(bao, 0, [...text], { typed: 0 })).status, 204);

  const running = await get(`/state?room=${ana.roomId}`);
  const car = (id) => running.cars.find((candidate) => candidate.id === id);
  assert.deepEqual([car(ana.id).typed, car(ana.id).punctures], [1, 1], 'le serveur rejoue : une bonne frappe, une crevaison, la suite ignorée');
  assert(car(ana.id).penaltyUntil > running.now && car(ana.id).penaltyUntil <= running.now + 3000, 'la crevaison est chronométrée par le serveur');
  assert(!car(ana.id).unranked && car(ana.id).watch === undefined, 'état de contrôle jamais diffusé');
  assert(car(bao.id).finished && car(bao.id).finishTime > 1, 'le serveur chronomètre l’arrivée');
  assert(car(bao.id).unranked, 'texte entier tapé en rafale : non classé');
  assert(running.cars.some((candidate) => candidate.isBot && candidate.typed > 0), 'les bots tapent');
  assert.deepEqual(running.cars.map((candidate) => Number.isInteger(candidate.streak)), running.cars.map(() => true), 'le serveur tient la série de chaque voiture, bots compris');
  assert.deepEqual([car(ana.id).streak, car(bao.id).streak], [0, text.length], 'série remise à zéro par la crevaison, sinon une par frappe');

  ana.leave();
  await pause(200);
  assert.equal((await get(`/state?room=${ana.roomId}`)).hostId, bao.id, 'le pilote suivant devient hôte quand l’hôte quitte');
  assert.equal((await post('/settings', { token: bao.token, botsEnabled: false })).status, 204);
  assert.equal((await post('/start', { token: bao.token })).status, 204, 'relance possible quand les humains connectés ont fini');
  const restarted = await get(`/state?room=${ana.roomId}`);
  assert.equal(restarted.cars.length, 1, 'sans bots, seuls les humains courent');
  assert.notEqual(restarted.text, started.text, 'le texte change d’une course à l’autre');

  bao.leave();
  solo.leave();
  await pause(200);
  assert.deepEqual(await get('/rooms'), [], 'une course vide disparaît');
}

function checkTexts() {
  const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'texts.json'), 'utf8'));
  const texts = [...corpus.fr, ...corpus.en, ...corpus.mg, ...corpus.poles];
  assert(corpus.fr.length >= 3 * corpus.en.length, 'le français domine le recueil');
  assert.equal(new Set(texts).size, texts.length, 'aucun texte en double');
  for (const text of texts) {
    const typable = text.normalize('NFD').replace(/[̀-ͯ]/g, '');
    assert(/^[\x20-\x7e]+$/.test(typable), `caractère impossible à taper : ${text}`);
    assert(text.split(' ').length >= 10, `moins de 10 mots : ${text}`);
    assert(text.length >= 66 && text.length <= 320, `hors de 2 à 5 lignes : ${text}`);
    if (!corpus.poles.includes(text)) assert((text.match(/[A-Z]/g) || []).length <= 1 + (typable.match(/[.!?] [A-Z]/g) || []).length + 2, `trop de majuscules : ${text}`);
  }
  const drawn = Array.from({ length: 400 }, drawRaceText);
  assert(drawn.filter((text) => corpus.fr.includes(text)).length > 240, 'environ 70 % des courses en français');
  assert(drawn.some((text) => corpus.mg.includes(text)), 'des courses en malgache');
  assert(new Set(drawn.slice(0, 20)).size === 20, 'pas de répétition sur 20 courses');
  assert(drawn.some((text) => text.length <= 130) && drawn.some((text) => text.length > 130), 'des textes courts et longs');
}

function checkCustomTextRules() {
  assert.equal(normalizeCustomText('  Bonjour \n\n le\tmonde  '), 'Bonjour le monde', 'retours, tabulations, espaces réduits et rognés');
  assert.equal(normalizeCustomText('Salut 😀 toi\u0007 !'), 'Salut toi !', 'emoji et caractères de contrôle retirés, espace refermé');
  assert.equal(normalizeCustomText('L\u2019été à Noël \u00ab oui \u00bb'), 'L\u2019été à Noël \u00ab oui \u00bb', 'apostrophes, accents et guillemets typables restent');
  assert.equal(normalizeCustomText(42), '', 'une valeur qui n’est pas un texte donne le vide');
  assert(customTextMin === 50 && customTextMax === 800);
}

async function checkCustomText() {
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const get = async (route) => (await fetch(base + route)).json();
  const sentence = 'Le vent se leve sur la plaine, et les coureurs serrent les dents avant le depart.';
  const host = await join(base, 'Hôte', 'new');
  const state = () => get(`/state?room=${host.roomId}`);

  assert.equal((await post('/settings', { token: host.token, textTheme: 'perso', customText: 'trop court' })).status, 400, 'texte trop court refusé');
  assert.equal((await post('/settings', { token: host.token, textTheme: 'perso', customText: 'a'.repeat(customTextMax + 1) })).status, 400, 'texte trop long refusé');
  assert.equal((await post('/settings', { token: host.token, textTheme: 'perso', customText: `😀😀\n${'b'.repeat(40)}` })).status, 400, 'la longueur se mesure après normalisation');
  assert.equal((await state()).textTheme, 'tous', 'un refus ne change rien');
  const guest = await join(base, 'Invité', host.roomId);
  assert.equal((await post('/settings', { token: guest.token, textTheme: 'perso', customText: sentence })).status, 409, 'seul l’hôte fixe le texte');
  assert.equal((await post('/settings', { token: host.token, textTheme: 'perso', customText: `  ${sentence} \n 😀` })).status, 204);
  assert.equal((await state()).customLength, sentence.length, 'les invités reçoivent la longueur, normalisée');
  assert.equal((await post('/settings', { token: host.token, botsEnabled: false })).status, 204);
  assert.equal((await post('/start', { token: host.token })).status, 204);
  assert.equal((await state()).text, sentence, 'la course part sur le texte personnalisé');
  const noText = await join(base, 'Sans', 'new');
  await post('/settings', { token: noText.token, textTheme: 'perso' });
  assert.equal((await post('/start', { token: noText.token })).status, 409, 'thème perso sans texte : pas de départ');
  guest.leave();
  host.leave();
  noText.leave();

  const solo = await join(base, 'Solo', 'solo&theme=perso');
  await pause(300);
  assert.equal((await get(`/state?room=${solo.roomId}`)).startAt, 0, 'le solo perso attend le texte');
  assert.equal((await post('/settings', { token: solo.token, textTheme: 'perso', customText: sentence })).status, 204);
  const started = await get(`/state?room=${solo.roomId}`);
  assert(started.startAt > 0 && started.text === sentence, 'le solo démarre sur le texte envoyé');
  solo.leave();
}

async function checkTextTheme() {
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const get = async (route) => (await fetch(base + route)).json();
  const theme = async (room) => (await get(`/state?room=${room.roomId}`)).textTheme;
  const host = await join(base, 'Hôte', 'new');
  const guest = await join(base, 'Invité', host.roomId);

  const realPoles = liveCorpus.poles.splice(0);
  assert.equal(await theme(host), 'tous', 'thème par défaut : tous');
  assert.equal((await get(`/state?room=${host.roomId}`)).polesCount, 0);
  await post('/settings', { token: host.token, textTheme: 'poles' });
  assert.equal(await theme(host), 'tous', 'thème Pôles refusé tant que le corpus est vide');
  assert(drawRaceText('poles'), 'corpus Pôles vide : le tirage retombe sur les textes ordinaires sans planter');

  const poles = ['Aurore boreale sur la banquise, les aurores dansent au-dessus du pole nord ce soir.',
    'Le manchot empereur couve son oeuf pendant tout l\'hiver austral, sans jamais quitter la glace ni manger.',
    'Les ours blancs chassent le phoque au bord de la banquise, patients, immobiles pendant de longues heures de froid.',
    'Sous la glace du pole sud, un lac cache depuis des millions d\'annees attend que les chercheurs viennent le sonder.',
    'Au pole nord, la boussole devient folle : toutes les directions pointent vers le sud, et le soleil ne se couche plus.',
    'Les icebergs derivent lentement vers le large, emportant avec eux des siecles de neige tassee et de silence blanc.'];
  liveCorpus.poles.push(...poles);
  try {
    assert.equal((await get(`/state?room=${host.roomId}`)).polesCount, 6);
    await post('/settings', { token: guest.token, textTheme: 'poles' });
    assert.equal(await theme(host), 'tous', 'seul l’hôte change le thème');
    await post('/settings', { token: host.token, textTheme: 'lune' });
    assert.equal(await theme(host), 'tous', 'valeur hors liste refusée');
    await post('/settings', { token: host.token, textTheme: 'poles' });
    assert.equal(await theme(host), 'poles');
    assert.equal(await theme(guest), 'poles', 'le thème est diffusé à tous les pilotes');
    const drawn = Array.from({ length: 12 }, () => drawRaceText('poles'));
    assert(drawn.every((text) => poles.includes(text)), 'thème Pôles : que des textes Pôles');
    assert.equal(new Set(drawn.slice(0, 6)).size, 6, 'pas de répétition avant d’avoir épuisé le paquet');
    guest.leave();
    await post('/settings', { token: host.token, botsEnabled: false });
    assert.equal((await post('/start', { token: host.token })).status, 204);
    assert(poles.includes((await get(`/state?room=${host.roomId}`)).text), 'la course lancée en Pôles tire un texte Pôles');
    await post('/settings', { token: host.token, textTheme: 'tous' });
    assert.equal(await theme(host), 'tous', 'retour au thème ordinaire');
    assert(Array.from({ length: 20 }, () => drawRaceText('tous')).every((text) => !poles.includes(text)), 'thème tous : jamais de texte Pôles');
  } finally {
    liveCorpus.poles.splice(0, liveCorpus.poles.length, ...realPoles);
    host.leave();
  }
}

function checkStats() {
  assert.deepEqual(['É', 'é', 'à', 'Ê', 'A', '2', '1', ' ', '\u2019', '#'].map((character) => keyFor(character, 'azerty')), ['é', 'é', 'à', 'e', 'a', 'é', '&', 'space', "'", 'other']);
  assert.deepEqual(['É', 'é', 'à', 'Ê', 'A', '2', '1', ' ', '#'].map((character) => keyFor(character, 'qwerty')), ['e', 'e', 'a', 'e', 'a', '2', '1', 'space', 'other']);
  assert.deepEqual([layoutFromKeyQ('a'), layoutFromKeyQ('q'), layoutFromKeyQ(undefined)], ['azerty', 'qwerty', 'qwerty']);
  assert.deepEqual(missedKeys([...'eeéaz#'], 'qwerty').worst[0], ['e', 3]);
  const missed = missedKeys([...'eeéaz#'], 'azerty');
  assert.deepEqual(missed.worst[0], ['e', 2]);
  assert.equal(missed.worst.length, 3);
  assert.equal(missed.others, 1);
  // 50 frappes régulières en 10 s : 60 mots/min partout, moyenne identique à typingSpeed.
  const hits = Array.from({ length: 50 }, (_, i) => (i + 1) / 5);
  const curve = speedCurve(hits, 10);
  assert.equal(curve.average, 60);
  assert.equal(curve.peak, 60);
  assert.equal(curve.points.length, 20);
  assert.deepEqual(slowestWords('un lent mot', [0, 0.1, 0.2, 0.3, 1, 1.5, 2, 2.1, 2.2, 2.3, 2.4], 1), [{ word: 'lent', msPerCharacter: 450 }]);
}

checkPunctureRule()
  .then(checkStats)
  .then(checkKeyNormalization)
  .then(checkCustomTextRules)
  .then(checkServerReplay)
  .then(checkCatchUpMode)
  .then(checkClientMatchesServer)
  .then(checkRemoteStreak)
  .then(checkPlausibility)
  .then(checkTexts)
  .then(checkNetworkRace)
  .then(checkTextTheme)
  .then(checkCustomText)
  .then(() => {
    console.log('OK');
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
