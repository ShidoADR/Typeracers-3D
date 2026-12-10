const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { server, corpus: liveCorpus, drawRaceText, looksInhuman, replayKey, rooms, courseTick, getTrack, courseBarriers } = require('./server');
const { punctureDuration, normalizeKey, matchesKey, normalizeCustomText, customTextMin, customTextMax } = require('./typing');
const arcade = require('./arcade');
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
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'track.js'), 'utf8'), context);
  vm.runInContext(`${scripts[0]}; track = buildTrack(); globalThis.api = { buildTrack, buildSprint, trackMaps, trackBarriers, trackWidth, createCar, stepRace, typeCharacter, pressKey, adoptRemoteCar };`, context);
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

async function checkArcade() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const go = () => arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'me', human: true, style: 'rallye' }] });
  const run = (race, input, seconds, each) => {
    for (let t = 0; t < seconds * 60; t++) { arcade.stepArcade(race, { me: input }, 1 / 60); if (each) each(race.cars[0]); }
  };
  const full = { throttle: 1, brake: 0, steer: 0, handbrake: false };
  // Accélération puis vitesse max bornée ; rien avant le départ
  let race = go();
  run(race, full, 2.5);
  assert.equal(race.cars[0].speed, 0);
  run(race, full, 1.5);
  assert.ok(race.cars[0].speed > 10 && race.cars[0].speed < arcade.STYLES.rallye.top, `accélère (${race.cars[0].speed})`);
  // Braquer contre le bord : jamais dehors, vitesse réduite
  race = go();
  run(race, full, 3);
  let worst = 0, peak = 0, after = Infinity;
  run(race, { ...full, steer: 1 }, 25, (car) => {
    worst = Math.max(worst, Math.abs(car.lateral));
    peak = Math.max(peak, car.speed);
    if (car.wallImpact > 0) after = Math.min(after, car.speed);
  });
  assert.ok(worst <= trackWidth / 2 - 1 + 1e-6, `reste dans la piste (${worst})`);
  assert.ok(after < peak * 0.8, `le choc freine (${after} < ${peak})`);
  // Marche arrière, demi-tour : aucun tour
  race = go();
  run(race, full, 6);
  run(race, { throttle: 0, brake: 1, steer: 0, handbrake: false }, 40);
  assert.ok(race.cars[0].speed < 0 && race.cars[0].lapsDone === 0);
  const best = race.cars[0].progress;
  run(race, { throttle: 0, brake: 1, steer: 0.3, handbrake: false }, 20);
  assert.equal(race.cars[0].progress, best);
  // Course de 6 bots : 3 tours, sans sortie, temps de tour dans la plage, déterministe
  const drivers = Object.keys(arcade.STYLES).slice(0, 6).map((style, i) => ({ id: `b${i}`, style }));
  let topSeen = 0;
  const bots = () => {
    const r = arcade.createArcadeRace({ track, trackWidth, drivers });
    let wall = 0;
    for (let t = 0; t < 400 * 60 && !r.over; t++) {
      arcade.stepArcade(r, {}, 1 / 60);
      wall += r.events.filter((e) => e.type === 'wallHit').length;
      for (const c of r.cars) {
        assert.ok(Math.abs(c.lateral) <= trackWidth / 2 + 1e-6);
        assert.ok(c.speed <= arcade.STYLES[c.style].top * arcade.NITRO_TOP);
        topSeen = Math.max(topSeen, c.speed / arcade.STYLES[c.style].top);
      }
    }
    return { r, wall };
  };
  const { r, wall } = bots();
  assert.ok(topSeen > 0.8, `vitesse max atteinte (${topSeen})`);
  assert.ok(r.over && wall <= 10, `fin avec peu de chocs de bord (${wall})`);
  for (const c of r.cars) {
    assert.ok(c.finished && c.lapTimes.length === 3);
    for (const lap of c.lapTimes) assert.ok(lap > 35 && lap < 75, `tour ${lap}`);
  }
  assert.deepEqual(arcade.arcadeRanking(r).map((c) => c.id), arcade.arcadeRanking(bots().r).map((c) => c.id));
  assert.equal(bots().r.cars[3].finishTime, r.cars[3].finishTime);
  assert.deepEqual(arcade.arcadeInputFromKeys(new Set(['KeyW', 'KeyD', 'Space'])), { throttle: 1, brake: 0, steer: 1, handbrake: true, fire: false, fireBack: false, swap: false });
  assert.deepEqual(arcade.arcadeInputFromKeys(new Set(['ShiftRight', 'KeyS', 'KeyE'])), { throttle: 0, brake: 1, steer: 0, handbrake: false, fire: true, fireBack: true, swap: true });
  assert.equal(arcade.arcadeInputFromKeys(new Set(['ShiftLeft'])).fireBack, false);
  assert.equal(arcade.arcadeInputFromKeys(new Set(['KeyS'])).fireBack, false);
}

// Collisions, dégâts, épave, bonus : voitures humaines posées à la main sur la vraie piste.
async function checkArcadeCombat() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const { STYLES, STEP } = arcade;
  const idle = { throttle: 0, brake: 0, steer: 0, handbrake: false };
  const make = (styles, seed = 1) => {
    const race = arcade.createArcadeRace({ track, trackWidth, seed, drivers: styles.map((style, i) => ({ id: 'abcdef'[i], human: true, style })) });
    for (let t = 0; t < 3.1 * 60; t++) arcade.stepArcade(race, {}, 1 / 60);
    return race;
  };
  // Plus longue ligne droite : index de départ d'une fenêtre de 80 échantillons (~250 m) sans courbure.
  const probe = arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'p' }] });
  let straight = 0, bestK = Infinity;
  for (let i = 0; i < probe.count; i++) {
    let k = 0;
    for (let j = 0; j < 80; j++) k = Math.max(k, probe.curvature[(i + j) % probe.count]);
    if (k < bestK) { bestK = k; straight = i; }
  }
  const place = (race, car, index, lateral = 0, speed = 0, turn = 0) => {
    const p = race.track.points[index], t = race.track.tangents[index];
    Object.assign(car, {
      x: p.x + -t.z * lateral, z: p.z + t.x * lateral, heading: Math.atan2(t.x, t.z) + turn, speed, lateralSpeed: 0,
      trackIndex: index, prevIndex: index, cum: index, progress: index, lateral, health: 100,
    });
    return car;
  };
  const step = (race, seconds, inputs = {}, each) => {
    const events = [];
    for (let t = 0; t < Math.round(seconds * 60); t++) {
      arcade.stepArcade(race, inputs, 1 / 60);
      events.push(...race.events);
      if (each) each(race);
    }
    return events;
  };
  const byId = (race, id) => race.cars.find((c) => c.id === id);
  const typesOf = (events, type) => events.filter((e) => e.type === type);
  const S = straight + 10;

  // Tamponnement : séparation, échange d'élan, dégâts croissants avec la vitesse, rien sous le seuil
  const rear = (gap) => {
    const race = make(['rallye', 'rallye']);
    const a = place(race, byId(race, 'a'), S, 0, 10 + gap), b = place(race, byId(race, 'b'), S + 1, 0, 10);
    const ev = step(race, 0.5, { a: idle, b: idle });
    return { race, a, b, ev, lost: (100 - a.health) + (100 - b.health) };
  };
  const hard = rear(30), soft = rear(15), tap = rear(3);
  assert.ok(hard.a.health < 100 && hard.b.health < 100, 'les deux prennent des dégâts');
  assert.ok(hard.lost > soft.lost && soft.lost > 0, `dégâts selon la vitesse (${hard.lost} > ${soft.lost})`);
  assert.equal(tap.lost, 0, 'un frottement ne coûte rien');
  assert.ok(hard.a.speed < 40 && hard.b.speed > 10, 'élan échangé');
  assert.ok(Math.hypot(hard.a.x - hard.b.x, hard.a.z - hard.b.z) >= 2 * STYLES.rallye.half - 0.2, 'séparées');
  const hit = typesOf(hard.ev, 'carHit')[0];
  assert.ok(hit && hit.a && hit.b && hit.intensity > 20, 'carHit émis avec son intensité');
  assert.ok(typesOf(hard.ev, 'damage').every((e) => e.source === 'car' && e.amount > 0));
  // Côte à côte au même train : aucun dégât, mais les positions se séparent
  let race = make(['rallye', 'rallye']);
  let a = place(race, byId(race, 'a'), S, -0.9, 30), b = place(race, byId(race, 'b'), S, 0.9, 30);
  step(race, 0.3, { a: idle, b: idle });
  assert.ok(a.health === 100 && b.health === 100 && b.lateral - a.lateral > 1.9, `frottement séparé (${b.lateral - a.lateral})`);
  // Masse : le trex écrase la trottinette
  race = make(['trex', 'trottinette']);
  a = place(race, byId(race, 'a'), S, 0, 40); b = place(race, byId(race, 'b'), S + 1, 0, 10);
  step(race, 0.5, { a: idle, b: idle });
  assert.ok(100 - b.health > 100 - a.health && b.speed > 25, `lourd contre léger (${a.health}/${b.health}, ${b.speed})`);
  // Bords : frontal à pleine vitesse ~30, rasant 0
  const wall = (speed, turn) => {
    const race = make(['rallye']), car = byId(race, 'a');
    place(race, car, S, 0, speed, turn);
    const ev = step(race, 1.2, { a: idle });
    return { car, ev, lost: 100 - car.health };
  };
  const sides = [wall(55, -Math.PI / 2), wall(55, Math.PI / 2)];
  assert.ok(sides.some((w) => w.lost > 20 && w.lost < 40), `frontal ~30 (${sides.map((w) => w.lost)})`);
  assert.ok(typesOf(sides[0].ev, 'damage').concat(typesOf(sides[1].ev, 'damage')).every((e) => e.source === 'wall'));
  assert.equal(wall(30, -0.12).lost, 0, 'rasant gratuit');

  // Épave 3 s puis réapparition au centre, tours intacts
  race = make(['rallye', 'rallye']);
  a = place(race, byId(race, 'a'), S, 0, 55, -Math.PI / 2); b = place(race, byId(race, 'b'), S + 200, 3, 0);
  a.health = 5; a.lapsDone = 1; a.cum = a.progress = race.count + S;
  const t0 = race.time;
  let ev = step(race, 0.3, { a: { ...idle, throttle: 1 } }); // hors piste à gauche : si le côté ne tue pas, on retourne l'autre sens
  if (!a.wrecked) { place(race, a, S, 0, 55, Math.PI / 2); a.health = 5; a.lapsDone = 1; a.cum = a.progress = race.count + S; ev = step(race, 0.3, { a: { ...idle, throttle: 1 } }); }
  assert.ok(a.wrecked && typesOf(ev, 'wrecked').length === 1, 'épave');
  const wreckedAt = race.time, cumBefore = a.cum;
  const stopAt = a.wreckUntil - arcade.WRECK_TIME + 1.5; // 1,5 s après l'événement 'wrecked'
  let stopSpeed = null;
  ev = step(race, 2.5, { a: { ...idle, throttle: 1, steer: 1 } }, (r) => { if (stopSpeed === null && r.time >= stopAt) stopSpeed = Math.abs(a.speed) + Math.abs(a.lateralSpeed); });
  assert.ok(a.wrecked && stopSpeed < 0.5 && Math.abs(a.lateral) <= trackWidth / 2, `épave immobile 1,5 s après (${stopSpeed})`);
  ev = step(race, 0.7, { a: idle });
  assert.ok(!a.wrecked && typesOf(ev, 'respawn').length === 1 && race.time - wreckedAt < arcade.WRECK_TIME + 0.7);
  assert.ok(a.health === 100 && a.ghostUntil > race.time && Math.abs(a.lateral) < 0.5 && a.speed === 0);
  const tangent = race.track.tangents[a.trackIndex];
  assert.ok(Math.abs(Math.sin(a.heading) * tangent.z - Math.cos(a.heading) * tangent.x) < 0.05 && Math.sin(a.heading) * tangent.x + Math.cos(a.heading) * tangent.z > 0.99, 'sens de la course');
  assert.ok(a.lapsDone === 1 && Math.abs(a.cum - cumBefore) < 30 && a.progress >= race.count + S - 1, `progression intacte (${a.cum} / ${cumBefore})`);
  // Fantôme : posée sur b, sans collision
  place(race, a, b.trackIndex, 3, 0); a.ghostUntil = race.time + 1; b.health = 100;
  step(race, 0.3, { a: idle, b: idle });
  assert.ok(b.health === 100 && Math.abs(a.x - b.x) < 0.01, 'fantôme sans collision');

  // Caisses : rangées de 3, 4 par tour, hors grille ; inventaire 2 ; réapparition à 6 s
  race = make(['rallye', 'rallye']);
  assert.equal(race.pickups.length, 12);
  assert.ok(race.pickups.every((k) => k.active && k.index > 50 && k.index < race.count - 50));
  a = byId(race, 'a'); b = byId(race, 'b');
  const crate = (k) => place(race, a, race.pickups[k].index, 0, 0) && Object.assign(a, { x: race.pickups[k].x, z: race.pickups[k].z });
  crate(0); ev = step(race, 0.1, { a: idle, b: idle });
  assert.equal(a.bonuses.length, 1); assert.ok(arcade.BONUSES.includes(a.bonuses[0]));
  assert.deepEqual(typesOf(ev, 'pickup').map((e) => [e.id, e.bonus]), [['a', a.bonuses[0]]]);
  assert.ok(!race.pickups[0].active);
  step(race, 0.6, { a: idle, b: idle }); crate(3); step(race, 0.1, { a: idle, b: idle });
  assert.equal(a.bonuses.length, 2);
  step(race, 0.6, { a: idle, b: idle }); crate(6); step(race, 0.1, { a: idle, b: idle });
  assert.ok(a.bonuses.length === 2 && race.pickups[6].active, 'inventaire plein : caisse ignorée, reste');
  const gone = race.pickups[0];
  step(race, gone.respawnAt - race.time - 0.05, { a: idle, b: idle });
  assert.ok(!gone.active, 'pas avant 6 s');
  step(race, 0.1, { a: idle, b: idle });
  assert.ok(gone.active, 'réapparue');
  // Tirage pondéré : le premier reçoit plus de bouclier/mine, le dernier plus de fusée/nitro
  const draw = (leader) => {
    const r = make(['rallye', 'rallye']), me = byId(r, leader ? 'a' : 'b'), other = byId(r, leader ? 'b' : 'a');
    place(r, other, S + 5, 0, 0); other.progress = leader ? 100 : 700;
    let defensive = 0, offensive = 0;
    for (let i = 0; i < 300; i++) {
      me.bonuses = []; me.pickReadyAt = 0; r.pickups[0].active = true;
      place(r, me, r.pickups[0].index, 0, 0); me.progress = leader ? 700 : 100; Object.assign(me, { x: r.pickups[0].x, z: r.pickups[0].z });
      arcade.stepArcade(r, {}, 1 / 60); arcade.stepArcade(r, {}, 1 / 60);
      if (['bouclier', 'mine'].includes(me.bonuses[0])) defensive++;
      if (['fusee', 'nitro'].includes(me.bonuses[0])) offensive++;
    }
    return defensive - offensive;
  };
  const [lead, last] = [draw(true), draw(false)];
  assert.ok(lead > 0 && last < 0, `tirage selon le rang (${lead} / ${last})`);

  // Entrées : fire sur front montant, fireBack lu au front, swap échange
  race = make(['rallye']); a = byId(race, 'a');
  a.bonuses = ['reparation', 'bouclier']; a.health = 10;
  step(race, 0.5, { a: { ...idle, fire: true } });
  assert.deepEqual([a.bonuses, a.health], [['bouclier'], 60], 'maintenir ne tire qu\'une fois');
  a.bonuses = ['nitro', 'mine'];
  step(race, 0.1, { a: idle }); step(race, 0.1, { a: { ...idle, swap: true } }); step(race, 0.3, { a: { ...idle, swap: true } });
  assert.deepEqual(a.bonuses, ['mine', 'nitro']);
  step(race, 0.1, { a: idle });
  assert.equal(typesOf(step(race, 0.1, { a: { ...idle, fire: true, fireBack: true } }), 'bonusUsed')[0].back, true);

  // Nitro : dépasse la vitesse max, bornée à +35 %, flamme exposée
  race = make(['rallye']); a = byId(race, 'a');
  place(race, a, straight + 3, 0, 50); a.bonuses = ['nitro'];
  let peak = 0;
  ev = step(race, 2.6, { a: { ...idle, throttle: 1, fire: true } }, () => { peak = Math.max(peak, a.speed); });
  assert.ok(peak > STYLES.rallye.top + 4 && peak <= STYLES.rallye.top * arcade.NITRO_TOP, `nitro ${peak}`);
  assert.equal(typesOf(ev, 'boost').length, 1);
  assert.ok(Math.abs(a.boostUntil - (race.time - 2.6 + 2.5)) < 0.3 || a.boostUntil > 0);
  // Réparation plafonnée
  race = make(['rallye']); a = byId(race, 'a'); a.bonuses = ['reparation', 'reparation']; a.health = 80;
  step(race, 0.1, { a: { ...idle, fire: true } });
  assert.equal(a.health, 100);

  // Fusée guidée touche la voiture devant ; bouclier la bloque, puis s'éteint ; la suivante passe
  race = make(['rallye', 'rallye']); a = byId(race, 'a'); b = byId(race, 'b');
  place(race, a, straight + 2, 0, 0); place(race, b, straight + 2 + Math.round(60 / race.spacing), 1, 0);
  a.bonuses = ['fusee', 'fusee']; b.bonuses = ['bouclier'];
  step(race, 0.1, { a: idle, b: { ...idle, fire: true } });
  assert.ok(b.shieldUntil > race.time);
  ev = step(race, 0.1, { a: { ...idle, fire: true }, b: idle });
  assert.equal(race.projectiles.length, 1);
  const rocket = race.projectiles[0];
  assert.deepEqual([rocket.kind, rocket.owner, rocket.target], ['fusee', 'a', 'b']);
  assert.ok(rocket.id !== undefined && rocket.expiresAt > race.time && 'heading' in rocket && 'x' in rocket && 'z' in rocket);
  ev = step(race, 1.5, { a: idle, b: idle });
  const blocked = typesOf(ev, 'projectileHit')[0];
  assert.ok(blocked && blocked.id === 'b' && blocked.blocked && typesOf(ev, 'shieldBlock').length === 1);
  assert.ok(b.health === 100 && b.shieldUntil === 0 && race.projectiles.length === 0, 'bouclier absorbe puis s\'éteint');
  step(race, 0.1, { a: idle, b: idle }); b.speed = 0; place(race, b, b.trackIndex, 1, 0); b.shieldUntil = 0;
  step(race, 0.1, { a: { ...idle, fire: true }, b: idle });
  ev = step(race, 1.5, { a: idle, b: idle });
  assert.ok(b.health === 60 && b.hitKind === 'fusee' && b.hitAt > 0 && typesOf(ev, 'projectileHit')[0].blocked === false, `fusée ${b.health}`);
  assert.equal(typesOf(ev, 'damage')[0].source, 'fusee');
  // Tir arrière sans personne derrière : droit vers l'arrière, sans cible
  place(race, a, straight + 40, 0, 0); place(race, b, straight + 60, 0, 0); a.bonuses = ['fusee']; race.projectiles.length = 0;
  step(race, 0.1, { a: idle }); step(race, 0.1, { a: { ...idle, fire: true, fireBack: true } });
  const back = race.projectiles[0];
  assert.ok(back && back.target === null && Math.cos(back.heading - a.heading) < -0.99);
  step(race, 5.2, { a: idle });
  assert.equal(race.projectiles.length, 0, 'durée de vie 5 s');

  // Mine posée derrière, touchée par la voiture qui suit
  race = make(['rallye', 'rallye']); a = byId(race, 'a'); b = byId(race, 'b');
  place(race, a, straight + 20, 0, 30); place(race, b, straight + 20 - Math.round(25 / race.spacing), 0, 30);
  a.bonuses = ['mine'];
  step(race, 0.05, { a: { ...idle, throttle: 1, fire: true }, b: { ...idle, throttle: 1 } });
  assert.equal(race.mines.length, 1);
  const mine = race.mines[0];
  assert.ok(mine.owner === 'a' && mine.expiresAt - mine.armedAt > 29 && mine.armedAt > race.time);
  ev = step(race, 1.5, { a: { ...idle, throttle: 1 }, b: { ...idle, throttle: 1 } });
  const mh = typesOf(ev, 'mineHit')[0];
  assert.ok(mh && mh.id === 'b' && typesOf(ev, 'damage')[0].amount === 35 && b.health <= 65 && b.health > 50 && a.health === 100 && race.mines.length === 0 && b.hitKind === 'mine', 'mine touche le suiveur');

  // Onde : repousse, 15 dégâts, rayon 12
  race = make(['rallye', 'rallye', 'rallye']); a = byId(race, 'a'); b = byId(race, 'b'); const c = byId(race, 'c');
  place(race, a, S, 0, 0); place(race, b, S + 2, 0, 0); place(race, c, S + 8, 0, 0);
  a.bonuses = ['onde'];
  const bx = Math.hypot(b.x - a.x, b.z - a.z);
  ev = step(race, 0.5, { a: { ...idle, fire: true }, b: idle, c: idle });
  const wave = typesOf(ev, 'shockwave')[0];
  assert.ok(wave && wave.id === 'a' && wave.radius === 12 && 'x' in wave && 'z' in wave);
  assert.ok(Math.hypot(b.x - a.x, b.z - a.z) > bx + 1 && b.health === 85 && c.health === 100 && a.health === 100, 'onde repousse');
  // Bouclier : annule l'onde (effet compris)
  race = make(['rallye', 'rallye']); a = byId(race, 'a'); b = byId(race, 'b');
  place(race, a, S, 0, 0); place(race, b, S + 2, 0, 0); a.bonuses = ['onde']; b.shieldUntil = race.time + 5;
  step(race, 0.3, { a: { ...idle, fire: true }, b: idle });
  assert.ok(b.health === 100 && Math.abs(b.speed) < 0.5 && b.shieldUntil === 0, 'bouclier annule dégâts et poussée');

  // Course de 6 bots, tout activé : 3 tours, jamais hors piste, bots non en rafale, déterministe
  const drivers = Object.keys(STYLES).slice(0, 6).map((style, i) => ({ id: `b${i}`, style }));
  const bots = () => {
    const r = arcade.createArcadeRace({ track, trackWidth, drivers, seed: 3 });
    const log = [];
    for (let t = 0; t < 500 * 60 && !r.over; t++) {
      arcade.stepArcade(r, {}, 1 / 60);
      log.push(...r.events);
      for (const car of r.cars) assert.ok(Math.abs(car.lateral) <= trackWidth / 2 + 1e-6 && car.bonuses.length <= 2 && car.health >= 0 && car.health <= 100);
    }
    return { r, log };
  };
  const run1 = bots(), run2 = bots();
  assert.ok(run1.r.over && run1.r.cars.every((car) => car.finished && car.lapTimes.length === 3), 'fin en 3 tours');
  assert.ok(run1.r.time < 300, `pas de boucle infinie (${run1.r.time})`);
  const used = typesOf(run1.log, 'bonusUsed');
  assert.ok(typesOf(run1.log, 'pickup').length > 10 && used.length > 5, 'les bots ramassent et utilisent');
  for (const car of run1.r.cars) {
    const times = used.filter((e) => e.id === car.id).map((e) => e.time);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 1.2 - 1e-6, `pas de rafale (${car.id}: ${times[i] - times[i - 1]})`);
  }
  assert.equal(JSON.stringify(run1.log), JSON.stringify(run2.log), 'déterministe');
  // Difficulté : facile < normal < difficile en vitesse, sans sortie de piste (le premier à finir, en s)
  const firstFinish = (difficulty) => {
    const r = arcade.createArcadeRace({ track, trackWidth, drivers, seed: 3, difficulty });
    for (let t = 0; t < 500 * 60 && !r.over; t++) {
      arcade.stepArcade(r, {}, 1 / 60);
      for (const car of r.cars) assert.ok(Math.abs(car.lateral) <= trackWidth / 2 + 1e-6, `${difficulty} reste sur la piste`);
    }
    assert.ok(r.cars.every((car) => car.finished), `${difficulty} finit`);
    return r.cars.reduce((sum, car) => sum + car.finishTime, 0) / r.cars.length;
  };
  const tFacile = firstFinish('facile'), tNormal = firstFinish('normal'), tDifficile = firstFinish('difficile');
  assert.ok(tFacile > tNormal && tNormal > tDifficile && tNormal === run1.r.cars.reduce((sum, car) => sum + car.finishTime, 0) / 6, `niveaux ${tFacile} ${tNormal} ${tDifficile}`);
  assert.deepEqual(Object.keys(arcade.DIFFICULTIES), ['facile', 'normal', 'difficile']);
  assert.throws(() => arcade.createArcadeRace({ track, trackWidth, drivers, difficulty: 'x' }));
  console.log('arcade difficulté, temps moyen de fin (s) : facile', tFacile.toFixed(1), '| normal', tNormal.toFixed(1), '| difficile', tDifficile.toFixed(1));
  assert.deepEqual(run1.r.cars.map((car) => car.finishTime), run2.r.cars.map((car) => car.finishTime));
  console.log('arcade bots (6, 3 tours, seed 3) :', run1.r.cars.map((car) => `${car.id} ${car.lapTimes.map((x) => x.toFixed(1)).join('/')}`).join(' | '),
    '| événements', JSON.stringify(run1.log.reduce((m, e) => ({ ...m, [e.type]: (m[e.type] || 0) + 1 }), {})));
}

// Fusée à tête chercheuse : acquisition par la progression dans la course, poursuite le long de la piste, réacquisition, parades, taux de touche.
async function checkRocketSeeking() {
  const idle = { throttle: 0, brake: 0, steer: 0, handbrake: false };
  const setup = async (map, style, drivers, extra = {}) => {
    const { track, trackWidth } = await getTrack(map);
    const race = arcade.createArcadeRace({ track, barriers: courseBarriers(track, style), trackWidth, seed: 1, drivers, ...extra });
    for (let t = 0; t < 3.1 * 60; t++) arcade.stepArcade(race, {}, 1 / 60);
    return race;
  };
  const humans = (...ids) => ids.map((id) => ({ id, human: true, style: 'rallye' }));
  const place = (race, car, index, lateral = 0, speed = 0) => {
    const p = race.track.points[index], t = race.track.tangents[index];
    Object.assign(car, { x: p.x + -t.z * lateral, z: p.z + t.x * lateral, heading: Math.atan2(t.x, t.z), speed, lateralSpeed: 0, trackIndex: index, prevIndex: index, cum: index, progress: index, lateral, health: 100 });
    return car;
  };
  const run = (race, seconds, inputs = {}) => {
    const events = [];
    for (let t = 0; t < Math.round(seconds * 60); t++) { arcade.stepArcade(race, inputs, 1 / 60); events.push(...race.events); }
    return events;
  };
  const fire = (race, car, back) => { car.bonuses = ['fusee']; run(race, 1 / 60); return run(race, 1 / 60, { [car.id]: { ...idle, fire: true, fireBack: !!back } }); };
  const of = (events, type) => events.filter((e) => e.type === type);
  const gap = (race, n) => Math.round(n / race.spacing);

  // Vitesse : plus rapide que toute voiture, nitro et plaque comprises
  const fastest = Math.max(...Object.values(arcade.STYLES).map((s) => s.top)) * Math.max(arcade.NITRO_TOP, arcade.PAD_TOP);
  let race = await setup('turini', 'foret', humans('a', 'b', 'c'));
  let [a, b, c] = race.cars;
  place(race, a, 200); place(race, b, 200 + gap(race, 100)); place(race, c, 200 + gap(race, 200));
  let ev = fire(race, a);
  let rocket = race.projectiles[0];
  assert.ok(rocket.speed > fastest, `fusée ${rocket.speed} m/s > ${fastest.toFixed(1)}`);
  assert.deepEqual([rocket.target, rocket.kind, rocket.owner, rocket.expiresAt - rocket.born], ['b', 'fusee', 'a', 5]);
  assert.deepEqual(of(ev, 'rocketLock').map(({ id, owner, target }) => [id, owner, target]), [[rocket.id, 'a', 'b']]);

  // Acquisition par la progression, pas par le cône : une cible devant dans la course mais de côté (épingle) est acquise
  const bend = (() => { // départ où la piste, 100 m plus loin, est de côté (plus de 60° du cap)
    for (let s = 100; s < race.count - 100; s++) {
      const t = race.track.tangents[s], p = race.track.points[s], q = race.track.points[s + gap(race, 100)], d = Math.hypot(q.x - p.x, q.z - p.z);
      if (d > 40 && (t.x * (q.x - p.x) + t.z * (q.z - p.z)) / d < 0.5) return s;
    }
  })();
  assert.ok(bend !== undefined, 'une épingle existe sur le Turini');
  place(race, a, bend); place(race, b, bend + gap(race, 100)); place(race, c, bend - gap(race, 100));
  race.projectiles.length = 0; ev = fire(race, a);
  assert.equal(race.projectiles[0].target, 'b', 'devant dans la course malgré le cap');
  race.projectiles.length = 0; ev = fire(race, a, true);
  assert.deepEqual([race.projectiles[0].target, race.projectiles[0].dir], ['c', -1], 'tir arrière : le plus proche derrière');
  // Portées : 300 m devant, 200 m derrière ; ni fantôme, ni épave, ni arrivé
  place(race, b, bend + gap(race, 330)); place(race, c, bend - gap(race, 230));
  race.projectiles.length = 0; fire(race, a);
  assert.equal(race.projectiles[0].target, null, 'hors portée devant');
  race.projectiles.length = 0; fire(race, a, true);
  assert.equal(race.projectiles[0].target, null, 'hors portée derrière');
  place(race, b, bend + gap(race, 100)); place(race, c, bend + gap(race, 150));
  b.ghostUntil = race.time + 10;
  race.projectiles.length = 0; fire(race, a);
  assert.equal(race.projectiles[0].target, 'c', 'un fantôme n\'est pas visé');
  b.ghostUntil = 0; b.wrecked = true;
  race.projectiles.length = 0; fire(race, a);
  assert.equal(race.projectiles[0].target, 'c', 'une épave n\'est pas visée');

  // Réacquisition : la cible devient fantôme en vol, la fusée passe à la suivante dans le même sens et la touche
  race = await setup(undefined, 'foret', humans('a', 'b', 'c'));
  [a, b, c] = race.cars;
  place(race, a, 100); place(race, b, 100 + gap(race, 80)); place(race, c, 100 + gap(race, 120));
  ev = fire(race, a); assert.equal(race.projectiles[0].target, 'b');
  b.ghostUntil = race.time + 10;
  ev.push(...run(race, 1.5));
  assert.deepEqual(of(ev, 'rocketLock').map((e) => e.target), ['b', 'c'], 'changement de cible signalé');
  assert.ok(c.health < 100 && b.health === 100 && of(ev, 'projectileHit').some((e) => e.id === 'c' && !e.blocked), 'la suivante est touchée');
  // Plus personne : tout droit sur la piste, s'éteint après 5 s sans rien toucher ni NaN
  race.projectiles.length = 0; c.wrecked = true;
  fire(race, a);
  assert.equal(race.projectiles[0].target, null);
  run(race, 4.8); assert.ok(race.projectiles.length === 1 && Number.isFinite(race.projectiles[0].x) && Math.abs(race.projectiles[0].lateral) <= race.trackWidth / 2);
  run(race, 0.4); assert.equal(race.projectiles.length, 0, 'durée de vie 5 s');

  // Voiture intercalée touchée à la place de la cible
  race = await setup(undefined, 'foret', humans('a', 'b', 'c'));
  [a, b, c] = race.cars;
  place(race, a, 100); place(race, b, 100 + gap(race, 150));
  fire(race, a); run(race, 0.2);
  rocket = race.projectiles[0];
  place(race, c, rocket.trackIndex + gap(race, 30), rocket.lateral);
  ev = run(race, 1);
  assert.ok(of(ev, 'projectileHit').some((e) => e.id === 'c' && !e.blocked) && c.health < 100 && b.health === 100, 'la voiture sur la trajectoire prend la fusée');

  // Barrière : explosion sans dégât ; sans barrière, la fusée survole l'accotement puis s'éteint plus loin
  const wall = async (barriers) => {
    const r = await setup(undefined, 'foret', humans('a', 'b'));
    r.barriers = barriers; r.wall = [new Uint8Array(r.count).fill(barriers.length ? 1 : 0), new Uint8Array(r.count).fill(barriers.length ? 1 : 0)];
    const [x, y] = r.cars;
    place(r, x, 100); place(r, y, 100 + gap(r, 250), 0, 0);
    r.projectiles.push({ id: 99, kind: 'fusee', x: 0, z: 0, heading: 0, speed: 95, owner: 'a', target: null, born: r.time, expiresAt: r.time + 5, trackIndex: 150, dir: 1 });
    const p = r.projectiles[0], t = r.track.tangents[150], q = r.track.points[150];
    p.x = q.x + -t.z * 7; p.z = q.z + t.x * 7; p.heading = Math.atan2(t.x, t.z) - 1.2; // part vers l'extérieur (lateral > 0)
    return { r, events: run(r, 0.5), y };
  };
  let w = await wall([-1, 1].map((side) => ({ side, i0: 0, i1: 100000, kind: 'wall' })));
  assert.ok(of(w.events, 'projectileHit').some((e) => e.id === null && e.wall && e.blocked && e.projectile === 99) && w.r.projectiles.length === 0 && w.r.cars.every((car) => car.health === 100), 'la barrière arrête la fusée sans dégât');
  w = await wall([]);
  assert.ok(!of(w.events, 'projectileHit').length, 'sans barrière : pas d\'explosion contre le bord');

  // Taux de touche : tireur à l'arrêt, cible (bot) devant ou derrière à des écarts variés, circuit, épingles du Turini et lacets de Mulholland
  let shots = 0, hits = 0; const byMap = {};
  for (const [map, style] of [[undefined, 'foret'], ['turini', 'foret'], ['mulholland', 'ville']]) for (const dir of [1, -1]) {
    const probe = await setup(map, style, humans('a'));
    const gaps = dir > 0 ? [50, 100, 150, 200, 250, 290] : [40, 80, 120, 160, 190], step0 = Math.floor(probe.count / 24);
    let mShots = 0, mHits = 0;
    for (let s = 110; s < probe.count - 120; s += step0) for (const g of gaps) for (const lat of [-3, 0, 3]) {
      const r = await setup(map, style, [{ id: 'a', human: true, style: 'rallye' }, { id: 'b', style: 'rallye' }]);
      const [x, y] = r.cars;
      place(r, x, s); place(r, y, s + dir * gap(r, g), lat, 40);
      const events = fire(r, x, dir < 0);
      for (let t = 0; t < 6 * 60 && r.projectiles.length; t++) { arcade.stepArcade(r, { a: idle }, 1 / 60); events.push(...r.events); }
      for (const p of r.projectiles) assert.ok(Number.isFinite(p.x + p.z + p.heading));
      if (!of(events, 'rocketLock').length) continue;
      mShots++; mHits += of(events, 'projectileHit').some((e) => e.id === 'b' && !e.blocked);
    }
    byMap[`${map || 'circuit'} ${dir > 0 ? 'avant' : 'arrière'}`] = `${mHits}/${mShots}`;
    shots += mShots; hits += mHits;
    assert.ok(mHits / mShots >= 0.6, `${map || 'circuit'} ${dir > 0 ? 'avant' : 'arrière'} : taux de touche ${mHits}/${mShots}`);
  }
  assert.ok(hits / shots >= 0.7 && hits / shots <= 0.9, `taux de touche global ${hits}/${shots}`);
  console.log(`fusée à tête chercheuse : ${hits}/${shots} touches (${(100 * hits / shots).toFixed(0)} %)`, JSON.stringify(byMap));

  // Instantané : target, speed, born font l'aller-retour
  race = await setup(undefined, 'foret', humans('a', 'b'));
  [a, b] = race.cars;
  place(race, a, 100); place(race, b, 100 + gap(race, 60));
  fire(race, a); run(race, 0.1);
  const mirror = await setup(undefined, 'foret', humans('a', 'b'));
  const snap = JSON.parse(JSON.stringify(arcade.snapshotArcade(race)));
  arcade.applyArcadeSnapshot(mirror, snap);
  const [p, m] = [race.projectiles[0], mirror.projectiles[0]];
  assert.deepEqual([m.id, m.target, m.speed, m.owner], [p.id, 'b', 95, 'a']);
  assert.ok(Math.abs(m.born - p.born) < 1e-3 && m.born > 0);
}

async function checkBoostPads() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const { STYLES } = arcade;
  const top = STYLES.rallye.top;
  const make = (drivers, opts = {}) => arcade.createArcadeRace({ track, trackWidth, drivers, ...opts });
  const sixBots = Object.keys(STYLES).slice(0, 6).map((style, i) => ({ id: `b${i}`, style }));

  // Plaques : nombre, dans la piste, loin des caisses et de la grille, déterministes, champs attendus
  const race = make(sixBots);
  const pads = race.boostPads;
  assert.equal(pads.length, arcade.BOOST_PADS_PER_LAP);
  assert.deepEqual(pads, make(sixBots).boostPads, 'plaques déterministes');
  console.log('arcade plaques (index/décalage) :', pads.map((q) => `${q.index}/${q.lateral}`).join(' '));
  pads.forEach((q, i) => {
    assert.deepEqual(Object.keys(q).sort(), ['heading', 'id', 'index', 'lateral', 'length', 'width', 'x', 'z']);
    assert.equal(q.id, i);
    assert.ok(Math.abs(q.lateral) + q.width / 2 <= trackWidth / 2, `plaque ${i} dans la piste`);
    assert.ok(race.pickups.every((k) => Math.hypot(k.x - q.x, k.z - q.z) >= 25), `plaque ${i} loin des caisses`);
    assert.ok(race.cars.every((c) => Math.hypot(c.x - q.x, c.z - q.z) >= 40), `plaque ${i} loin de la grille`);
  });
  assert.ok(new Set(pads.map((q) => q.lateral)).size >= 3, 'décalages variés');

  // Une voiture sur une plaque au milieu d'une longue ligne droite
  const probe = make([{ id: 'p' }]);
  let straight = 0, bestK = Infinity;
  for (let i = 0; i < probe.count; i++) {
    let k = 0;
    for (let j = 0; j < 80; j++) k = Math.max(k, probe.curvature[(i + j) % probe.count]);
    if (k < bestK) { bestK = k; straight = i; }
  }
  const setup = (speed, style = 'rallye') => {
    const r = make([{ id: 'a', human: true, style }]);
    for (let t = 0; t < 3.1 * 60; t++) arcade.stepArcade(r, {}, 1 / 60);
    const p = r.track.points[straight], t = r.track.tangents[straight], car = r.cars[0];
    r.boostPads = [{ id: 0, index: straight, lateral: 0, x: p.x, z: p.z, heading: Math.atan2(t.x, t.z), width: 4, length: 6 }];
    Object.assign(car, { x: p.x, z: p.z, heading: Math.atan2(t.x, t.z), speed, lateralSpeed: 0, trackIndex: straight, prevIndex: straight, cum: straight, progress: straight, lateral: 0 });
    return r;
  };
  const drive = (r, input, seconds, pin = false) => {
    const log = [], events = [];
    for (let t = 0; t < Math.round(seconds * 60); t++) {
      arcade.stepArcade(r, { a: input }, 1 / 60);
      if (pin) r.cars[0].speed = 0; // maintenue sur la plaque
      log.push(r.cars[0].speed); events.push(...r.events);
    }
    return { log, events };
  };
  const full = { throttle: 1, brake: 0, steer: 0, handbrake: false };
  // Sans plaque : jamais au-dessus de la vitesse max. Avec : poussée ~1,2 s, puis retour à la vitesse max.
  let r = setup(top);
  r.boostPads = [];
  assert.ok(Math.max(...drive(r, full, 2).log) <= top + 1e-6);
  r = setup(top);
  let { log, events } = drive(r, full, 4);
  const hits = events.filter((e) => e.type === 'boostPad');
  assert.deepEqual(hits.map((e) => [e.id, e.pad]), [['a', 0]], 'un seul déclenchement, événement {id, pad}');
  const at = (s) => log[Math.round(s * 60) - 1];
  assert.ok(Math.max(...log) > top * 1.12 && Math.max(...log) <= top * arcade.PAD_TOP + 1e-6, `poussée (${Math.max(...log)})`);
  assert.ok(at(1.0) > top * 1.05, `encore poussée à 1 s (${at(1.0)})`);
  assert.ok(at(3.5) <= top + 0.01, `retour à la vitesse max (${at(3.5)})`);
  assert.ok(r.cars[0].padBoostUntil > 0 && r.cars[0].boostUntil === 0, 'champ distinct de la nitro');

  // Voiture maintenue sur la plaque : re-déclenchement toutes les 1 s au plus
  r = setup(0);
  ({ events } = drive(r, full, 3.5, true));
  const times = events.filter((e) => e.type === 'boostPad').map((e) => e.time);
  assert.ok(times.length >= 3 && times.length <= 4, `re-déclenchements (${times})`);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= arcade.PAD_RETRIGGER - 1e-6, `pas avant 1 s (${times})`);

  // Nitro + plaque : le maximum, jamais le produit
  r = setup(top * 1.3);
  r.cars[0].boostUntil = r.time + 5;
  ({ log } = drive(r, full, 2.5));
  assert.ok(Math.max(...log) <= top * arcade.NITRO_TOP + 1e-6 && Math.max(...log) > top * 1.3, `plafond nitro (${Math.max(...log)})`);

  // Épave et arrivée : aucun effet
  for (const state of ['wrecked', 'finished']) {
    r = setup(0);
    r.cars[0][state] = true;
    r.cars[0].wreckUntil = Infinity;
    ({ events } = drive(r, full, 1));
    assert.ok(!events.some((e) => e.type === 'boostPad') && r.cars[0].padBoostUntil === 0, `${state} : rien`);
  }

  // Bots : plus de plaques en difficile qu'en facile, course toujours sur la piste, et plus rapide que sans plaques
  const play = (difficulty, seed, withPads = true) => {
    const g = make(sixBots, { seed, difficulty });
    if (!withPads) g.boostPads = [];
    let taken = 0;
    for (let t = 0; t < 500 * 60 && !g.over; t++) {
      arcade.stepArcade(g, {}, 1 / 60);
      taken += g.events.filter((e) => e.type === 'boostPad').length;
      for (const car of g.cars) assert.ok(Math.abs(car.lateral) <= trackWidth / 2 + 1e-6);
    }
    assert.ok(g.cars.every((car) => car.finished));
    return { taken, mean: g.cars.reduce((sum, car) => sum + car.finishTime, 0) / g.cars.length };
  };
  const taken = { facile: 0, normal: 0, difficile: 0 };
  for (const seed of [3, 4, 5]) for (const level of Object.keys(taken)) taken[level] += play(level, seed).taken;
  assert.ok(taken.difficile > taken.normal && taken.normal > taken.facile, `plaques prises ${JSON.stringify(taken)}`);
  const withPads = play('normal', 3), without = play('normal', 3, false);
  assert.ok(withPads.mean < without.mean, `les plaques accélèrent (${withPads.mean} < ${without.mean})`);
  console.log('arcade plaques prises par les bots (6 bots, 3 tours, seeds 3-5) :', JSON.stringify(taken), '| normal seed 3 :', without.mean.toFixed(1), '->', withPads.mean.toFixed(1), 's');
}

// Caractère des véhicules : notes, solidité, équilibre des temps et des victoires (bots).
async function checkArcadeVehicles() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const names = Object.keys(arcade.STYLES);
  const best = (key) => Math.max(...names.map((n) => arcade.vehicleRatings(n)[key]));
  // Notes : 4 clés, de 1 à 5 par pas de 0,5, extrêmes attendus, style inconnu -> rallye
  for (const name of names) {
    const ratings = arcade.vehicleRatings(name);
    assert.deepEqual(Object.keys(ratings), ['vitesse', 'acceleration', 'maniabilite', 'solidite']);
    for (const value of Object.values(ratings)) assert.ok(value >= 1 && value <= 5 && value * 2 === Math.round(value * 2), `${name} ${JSON.stringify(ratings)}`);
  }
  assert.deepEqual(arcade.vehicleRatings('inconnu'), arcade.vehicleRatings('rallye'));
  assert.deepEqual(Object.values(arcade.vehicleRatings('rallye')), [3, 3, 3, 3], 'la rallye vaut 3 partout');
  assert.ok(arcade.vehicleRatings('trottinette').acceleration >= 4 && arcade.vehicleRatings('buggy').acceleration >= 4 && arcade.vehicleRatings('moto').acceleration >= 4);
  assert.ok(arcade.vehicleRatings('f1').maniabilite > arcade.vehicleRatings('coupe').maniabilite && arcade.vehicleRatings('coupe').maniabilite < 3);
  assert.ok(arcade.vehicleRatings('pickup').maniabilite <= 2 && arcade.vehicleRatings('trex').maniabilite <= 2 && arcade.vehicleRatings('moto').maniabilite >= 3.5);
  assert.ok(arcade.vehicleRatings('pickup').solidite >= 4 && arcade.vehicleRatings('moto').solidite <= 1.5 && arcade.vehicleRatings('trottinette').solidite <= 1.5);
  assert.equal(arcade.vehicleRatings('f1').vitesse, best('vitesse'));
  assert.equal(arcade.vehicleRatings('trex').solidite, best('solidite'));
  assert.equal(Math.max(arcade.vehicleRatings('moto').maniabilite, arcade.vehicleRatings('trottinette').maniabilite), best('maniabilite'));
  assert.ok(names.every((n) => arcade.vehicleRatings('trottinette').vitesse <= arcade.vehicleRatings(n).vitesse), 'trottinette la plus lente');
  // Fiche brute : la trottinette démarre plus vite que la rallye (0-50) et reste proche sur le 0-100 (accelFalloff)
  const prof = (n) => arcade.vehicleProfile(n);
  assert.deepEqual(Object.keys(prof('trex')).sort(), ['grip', 'half', 'mass', 'style', 'top', 'toughness', 'yaw', 'zeroTo100', 'zeroTo50']);
  assert.equal(prof('inconnu').style, 'rallye');
  assert.ok(prof('trottinette').zeroTo50 < prof('rallye').zeroTo50 && prof('trottinette').zeroTo100 < prof('rallye').zeroTo100 * 1.2);
  assert.ok(prof('f1').top > prof('rallye').top && prof('trex').mass > prof('pickup').mass && prof('pickup').mass > prof('rallye').mass);

  // Rayon de virage réel (même vitesse 20 m/s, plein braquage, piste très large) : suit l'ordre des notes de maniabilité
  const radius = (style) => {
    const r = arcade.createArcadeRace({ track, trackWidth: 400, drivers: [{ id: 'a', human: true, style }] });
    const car = r.cars[0], turn = { throttle: 0, brake: 0, steer: 1, handbrake: false };
    let h0 = 0;
    for (let t = 0; t < 3.1 * 60 + 150; t++) {
      if (t >= 3.1 * 60) { car.speed = 20; car.lateralSpeed = 0; }
      if (t === 3.1 * 60 + 60) h0 = car.heading;
      arcade.stepArcade(r, { a: turn }, 1 / 60);
    }
    return 20 / (Math.abs(car.heading - h0) / 1.5);
  };
  const rad = Object.fromEntries(names.map((n) => [n, radius(n)]));
  assert.ok(rad.trottinette < rad.f1 && rad.f1 < rad.pickup, `rayons ${JSON.stringify(rad)}`);
  assert.ok(rad.buggy < rad.rallye && rad.rallye < rad.trex, `rayons ${JSON.stringify(rad)}`);
  console.log('arcade rayon de virage à 20 m/s (m) :', names.map((n) => `${n} ${rad[n].toFixed(1)}`).join(' | '));

  // Même choc (une mine posée sur la voiture à l'arrêt) : le T-Rex perd moins que la moto, à l'identique du multiplicateur
  const race = arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'a', human: true, style: 'trex' }, { id: 'b', human: true, style: 'moto' }] });
  for (let t = 0; t < 3.1 * 60; t++) arcade.stepArcade(race, {}, 1 / 60);
  for (const car of race.cars) race.mines.push({ id: race.nextId++, x: car.x, z: car.z, owner: 'z', armedAt: 0, expiresAt: Infinity });
  arcade.stepArcade(race, {}, 1 / 60);
  const lost = Object.fromEntries(race.cars.map((c) => [c.style, arcade.MAX_HEALTH - c.health]));
  assert.ok(lost.trex > 0 && lost.trex < lost.moto, `dégâts de mine ${JSON.stringify(lost)}`);
  assert.ok(Math.abs(lost.trex / lost.moto - arcade.STYLES.trex.toughness / arcade.STYLES.moto.toughness) < 1e-6);

  // Temps de course seul (3 tours, même graine, même niveau) : chaque style à ±6 % de la rallye
  const play = (drivers, seed) => {
    const r = arcade.createArcadeRace({ track, trackWidth, drivers, seed });
    for (let t = 0; t < 500 * 60 && !r.over; t++) {
      arcade.stepArcade(r, {}, 1 / 60);
      for (const car of r.cars) assert.ok(Math.abs(car.lateral) <= trackWidth / 2 + 1e-6, 'reste sur la piste');
    }
    assert.ok(r.cars.every((c) => c.finished));
    return r;
  };
  const solo = (style, seed) => play([{ id: 'a', style }], seed).cars[0].finishTime;
  const times = {};
  for (const name of names) times[name] = [3, 7].map((seed) => solo(name, seed) / solo('rallye', seed));
  for (const name of names) for (const ratio of times[name]) assert.ok(Math.abs(ratio - 1) <= 0.06, `${name} seul : ${ratio}`);
  console.log('arcade temps seul / rallye (seeds 3, 7) :', names.map((n) => `${n} ${times[n].map((x) => x.toFixed(3)).join('/')}`).join(' | '));

  // Courses mixtes à 6 bots (grille tournante) : déterministes, jamais gagnées par le même style
  const mixed = (seed) => {
    const picked = names.filter((_, i) => i !== seed % 8 && i !== (seed + 3) % 8), turn = seed % 6;
    return picked.slice(turn).concat(picked.slice(0, turn)).map((style, i) => ({ id: `b${i}`, style }));
  };
  const wins = Object.fromEntries(names.map((n) => [n, 0]));
  for (let seed = 1; seed <= 12; seed++) {
    const r = play(mixed(seed), seed);
    wins[arcade.arcadeRanking(r)[0].style]++;
    if (seed === 1) assert.deepEqual(r.cars.map((c) => c.finishTime), play(mixed(seed), seed).cars.map((c) => c.finishTime), 'déterministe');
  }
  assert.ok(Object.values(wins).filter((n) => n > 0).length >= 4 && Math.max(...Object.values(wins)) <= 8, `victoires ${JSON.stringify(wins)}`);
  console.log('arcade victoires (6 bots mixtes, seeds 1-12) :', JSON.stringify(wins));
}

// ---- Mode course en ligne ----

// Client SSE du mode course : garde tous les messages reçus (salon et instantanés), horodatés à la réception.
async function openCourse(base, query) {
  const response = await fetch(`${base}/events?${query}`);
  const client = { status: response.status, frames: [], lobby: null, leave: () => {} };
  if (response.status !== 200) return client;
  const reader = response.body.getReader();
  client.leave = () => reader.cancel();
  let welcomed;
  const welcome = new Promise((resolve) => { welcomed = resolve; });
  (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }));
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
        const block = buffer.slice(0, end);
        const data = JSON.parse(/data: (.*)/.exec(block)[1]);
        if (/^event: welcome/.test(block)) { Object.assign(client, data); welcomed(); }
        else if (data.kind === 'frame') client.frames.push({ ...data, size: block.length, receivedAt: performance.now() });
        else client.lobby = data;
      }
    }
  })();
  await welcome;
  client.car = (id = client.id) => client.frames.at(-1)?.snap.cars.find((car) => car.id === id);
  client.events = (type) => client.frames.flatMap((frame) => frame.snap.events).filter((event) => event.type === type);
  return client;
}

async function checkCourseTrack() {
  const { buildTrack } = await loadSimulation();
  const expected = buildTrack();
  const { track, trackWidth } = await getTrack();
  assert.equal(trackWidth, 16);
  assert.equal(track.points.length, expected.points.length);
  let worst = 0;
  track.points.forEach((point, i) => {
    worst = Math.max(worst, Math.hypot(point.x - expected.points[i].x, point.z - expected.points[i].z), Math.hypot(track.tangents[i].x - expected.tangents[i].x, track.tangents[i].z - expected.tangents[i].z));
  });
  assert(worst < 1e-3 && Math.abs(track.length - expected.length) < 0.01, `piste du serveur = piste d'index.html (écart max ${worst})`);
}

async function checkArcadeSnapshot() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const drivers = [{ id: 'me', human: true, style: 'rallye' }, ...['coupe', 'pickup', 'buggy', 'f1', 'moto'].map((style, i) => ({ id: `b${i}`, style }))];
  const config = { track, trackWidth, drivers, seed: 5 };
  const server = arcade.createArcadeRace(config), mirror = arcade.createArcadeRace(config);
  const full = { throttle: 1, brake: 0, steer: 0, handbrake: false };
  let checked = 0, withMines = 0, withRockets = 0;
  for (let frame = 1; frame <= 60 * 60; frame++) {
    arcade.stepArcade(server, { me: full }, 1 / 60);
    if (frame % 20) continue;
    const snap = JSON.parse(JSON.stringify(arcade.snapshotArcade(server, server.events)));
    arcade.applyArcadeSnapshot(mirror, snap);
    checked++;
    withMines += server.mines.length > 0;
    withRockets += server.projectiles.length > 0;
    assert.equal(mirror.cars.length, server.cars.length);
    server.cars.forEach((car, i) => {
      const copy = mirror.cars[i];
      for (const [key, digits] of [['x', 2], ['z', 2], ['heading', 3], ['speed', 2], ['lateralSpeed', 2], ['steer', 3], ['health', 1], ['ghostUntil', 3], ['boostUntil', 3], ['padBoostUntil', 3], ['shieldUntil', 3], ['progress', 2], ['finishTime', 3]]) {
        assert(Math.abs(car[key] - copy[key]) <= 0.5 * 10 ** -digits + 1e-9, `${car.id}.${key} : ${car[key]} / ${copy[key]}`);
      }
      for (const key of ['wrecked', 'hitKind', 'lap', 'lapsDone', 'finished', 'trackIndex']) assert.equal(copy[key], car[key], `${car.id}.${key}`);
      assert.deepEqual(copy.bonuses, car.bonuses);
      assert.equal(copy.hitAt === -Infinity, car.hitAt === -Infinity, 'hitAt jamais touché reste -Infinity');
      assert(Math.abs(copy.lateral - car.lateral) < 0.02, 'lateral recalculé');
    });
    assert.deepEqual(mirror.pickups.map((k) => k.active), server.pickups.map((k) => k.active));
    assert.deepEqual(mirror.mines.map((m) => m.id), server.mines.map((m) => m.id));
    assert.deepEqual(mirror.projectiles.map((p) => p.id), server.projectiles.map((p) => p.id));
    assert.deepEqual(mirror.events.map((e) => e.type), server.events.map((e) => e.type));
    assert.equal(mirror.started, server.started);
    assert(Math.abs(mirror.time - server.time) < 1e-3);
  }
  assert(checked >= 150 && withMines > 0 && withRockets > 0, `l'aller-retour a couvert mines (${withMines}) et fusées (${withRockets})`);
  // Un joueur parti disparaît de la course locale
  server.cars = server.cars.filter((car) => car.id !== 'b2');
  arcade.applyArcadeSnapshot(mirror, arcade.snapshotArcade(server, []));
  assert(!mirror.cars.some((car) => car.id === 'b2'));
  // Taille d'un instantané de 6 voitures (hors UUID de joueurs)
  console.log(`course en ligne : instantané de 6 voitures ${JSON.stringify(arcade.snapshotArcade(server, [])).length} octets`);
}

async function checkPredictArcadeCar() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const make = () => arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'me', human: true, style: 'coupe' }], seed: 9 });
  const real = make(), predicted = make();
  let boosted = 0;
  for (let frame = 0; frame < 60 * 40; frame++) {
    const t = frame / 60;
    const input = { throttle: t % 9 < 7 ? 1 : 0, brake: t % 9 >= 7 ? 1 : 0, steer: Math.sin(t * 0.9), handbrake: frame % 400 > 380 };
    arcade.stepArcade(real, { me: input }, 1 / 60);
    arcade.predictArcadeCar(predicted, 'me', input, 1 / 60);
    boosted += predicted.cars[0].padBoostUntil > predicted.time;
    for (const key of ['x', 'z', 'heading', 'speed', 'lateralSpeed', 'steer', 'health', 'padBoostUntil', 'trackIndex']) {
      assert(Math.abs(real.cars[0][key] - predicted.cars[0][key]) < 1e-9, `frame ${frame} : ${key} ${real.cars[0][key]} / ${predicted.cars[0][key]}`);
    }
  }
  assert(boosted > 0 && real.cars[0].wallImpact > 0, 'le scénario passe par une plaque et touche un bord');
  assert.equal(predicted.events.length, 0, 'la prédiction ne produit aucun événement');
}

// Écart (m) entre les capsules de deux voitures (négatif : interpénétrées), par échantillonnage de leurs axes.
function capsuleGap(a, b) {
  const ha = arcade.STYLES[a.style].half, hb = arcade.STYLES[b.style].half;
  const point = (car, h, f) => [car.x + Math.sin(car.heading) * h * f, car.z + Math.cos(car.heading) * h * f];
  let min = Infinity;
  for (let i = 0; i <= 20; i++) for (let k = 0; k <= 20; k++) {
    const [ax, az] = point(a, ha, i / 10 - 1), [bx, bz] = point(b, hb, k / 10 - 1);
    min = Math.min(min, Math.hypot(ax - bx, az - bz));
  }
  return min - ha - hb;
}

// Prédiction client en ligne : ma voiture heurte les autres, passées comme obstacles cinématiques (avancés à leur vitesse), sans dégâts ni événement.
async function checkPredictCarContact() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const race = arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'me', human: true, style: 'rallye' }, { id: 'other', human: true, style: 'coupe' }], seed: 9 });
  while (!race.started) arcade.predictArcadeCar(race, 'me', {}, 1 / 60);
  const me = race.cars[0];
  const ahead = (d, speed) => ({ id: 'other', style: 'coupe', x: me.x + Math.sin(me.heading) * d, z: me.z + Math.cos(me.heading) * d, heading: me.heading, speed, lateralSpeed: 0, wrecked: false, finished: false, ghostUntil: 0 });
  // Obstacle arrêté 10 m devant : ma voiture s'y arrête et le pousse, sans jamais le traverser
  const parked = ahead(10, 0);
  let closest = Infinity, drop = 0;
  for (let frame = 0; frame < 120; frame++) {
    const speed = me.speed;
    arcade.predictArcadeCar(race, 'me', { throttle: 1 }, 1 / 60, [parked]);
    closest = Math.min(closest, capsuleGap(me, parked));
    drop = Math.max(drop, speed - me.speed);
  }
  assert(closest > -0.05, `la voiture prédite ne traverse pas l'obstacle (écart minimal ${closest.toFixed(2)} m)`);
  assert(parked.speed > 1 && drop > 2, `le choc repousse l'obstacle (${parked.speed.toFixed(1)} m/s) et me freine (${drop.toFixed(1)} m/s perdus d'un coup)`);
  assert.equal(me.health, 100, 'aucun dégât prédit : le serveur en décide');
  assert.equal(race.events.length, 0, 'aucun événement prédit');
  // Obstacle en mouvement : il avance à sa vitesse entre deux pas
  const rolling = ahead(30, 20);
  const start = { x: rolling.x, z: rolling.z };
  arcade.predictArcadeCar(race, 'me', {}, 0.1, [rolling]);
  assert(Math.abs(Math.hypot(rolling.x - start.x, rolling.z - start.z) - 2) < 0.05, 'l’obstacle avance de 20 m/s × 0,1 s');
  // Obstacle fantôme ou épave : ignoré
  const ghost = { ...ahead(0.5, 0), ghostUntil: race.time + 5 };
  const before = { x: me.x, z: me.z };
  arcade.predictArcadeCar(race, 'me', {}, 1 / 60, [ghost]);
  assert(Math.hypot(me.x - before.x, me.z - before.z) < 0.5, 'un fantôme ne repousse pas');
}

async function checkArcadeRenderPose() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const make = () => arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'me', human: true, style: 'rallye' }], seed: 3 });
  const full = { throttle: 1, brake: 0, steer: 0, handbrake: false };
  const std = (values) => { const mean = values.reduce((a, b) => a + b, 0) / values.length; return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length); };
  // Lissage : vitesse apparente (déplacement / dt) de la pose brute x/z contre la pose de rendu rx/rz, sur 300 images à dt irrégulier.
  for (const [a, b, max] of [[0.015, 0.018, 0.3], [0.016, 0.017, 0.3]]) {
    const race = arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'me', style: 'rallye' }], seed: 3 }); // un bot : il suit la piste
    const car = race.cars[0];
    assert.deepEqual([car.rx, car.rz, car.rheading], [car.x, car.z, car.heading], 'sur la grille, pose de rendu = position');
    for (let i = 0; i < 60 * 8; i++) arcade.stepArcade(race, { me: full }, 1 / 60);
    assert(car.speed > 20, `voiture lancée (${car.speed})`);
    let last = { x: car.x, z: car.z, rx: car.rx, rz: car.rz };
    const raw = [], smooth = [];
    for (let i = 0; i < 300; i++) {
      const dt = i % 2 ? b : a;
      arcade.stepArcade(race, { me: full }, dt);
      assert(race.alpha >= 0 && race.alpha < 1, `alpha dans [0,1) (${race.alpha})`);
      raw.push(Math.hypot(car.x - last.x, car.z - last.z) / dt); smooth.push(Math.hypot(car.rx - last.rx, car.rz - last.rz) / dt); // vitesses apparentes, m/s
      last = { x: car.x, z: car.z, rx: car.rx, rz: car.rz };
    }
    const jump = (v) => std(v.slice(1).map((x, i) => x - v[i])); // variation d'une image à l'autre : insensible à l'accélération lente
    const ratio = jump(smooth) / jump(raw);
    console.log(`pose interpolée (dt ${a * 1000}/${b * 1000} ms, ${car.speed.toFixed(0)} m/s) : écart-type de la variation image à image de la vitesse apparente ${jump(raw).toFixed(2)} m/s (x/z) contre ${jump(smooth).toFixed(2)} m/s (rx/rz), rapport ${ratio.toFixed(3)}`);
    assert(ratio < max, `rendu nettement plus régulier (rapport ${ratio})`);
  }
  // Cap autour de ±π : jamais d'interpolation par zéro
  const turn = make();
  const tc = turn.cars[0];
  for (let i = 0; i < 60 * 4; i++) arcade.stepArcade(turn, { me: full }, 1 / 60);
  tc.heading = Math.PI - 0.02;
  let crossed = false;
  for (let i = 0; i < 60; i++) {
    arcade.stepArcade(turn, { me: { ...full, throttle: 0.2, steer: -1 } }, 1 / 60);
    crossed ||= tc.heading > Math.PI || tc.heading < 0;
    assert(Math.abs(tc.rheading - tc.heading) < 0.2, `rheading ${tc.rheading} proche de heading ${tc.heading}`);
  }
  assert(crossed, 'le scénario franchit ±π');
  // Réapparition : pas d'interpolation à travers le saut
  const wreck = make();
  const wc = wreck.cars[0];
  for (let i = 0; i < 60 * 4; i++) arcade.stepArcade(wreck, { me: { ...full, throttle: 0 } }, 1 / 60);
  const t = track.tangents[wc.trackIndex];
  const c0 = track.points[wc.trackIndex]; wc.x = c0.x + -t.z * 5; wc.z = c0.z + t.x * 5; wc.speed = 0; wc.wrecked = true; wc.wreckUntil = wreck.time + 0.05;
  const from = { x: wc.x, z: wc.z };
  let jumped = false;
  for (let i = 0; i < 20 && !jumped; i++) {
    arcade.stepArcade(wreck, { me: { ...full, throttle: 0 } }, 1 / 60);
    if (wreck.events.some((e) => e.type === 'respawn')) {
      jumped = true;
      assert(Math.hypot(wc.x - from.x, wc.z - from.z) > 3.5, 'la voiture a bien sauté');
      assert(Math.hypot(wc.rx - wc.x, wc.rz - wc.z) < 0.05, 'rendu à la nouvelle position, pas entre les deux');
    }
  }
  assert(jumped, 'réapparition vue');
  // Prédiction : mêmes poses de rendu que la course réelle
  const real = make(), predicted = make();
  for (let i = 0; i < 60 * 6; i++) {
    const dt = i % 2 ? 0.018 : 0.015;
    arcade.stepArcade(real, { me: full }, dt);
    arcade.predictArcadeCar(predicted, 'me', full, dt);
    for (const key of ['rx', 'rz', 'rheading']) assert(Math.abs(real.cars[0][key] - predicted.cars[0][key]) < 1e-9 && Number.isFinite(predicted.cars[0][key]), `prédiction : ${key}`);
  }
  assert.equal(predicted.alpha, real.alpha);
  // Instantané : pose de rendu = position
  const mirror = make();
  arcade.applyArcadeSnapshot(mirror, JSON.parse(JSON.stringify(arcade.snapshotArcade(real))));
  const mc = mirror.cars[0];
  assert.deepEqual([mc.rx, mc.rz, mc.rheading], [mc.x, mc.z, mc.heading]);
}

async function checkWrongWay() {
  const { buildTrack, trackWidth } = await loadSimulation();
  const track = buildTrack();
  const drivers = [{ id: 'me', human: true, style: 'rallye' }, ...['coupe', 'pickup', 'buggy', 'f1', 'moto'].map((style, i) => ({ id: `b${i}`, style }))];
  const full = { throttle: 1, brake: 0, steer: 0, handbrake: false };
  // Course de 6 : personne à contresens au départ, ni les bots en course normale
  const race = arcade.createArcadeRace({ track, trackWidth, drivers, seed: 11, laps: 2 });
  const alerts = [];
  for (let i = 0; i < 60 * 200 && !race.over; i++) {
    arcade.stepArcade(race, { me: full }, 1 / 60);
    alerts.push(...race.events.filter((e) => e.type === 'wrongWay'));
    if (!race.started) assert(race.cars.every((c) => !c.wrongWay), 'pas de contresens pendant le compte à rebours');
  }
  assert(race.cars.some((c) => c.finished), 'la course a avancé');
  assert.deepEqual(alerts.filter((e) => e.id.startsWith('b')), [], 'aucun bot à contresens');
  // Voiture lancée à l'envers : alerte en moins d'une seconde, levée après demi-tour
  const solo = arcade.createArcadeRace({ track, trackWidth, drivers: [drivers[0]], seed: 2 });
  const car = solo.cars[0];
  for (let i = 0; i < 60 * 3.5; i++) arcade.stepArcade(solo, { me: full }, 1 / 60);
  car.heading += Math.PI; car.speed = 20; car.lateralSpeed = 0;
  let onAt = null;
  const events = [];
  for (let i = 0; i < 60 && onAt === null; i++) {
    arcade.stepArcade(solo, { me: full }, 1 / 60);
    events.push(...solo.events.filter((e) => e.type === 'wrongWay'));
    if (car.wrongWay) onAt = (i + 1) / 60;
  }
  assert(onAt !== null && onAt < 1, `contresens détecté en moins d'une seconde (${onAt})`);
  assert.deepEqual(events.map(({ id, on }) => ({ id, on })), [{ id: 'me', on: true }]);
  const snap = JSON.parse(JSON.stringify(arcade.snapshotArcade(solo)));
  assert.equal(snap.cars[0].wrongWay, true, 'l’instantané porte wrongWay');
  const mirror = arcade.createArcadeRace({ track, trackWidth, drivers: [drivers[0]], seed: 2 });
  arcade.applyArcadeSnapshot(mirror, snap);
  assert.equal(mirror.cars[0].wrongWay, true, 'et le miroir le relit');
  car.heading -= Math.PI;
  let offAt = null;
  for (let i = 0; i < 60 && offAt === null; i++) {
    arcade.stepArcade(solo, { me: full }, 1 / 60);
    events.push(...solo.events.filter((e) => e.type === 'wrongWay'));
    if (!car.wrongWay) offAt = (i + 1) / 60;
  }
  assert(offAt !== null && offAt < 1, `contresens levé après demi-tour (${offAt})`);
  assert.deepEqual(events.map((e) => e.on), [true, false]);
}

async function checkCourseOnline() {
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const get = async (route) => (await fetch(base + route)).json();

  const ana = await openCourse(base, 'room=new&mode=course&name=Ana&model=buggy&map=desert');
  const bao = await openCourse(base, `room=${ana.roomId}&name=Bao&model=moto`);
  const frappe = await join(base, 'Frappe', 'new');
  assert.equal(ana.mode, 'course', 'le jeton de bienvenue porte le mode');
  assert.deepEqual((await get('/rooms')).map((room) => [room.id, room.mode, room.maxPlayers]).sort(), [[ana.roomId, 'course', 8], [frappe.roomId, 'frappe', 12]].sort(), '/rooms expose le mode de chaque salon');
  let lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.mode, lobby.phase, lobby.map, lobby.opponents, lobby.laps], ['course', 'lobby', 'desert', 'normal', 3], 'réglages par défaut du salon course');
  assert.deepEqual(lobby.players.map((player) => player.name), ['Ana', 'Bao']);

  assert.equal((await post('/settings', { token: bao.token, opponents: 'aucun' })).status, 409, 'seul l’hôte règle');
  assert.equal((await post('/settings', { token: ana.token, opponents: 'aucun', laps: 1, map: 'ville' })).status, 204);
  await post('/settings', { token: ana.token, opponents: 'terrible', laps: 4 });
  lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.opponents, lobby.laps, lobby.map], ['aucun', 1, 'ville'], 'valeurs hors liste refusées');
  assert.equal((await post('/start', { token: bao.token })).status, 409, 'seul l’hôte lance');
  assert.equal((await post('/drive', { token: ana.token, seq: 1, input: { throttle: 1 } })).status, 409, 'pas d’entrée avant le départ');
  assert.equal((await post('/start', { token: ana.token })).status, 204);
  assert.equal((await post('/start', { token: ana.token })).status, 409, 'pas de relance pendant la course');
  assert((await get('/rooms')).find((room) => room.id === ana.roomId).racing, '/rooms signale la course en cours');
  lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.phase, lobby.race.laps, lobby.race.drivers.length, lobby.race.drivers.map((driver) => driver.style)], ['racing', 1, 2, ['buggy', 'moto']], 'sans adversaires : seuls les humains');
  assert(!JSON.stringify(lobby).includes(ana.token), 'le jeton n’est jamais diffusé');

  // Cadence et compte à rebours
  await pause(1500);
  const frames = ana.frames;
  const span = (frames.at(-1).receivedAt - frames[0].receivedAt) / 1000;
  const rate = (frames.length - 1) / span;
  assert(rate > 16 && rate < 24, `~20 instantanés par seconde (${rate.toFixed(1)})`);
  assert(frames[0].snap.countdown > frames.at(-1).snap.countdown && !frames.at(-1).snap.started, 'le compte à rebours descend');
  assert(Math.abs(frames.at(-1).serverTime - Date.now()) < 2000 && frames.at(-1).raceId === lobby.raceId);
  console.log(`course en ligne : ${rate.toFixed(1)} instantanés/s, ${Math.round(frames.reduce((sum, frame) => sum + frame.size, 0) / frames.length)} octets chacun (2 voitures)`);
  const startedAt = ana.frames.at(-1).serverTime;
  assert.deepEqual([ana.car().speed, bao.car().speed], [0, 0], 'rien ne bouge avant le départ');
  for (let waited = 0; !ana.frames.at(-1).snap.started && waited < 5000; waited += 50) await pause(50);
  assert(ana.frames.at(-1).snap.started && ana.events('go').length === 1, 'la course démarre (événement go)');

  // Entrées : validation, ordre, conduite
  const drive = (player, seq, input) => post('/drive', { token: player.token, seq, input });
  const full = { throttle: 1, brake: 0, steer: 0, handbrake: false };
  for (const bad of [{ throttle: 2 }, { throttle: '1' }, { steer: -1.5 }, { brake: -0.1 }, { handbrake: 1 }, { fireCount: 1.5 }, { fireCount: -1 }, { swapCount: '2' }, [], 'x', null]) {
    assert.equal((await drive(ana, 1, bad)).status, 409, `entrée refusée : ${JSON.stringify(bad)}`);
  }
  assert.equal((await post('/drive', { token: ana.token, seq: 1.5, input: full })).status, 409, 'seq entier');
  assert.equal((await post('/drive', { token: ana.id, seq: 1, input: full })).status, 409, 'l’id ne sert pas de jeton');
  assert.equal((await drive(ana, 10, full)).status, 204);
  assert.equal((await drive(ana, 9, { ...full, steer: 1 })).status, 409, 'seq hors d’ordre ignoré');
  assert.equal((await drive(ana, 10, full)).status, 409, 'seq rejoué ignoré');
  let seq = 11;
  const beat = setInterval(() => drive(ana, seq++, full).catch(() => {}), 250);
  await pause(1500);
  clearInterval(beat);
  const origin = ana.frames.find((frame) => frame.snap.started).snap.cars[0];
  assert(ana.car().speed > 5 && Math.hypot(ana.car().x - origin.x, ana.car().z - origin.z) > 5, `la voiture d'Ana avance (${ana.car().speed})`);
  assert.equal(bao.car().speed, 0, 'Bao n’envoie rien : sa voiture reste');
  const driven = rooms.get(ana.roomId).course.race.cars.find((car) => car.id === ana.id);
  assert.equal(driven.lastInput.throttle, 1, 'tant que les messages arrivent, l’accélérateur est tenu');
  assert(ana.frames.at(-1).acks[ana.id] >= 11, 'le serveur accuse la dernière entrée prise');

  // Entrée périmée : point mort
  await pause(2200);
  assert.equal(driven.lastInput.throttle, 0, 'sans nouvelles depuis plus d’une seconde : point mort');

  // Appuis de bonus : un front par incrément, sens de tir lu au moment de l'appui
  const room = rooms.get(ana.roomId);
  const anaCar = room.course.race.cars.find((car) => car.id === ana.id);
  anaCar.bonuses.push('nitro', 'mine');
  const before = ana.events('bonusUsed').length;
  assert.equal((await drive(ana, seq++, { ...full, fire: true, fireCount: 1 })).status, 204);
  assert.equal((await drive(ana, seq++, { ...full, fire: false, fireCount: 1 })).status, 204);
  await pause(250);
  const used = ana.events('bonusUsed').slice(before);
  assert.deepEqual(used.map((event) => [event.id, event.bonus]), [[ana.id, 'nitro']], 'fireCount incrémenté : un bonus utilisé, une seule fois');
  assert.deepEqual(anaCar.bonuses, ['mine']);
  assert.equal((await drive(ana, seq++, { ...full, fireCount: 2 })).status, 204);
  await pause(250);
  assert.equal(ana.events('bonusUsed').length - before, 2, 'le deuxième appui tire le suivant');
  assert(ana.car().bonuses.length === 0 && ana.events('boost').length === 1);
  assert.equal(room.course.race.mines.length, 1, 'la mine est posée');
  assert.equal(bao.car().bonuses.length, 0);
  assert.deepEqual([...new Set(ana.frames.map((frame) => frame.snap.cars.length))], [2]);

  // Un joueur qui part : sa voiture est retirée, l'événement `left` est diffusé, l'hôte reste
  const baoId = bao.id;
  bao.leave();
  await pause(300);
  assert(!ana.car(baoId) && ana.events('left').some((event) => event.id === baoId), 'la voiture de Bao quitte la course');
  assert.equal(ana.frames.at(-1).snap.cars.length, 1);

  // Fin de course (horloge simulée) : la dernière arrivée close la course dans les 15 s, puis relance possible
  const race = room.course.race;
  anaCar.finished = true; anaCar.finishTime = race.time; race.humanFinishAt = race.time;
  let fake = Date.now() + 100;
  for (let i = 0; i < 100 && !race.over; i++, fake += 200) courseTick(fake);
  assert(race.over, 'la course se termine');
  await pause(150);
  assert(ana.frames.at(-1).snap.over && ana.events('over').length === 1, 'dernier instantané : course finie');
  assert.equal((await get(`/state?room=${ana.roomId}`)).phase, 'over');
  assert.equal((await post('/settings', { token: ana.token, opponents: 'facile', laps: 2 })).status, 204);
  assert.equal((await post('/start', { token: ana.token })).status, 204, 'relance possible une fois finie');
  lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.phase, lobby.race.laps, lobby.race.difficulty, lobby.race.drivers.length], ['racing', 2, 'facile', 6], 'bots : on complète jusqu’à 6 voitures');
  assert(lobby.race.drivers.filter((driver) => !driver.human).every((driver) => driver.color !== undefined && driver.name) && new Set(lobby.race.drivers.map((driver) => driver.color)).size === 6);
  await pause(400);
  assert.equal(ana.frames.at(-1).raceId, lobby.raceId);
  assert.equal(ana.frames.at(-1).snap.cars.length, 6);

  // Retour au salon : hôte seul, course finie seulement ; la course est effacée, les réglages rouvrent, /start relance
  assert.equal((await post('/lobby', { token: ana.token })).status, 409, 'pas de retour au salon pendant la course');
  const liveRace = room.course.race;
  liveRace.over = true;
  courseTick(Date.now() + 100);
  await pause(150);
  assert.equal((await get(`/state?room=${ana.roomId}`)).phase, 'over');
  const peer = await openCourse(base, `room=${ana.roomId}&name=Cid&model=coupe`);
  assert.equal((await post('/lobby', { token: peer.token })).status, 409, 'seul l’hôte revient au salon');
  assert.equal((await post('/lobby', { token: 'inconnu' })).status, 409);
  assert.equal((await post('/lobby', { token: ana.token })).status, 204);
  await pause(150);
  lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.phase, lobby.race, lobby.raceId], ['lobby', null, 0], 'course effacée côté salon');
  assert(ana.lobby.kind === 'lobby' && ana.lobby.phase === 'lobby' && peer.lobby.phase === 'lobby', 'message lobby diffusé à tous');
  assert.equal((await post('/lobby', { token: ana.token })).status, 409, 'déjà au salon');
  assert.equal((await post('/settings', { token: ana.token, laps: 1, map: 'foret', opponents: 'aucun' })).status, 204);
  lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.phase, lobby.laps, lobby.map, lobby.opponents], ['lobby', 1, 'foret', 'aucun'], 'réglages acceptés au salon');
  assert.equal((await post('/start', { token: ana.token })).status, 204, 'relance depuis le salon');
  lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.phase, lobby.race.laps, lobby.race.drivers.length], ['racing', 1, 2]);
  // Si l'hôte part, le suivant hérite
  ana.leave();
  await pause(300);
  assert.equal((await get(`/state?room=${ana.roomId}`)).hostId, peer.id, 'l’hôte suivant hérite');

  // 9e joueur refusé, salon vide supprimé
  const others = [];
  for (let i = 0; i < 7; i++) others.push(await openCourse(base, `room=${ana.roomId}&name=P${i}`));
  assert.equal((await openCourse(base, `room=${ana.roomId}&name=Trop`)).status, 503, '8 humains au plus');
  others.forEach((other) => other.leave());
  peer.leave();
  ana.leave();
  frappe.leave();
  await pause(300);
  assert.deepEqual(await get('/rooms'), [], 'les salons vides disparaissent');
  assert(!rooms.has(ana.roomId));
}

// Contact entre deux voitures humaines en ligne : le serveur les sépare (capsules jamais interpénétrées), les repousse et émet carHit.
async function checkCourseOnlineCarContact() {
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const scenario = async (label, place, inputs) => {
    const ana = await openCourse(base, 'room=new&mode=course&name=Ana&model=rallye&map=desert');
    const bao = await openCourse(base, `room=${ana.roomId}&name=Bao&model=coupe`);
    await post('/settings', { token: ana.token, opponents: 'aucun', laps: 1 });
    await post('/start', { token: ana.token });
    for (let waited = 0; !ana.frames.at(-1)?.snap.started && waited < 6000; waited += 50) await pause(50);
    const race = rooms.get(ana.roomId).course.race;
    const [a, b] = race.cars;
    place(a, b);
    const from = ana.frames.length;
    let seq = 1;
    const beat = setInterval(() => {
      post('/drive', { token: ana.token, seq, input: inputs.ana }).catch(() => {});
      post('/drive', { token: bao.token, seq, input: inputs.bao }).catch(() => {});
      seq++;
    }, 100);
    await pause(2000);
    clearInterval(beat);
    const frames = ana.frames.slice(from + 1);
    const cars = (frame) => [frame.snap.cars.find((car) => car.id === ana.id), frame.snap.cars.find((car) => car.id === bao.id)];
    const closest = Math.min(...frames.map((frame) => { const [x, y] = cars(frame); return capsuleGap({ ...x, style: 'rallye' }, { ...y, style: 'coupe' }); }));
    const hits = frames.flatMap((frame) => frame.snap.events).filter((event) => event.type === 'carHit' && [event.a, event.b].sort().join() === [ana.id, bao.id].sort().join());
    assert(hits.length >= 1, `${label} : un carHit entre les deux humains (${hits.length})`);
    assert(closest > -0.05, `${label} : jamais interpénétrées dans les instantanés (écart minimal ${closest.toFixed(2)} m)`);
    assert(bao.frames.flatMap((frame) => frame.snap.events).some((event) => event.type === 'carHit'), `${label} : l'autre joueur reçoit aussi le carHit`);
    console.log(`contact en ligne, ${label} : ${hits.length} carHit, écart minimal ${closest.toFixed(2)} m`);
    ana.leave();
    bao.leave();
    await pause(200);
    return { race, a, b };
  };
  const full = { throttle: 1, brake: 0, steer: 0, handbrake: false };
  // Par l'arrière : Bao arrêté 10 m devant Ana, qui accélère ; Bao doit être poussé.
  const rear = await scenario('par l’arrière', (a, b) => {
    b.x = a.x + Math.sin(a.heading) * 10; b.z = a.z + Math.cos(a.heading) * 10; b.heading = a.heading;
  }, { ana: full, bao: {} });
  assert(rear.b.progress > 3 || rear.b.speed > 1, 'Bao, percuté à l’arrêt, est poussé');
  // De côté : les deux roulent de front à 3 m l'une de l'autre, Ana braque vers Bao.
  await scenario('de côté', (a, b) => {
    b.x = a.x - Math.cos(a.heading) * 3; b.z = a.z + Math.sin(a.heading) * 3; b.heading = a.heading;
  }, { ana: { ...full, steer: 1 }, bao: full });
}

// ---- Client en ligne d'index.html joué dans Node contre le serveur ----

// Réseau simulé dans un sens : heure d'envoi -> heure d'arrivée (ms). Latence de base + gigue ; pauses d'économie d'énergie du Wi-Fi
// (ce qui part pendant une pause arrive groupé à sa fin) ; l'ordre est conservé (TCP).
function simulatedLink(rng, { base, jitter = 0, burst = null }) {
  const pauses = [];
  if (burst) for (let t = Date.now(), end = t + 120000; t < end;) {
    t += burst.every[0] + rng() * (burst.every[1] - burst.every[0]);
    const length = burst.length[0] + rng() * (burst.length[1] - burst.length[0]);
    pauses.push([t, t + length]);
    t += length;
  }
  let last = 0;
  return (sentAt) => {
    let at = sentAt + base[0] + rng() * (base[1] - base[0]) + rng() * jitter;
    for (const [start, end] of pauses) if (at >= start && at < end) at = end;
    return (last = Math.max(at, last));
  };
}

// Un onglet : les fonctions du client en ligne d'index.html dans un contexte isolé ; instantanés reçus et POST envoyés passent par le réseau simulé.
function onlineBrowser(base, player, network, rng) {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = (name) => new RegExp(`\\nfunction ${name}\\([^]*?\\n}\\n`).exec(html)[0];
  const clientCode = [/\nconst online = \{[^]*?\n\};\n/.exec(html)[0], ...html.split('\n').filter((line) => /^const (angleDelta|interpDelay) =/.test(line)),
    ...['receiveFrame', 'sampleCar', 'presentCars', 'advanceOwn', 'replayOwn', 'sendDrive', 'updateRocketPoses', 'updateOnline'].map(source)].join('\n');
  const up = simulatedLink(rng, network), down = simulatedLink(rng, network);
  const wait = (link) => { const now = Date.now(); return pause(link(now) - now); };
  const slowFetch = async (url, options) => { await wait(up); const response = await fetch(base + url, options); await wait(down); return response; };
  const context = vm.createContext({ arcade, performance, fetch: slowFetch, ownId: player.id, ownToken: player.token, driveKeys: new Set() });
  vm.runInContext(`var race, carViews = [];
    const clamp = (v, low, high) => Math.max(low, Math.min(high, v)), ownCar = () => race.cars.find((car) => car.id === ownId), carNamed = (id) => race.cars.find((car) => car.id === id);
    function removeCarView() {}
    ${clientCode}
    globalThis.api = { receiveFrame, updateOnline, online, start(make, raceId) { race = make(); Object.assign(online, { pred: make(), raceId }); }, cars: () => race.cars };`, context);
  const tab = { ...context.api, player, keys: context.driveKeys, arrivals: [] };
  // Instantanés arrivés au navigateur (heure d'arrivée simulée atteinte), dans l'ordre ; rend le nombre traité.
  tab.deliver = (raceId, onFrame = (data) => tab.receiveFrame(data)) => {
    const { frames } = player;
    while (tab.arrivals.length < frames.length) tab.arrivals.push(down(frames[tab.arrivals.length].receivedAt + performance.timeOrigin));
    let count = 0;
    for (tab.delivered ??= 0; tab.delivered < frames.length && tab.arrivals[tab.delivered] <= Date.now(); count++) {
      const data = frames[tab.delivered++];
      if (data.raceId === raceId) onFrame(data);
    }
    return count;
  };
  return tab;
}

// Salon course de deux humains (Ana, Bao), sans adversaire, lancé ; chaque joueur a son onglet simulé.
async function onlineDuel(network, seed = 1, laps = 1) {
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const ana = await openCourse(base, 'room=new&mode=course&name=Ana&model=rallye&map=desert');
  const bao = await openCourse(base, `room=${ana.roomId}&name=Bao&model=coupe`);
  await post('/settings', { token: ana.token, opponents: 'aucun', laps });
  await post('/start', { token: ana.token });
  const info = (await (await fetch(`${base}/state?room=${ana.roomId}`)).json()).race;
  const { track, trackWidth } = await getTrack(undefined);
  const make = () => arcade.createArcadeRace({ track, drivers: info.drivers, laps: info.laps, trackWidth: info.trackWidth || trackWidth, seed: info.seed, difficulty: info.difficulty });
  let state = seed >>> 0;
  const rng = () => { state = (state + 0x6D2B79F5) >>> 0; let t = Math.imul(state ^ (state >>> 15), state | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const tabs = [onlineBrowser(base, ana, network, rng), onlineBrowser(base, bao, network, rng)];
  for (const tab of tabs) tab.start(make, info.raceId);
  const duel = { ana, bao, tabs, raceId: info.raceId, race: () => rooms.get(ana.roomId).course.race, leave: async () => { ana.leave(); bao.leave(); await pause(200); } };
  for (let waited = 0; !ana.frames.at(-1)?.snap.started && waited < 6000; waited += 16) {
    for (const tab of tabs) { tab.deliver(info.raceId); tab.updateOnline(0.016); }
    await pause(16);
  }
  return duel;
}

// Le même contact vu par le code client d'index.html, avec 50 ms de latence dans chaque sens : chez chacun des deux joueurs,
// les voitures affichées se touchent sans se traverser.
async function checkOnlineClientContact() {
  const scenario = async (label, place, keys) => {
    const duel = await onlineDuel({ base: [50, 50] });
    const clients = duel.tabs;
    clients.forEach((client, i) => [keys.ana, keys.bao][i].forEach((key) => client.keys.add(key)));
    const frame = (dt) => {
      for (const client of clients) {
        client.deliver(duel.raceId);
        client.updateOnline(dt);
      }
    };
    const race = duel.race();
    place(race.cars[0], race.cars[1]);
    const closest = [Infinity, Infinity];
    let last = performance.now();
    for (const end = last + 1300; performance.now() < end;) {
      await pause(16);
      const now = performance.now();
      frame(Math.min(0.05, (now - last) / 1000));
      last = now;
      clients.forEach((client, i) => {
        const cars = client.cars(), own = cars.find((car) => car.id === client.player.id), other = cars.find((car) => car.id !== client.player.id);
        closest[i] = Math.min(closest[i], capsuleGap(own, other));
      });
    }
    await duel.leave();
    console.log(`contact en ligne vu par les clients, ${label} : écart minimal affiché ${closest.map((gap) => gap.toFixed(2)).join(' / ')} m`);
    clients.forEach((client, i) => {
      assert(closest[i] > -0.3, `${label}, écran ${['d’Ana', 'de Bao'][i]} : les voitures ne se traversent pas (${closest[i].toFixed(2)} m)`);
      assert(closest[i] < 0.3, `${label}, écran ${['d’Ana', 'de Bao'][i]} : le contact se voit (${closest[i].toFixed(2)} m)`);
    });
  };
  await scenario('par l’arrière', (a, b) => {
    b.x = a.x + Math.sin(a.heading) * 10; b.z = a.z + Math.cos(a.heading) * 10; b.heading = a.heading;
  }, { ana: ['ArrowUp'], bao: [] });
  await scenario('de côté', (a, b) => {
    b.x = a.x - Math.cos(a.heading) * 3; b.z = a.z + Math.sin(a.heading) * 3; b.heading = a.heading;
  }, { ana: ['ArrowUp', 'ArrowRight'], bao: ['ArrowUp'] });
}

// Réseau local en Wi-Fi (5-20 ms, gigue 0-80 ms, pauses d'économie d'énergie de 100-300 ms toutes les 0,5-1,5 s, dans les deux sens) :
// deux joueurs roulent de concert au clavier ; chez chacun, l'autre voiture avance sans à-coups et la mienne n'est pas rappelée en arrière.
async function checkOnlineWifi() {
  const wifi = { base: [5, 20], jitter: 80, burst: { every: [500, 1500], length: [100, 300] } };
  const duel = await onlineDuel(wifi, 7, 3);
  const { tabs } = duel;
  // pilote au clavier : braque à fond vers un point 25 m devant sur la piste, d'après ce qu'il voit (sa voiture prédite)
  const steerKeys = (tab) => {
    const pred = tab.online.pred, car = pred.cars.find((c) => c.id === tab.player.id), points = pred.track.points;
    let best = 0;
    for (let i = 0, nearest = Infinity; i < points.length; i += 2) {
      const d = (points[i].x - car.x) ** 2 + (points[i].z - car.z) ** 2;
      if (d < nearest) { nearest = d; best = i; }
    }
    const aim = points[(best + Math.round(25 / pred.spacing)) % points.length];
    const want = Math.atan2(aim.x - car.x, aim.z - car.z), turn = Math.atan2(Math.sin(want - car.heading), Math.cos(want - car.heading));
    tab.keys.clear();
    tab.keys.add('ArrowUp');
    if (Math.abs(turn) > 0.06) tab.keys.add(turn > 0 ? 'ArrowLeft' : 'ArrowRight');
  };
  const stats = tabs.map(() => ({ other: { frames: 0, jumps: 0, back: 0 }, own: { frames: 0, jumps: 0, back: 0 }, errors: [] }));
  const previous = tabs.map(() => ({}));
  const start = performance.now();
  let last = start;
  while (performance.now() - start < 7000) {
    await pause(16);
    const now = performance.now(), dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    tabs.forEach((tab, i) => {
      // écart de prédiction à chaque instantané : où je montrais ma voiture, contre où l'état serveur rejoué la met
      tab.deliver(duel.raceId, (data) => {
        const { online } = tab, mine = online.pred.cars.find((car) => car.id === tab.player.id);
        const shown = online.predActive ? { x: mine.x + online.corr.x, z: mine.z + online.corr.z } : null;
        tab.receiveFrame(data);
        if (shown && online.predActive) stats[i].errors.push(Math.hypot(shown.x - mine.x, shown.z - mine.z));
      });
      steerKeys(tab);
      tab.updateOnline(dt);
      if (now - start < 1500) return; // départ arrêté : on mesure en roulant
      const cars = tab.cars();
      for (const [kind, car] of [['own', cars.find((c) => c.id === tab.player.id)], ['other', cars.find((c) => c.id !== tab.player.id)]]) {
        const before = previous[i][kind], step = stats[i][kind];
        previous[i][kind] = { x: car.x, z: car.z };
        if (!before || car.speed < 5) continue;
        const dx = car.x - before.x, dz = car.z - before.z;
        step.frames++;
        if (Math.abs(Math.hypot(dx, dz) - car.speed * dt) > 1) step.jumps++; // saut de plus d'un mètre par rapport à sa vitesse
        if (dx * Math.sin(car.heading) + dz * Math.cos(car.heading) < -0.05) step.back++;
      }
    });
  }
  const progress = duel.race().cars.map((car) => car.progress);
  await duel.leave();
  stats.forEach(({ other, own, errors }, i) => {
    const sorted = [...errors].sort((a, b) => a - b), p95 = sorted[Math.floor(0.95 * sorted.length)];
    const name = ['Ana', 'Bao'][i];
    console.log(`Wi-Fi local, écran de ${name} : autre voiture ${other.jumps} sauts > 1 m et ${other.back} reculs sur ${other.frames} images ; ma voiture ${own.jumps} sauts, ${own.back} reculs, écart de prédiction p95 ${p95.toFixed(2)} m, max ${sorted.at(-1).toFixed(2)} m`);
    assert(other.frames > 200 && own.frames > 200 && progress.every((p) => p > 50), `les deux voitures roulent (${other.frames} images, progression ${progress.map(Math.round)})`);
    assert(other.jumps <= 3 && other.back <= 3, `${name} : l'autre voiture ne saute pas (${other.jumps} sauts, ${other.back} reculs)`);
    assert(own.jumps <= 1 && own.back <= 1, `${name} : ma voiture ne saute ni ne recule (${own.jumps} sauts, ${own.back} reculs)`);
    assert(p95 < 2 && sorted.at(-1) < 6, `${name} : ma voiture prédite reste près de l'état serveur (p95 ${p95.toFixed(2)} m, max ${sorted.at(-1).toFixed(2)} m)`);
  });
}

// ---- Sprints (pistes ouvertes) ----
const baseMaps = ['foret', 'ville', 'desert'], realMaps = ['turini', 'monaco', 'tichka', 'mulholland'];
const sprintMaps = [...baseMaps, ...realMaps];
const lengthRange = (map) => (baseMaps.includes(map) ? [2000, 2500] : [2000, 2800]);
const timeRange = (map) => (baseMaps.includes(map) ? [45, 90] : [40, 100]);
const sixDrivers = () => Object.keys(arcade.STYLES).slice(0, 6).map((style, i) => ({ id: `b${i}`, style }));

async function checkSprintTracks() {
  const { buildSprint, buildTrack } = await loadSimulation();
  assert.equal(buildTrack().closed, true, 'le circuit reste fermé');
  assert.throws(() => buildSprint('lune'), /inconnu/);
  for (const map of sprintMaps) {
    const { track, trackWidth } = await getTrack(map);
    const { points, tangents, length } = track;
    assert.equal(trackWidth, 16);
    assert.deepEqual([track.closed, track.map], [false, map]);
    assert(length >= lengthRange(map)[0] && length <= lengthRange(map)[1], `${map} : longueur ${length.toFixed(0)} m`);
    assert(Math.abs(length / (points.length - 1) - 3) < 0.1, `${map} : échantillonnage ~3 m`);
    const cum = [0];
    for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z));
    // pas d'auto-croisement ni de passage à moins de 40 m de soi-même
    let minGap = Infinity, minRadius = Infinity;
    for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) {
      if (cum[j] - cum[i] > 60) minGap = Math.min(minGap, Math.hypot(points[i].x - points[j].x, points[i].z - points[j].z));
    }
    assert(minGap >= 40, `${map} : le tracé reste à ${minGap.toFixed(1)} m de lui-même`);
    // rayon mini : cercle par trois échantillons à ±4 pas (~12 m)
    for (let i = 4; i < points.length - 4; i++) {
      const a = points[i - 4], b = points[i], c = points[i + 4];
      const area2 = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x));
      if (area2 > 1e-9) minRadius = Math.min(minRadius, Math.hypot(b.x - a.x, b.z - a.z) * Math.hypot(c.x - b.x, c.z - b.z) * Math.hypot(a.x - c.x, a.z - c.z) / (2 * area2));
    }
    assert(minRadius >= 25, `${map} : rayon mini ${minRadius.toFixed(1)} m`);
    assert(points.every(({ x, z }) => Math.abs(x) <= 850 && Math.abs(z) <= 850), `${map} : dans l'emprise ±850 m`);
    assert(Math.hypot(points[0].x - points.at(-1).x, points[0].z - points.at(-1).z) >= 300, `${map} : départ et arrivée éloignés`);
    const last = points.length - 1, unit = (a, b) => { const d = Math.hypot(b.x - a.x, b.z - a.z); return [(b.x - a.x) / d, (b.z - a.z) / d].map((v) => Math.round(v * 1e6)); };
    assert.deepEqual([tangents[0].x, tangents[0].z].map((v) => Math.round(v * 1e6)), unit(points[0], points[1]), 'tangente de départ : différence avant');
    assert.deepEqual([tangents[last].x, tangents[last].z].map((v) => Math.round(v * 1e6)), unit(points[last - 1], points[last]), 'tangente d’arrivée : différence arrière');
    // déterministe, et identique entre navigateur (three r128) et serveur
    const first = buildSprint(map), second = buildSprint(map);
    assert.equal(first.points.length, points.length);
    let worst = 0;
    first.points.forEach((point, i) => { worst = Math.max(worst, Math.hypot(point.x - second.points[i].x, point.z - second.points[i].z), Math.hypot(point.x - points[i].x, point.z - points[i].z)); });
    assert(worst < 1e-3 && !first.closed && first.map === map, `${map} : même tracé à chaque construction et côté serveur (écart ${worst})`);
  }
}

async function checkSprintRace() {
  for (const map of sprintMaps) {
    const { track, trackWidth } = await getTrack(map);
    const go = () => arcade.createArcadeRace({ track, trackWidth, drivers: sixDrivers(), laps: 3, seed: 7 });
    const race = go();
    assert.deepEqual([race.closed, race.laps, race.startIndex < race.finishIndex], [false, 1, true], 'sprint : un seul passage');
    assert(race.cars.every((car) => car.trackIndex < race.startIndex && car.progress < 0 && Math.abs(car.lateral) <= trackWidth / 2), 'grille derrière la ligne, sur la piste');
    const pads = race.boostPads.length / (track.length / 2474), crates = race.pickups.length / 3 / (track.length / 2474);
    assert(Math.abs(pads - arcade.BOOST_PADS_PER_LAP) <= 1.2 && Math.abs(crates - 4) <= 1.2, `${map} : densité de plaques (${pads.toFixed(1)}) et de caisses (${crates.toFixed(1)}) par tour équivalent`);
    const types = {};
    let wrongWay = 0, worstLateral = 0;
    for (let t = 0; t < 200 * 60 && !race.over; t++) {
      arcade.stepArcade(race, {}, 1 / 60);
      for (const event of race.events) { types[event.type] = (types[event.type] || 0) + 1; if (event.type === 'wrongWay' && event.on) wrongWay++; }
      for (const car of race.cars) {
        assert([car.x, car.z, car.speed, car.progress].every(Number.isFinite), `${map} : pas de NaN`);
        worstLateral = Math.max(worstLateral, Math.abs(car.lateral));
      }
    }
    const times = race.cars.map((car) => car.finishTime);
    assert(race.over && race.cars.every((car) => car.finished), `${map} : tous arrivent`);
    assert(times.every((time) => time >= timeRange(map)[0] && time <= timeRange(map)[1]), `${map} : temps d'arrivée ${times.map((time) => time.toFixed(1))}`);
    assert.equal(types.lap, undefined, 'aucun événement lap en sprint');
    assert.equal(types.finish, 6, 'un événement finish par voiture');
    assert.equal(wrongWay, 0, `${map} : aucun contresens`);
    assert(worstLateral <= trackWidth / 2, `${map} : reste dans la piste`);
    const ranking = arcade.arcadeRanking(race);
    assert(ranking.every((car, i) => i === 0 || ranking[i - 1].finishTime <= car.finishTime), 'classement par temps d’arrivée');
    assert(race.cars.every((car) => car.lapsDone === 1 && car.lapTimes.length === 1 && car.progress >= race.finishIndex - race.startIndex));
    const again = go();
    for (let t = 0; t < 200 * 60 && !again.over; t++) arcade.stepArcade(again, {}, 1 / 60);
    assert.deepEqual(again.cars.map((car) => car.finishTime), times, `${map} : déterministe`);
    console.log(`sprint ${map} : ${track.length.toFixed(0)} m, arrivées ${Math.min(...times).toFixed(1)}-${Math.max(...times).toFixed(1)} s`);
  }
}

async function checkSprintEnds() {
  for (const map of sprintMaps) {
    const { track, trackWidth } = await getTrack(map);
    const last = track.points.length - 1, limit = trackWidth / 2 - arcade.STYLES.rallye.half;
    const alongEnd = (car, i) => (car.x - track.points[i].x) * track.tangents[i].x + (car.z - track.points[i].z) * track.tangents[i].z;
    const drive = (race, input, seconds, each) => { for (let t = 0; t < seconds * 60; t++) { arcade.stepArcade(race, { me: input }, 1 / 60); each(race.cars[0]); } };
    const solo = () => arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'me', human: true, style: 'rallye' }] });
    // vers le début : marche arrière à fond depuis la grille
    let race = solo();
    let worst = -Infinity;
    drive(race, { throttle: 0, brake: 1, steer: 0, handbrake: false }, 12, (car) => { worst = Math.max(worst, -alongEnd(car, 0)); assert(Math.abs(car.lateral) <= limit + 1e-6 && Number.isFinite(car.x)); });
    assert(worst <= 0.01 && !race.cars[0].finished, `${map} : le début est fermé (${worst})`);
    // vers la fin : un bot lancé juste avant l'arrivée la franchit, freine automatiquement et ne dépasse jamais le dernier point
    race = arcade.createArcadeRace({ track, trackWidth, drivers: [{ id: 'me', style: 'rallye' }, { id: 'retard', style: 'rallye' }] }); // des bots : ils suivent la piste, qui n'est pas droite ; le second garde la course ouverte
    drive(race, {}, arcade.COUNTDOWN + 0.2, () => {}); // la course doit être partie
    const from = race.finishIndex - 8, car = race.cars[0];
    car.x = track.points[from].x; car.z = track.points[from].z; car.heading = Math.atan2(track.tangents[from].x, track.tangents[from].z);
    car.speed = 40; car.trackIndex = from; car.cum = car.progress = from - race.startIndex - 1; car.prevIndex = car.ww.last = from;
    worst = -Infinity;
    drive(race, { throttle: 1, brake: 0, steer: 0, handbrake: false }, 12, (c) => { worst = Math.max(worst, alongEnd(c, last)); assert(Math.abs(c.lateral) <= limit + 1e-6 && Number.isFinite(c.x)); });
    assert(race.cars[0].finished && worst <= 0.01 && race.cars[0].speed < 1, `${map} : arrivée franchie puis arrêt sur la fin du tracé (${worst}, ${race.cars[0].speed})`);
    // poussée au-delà de la fin avec de la vitesse : ramenée sur la piste
    race = solo();
    drive(race, {}, arcade.COUNTDOWN + 0.2, () => {});
    const pushed = race.cars[0];
    pushed.x = track.points[last].x + track.tangents[last].x * 30; pushed.z = track.points[last].z + track.tangents[last].z * 30;
    pushed.heading = Math.atan2(track.tangents[last].x, track.tangents[last].z); pushed.speed = 30; pushed.trackIndex = last;
    drive(race, { throttle: 1, brake: 0, steer: 0, handbrake: false }, 4, () => {});
    assert(alongEnd(pushed, last) <= 0.01 && Math.abs(pushed.lateral) <= limit + 1e-6, `${map} : poussée au-delà de la fin`);
  }
}

// Les trois sprints de base sont strictement ceux d'avant les cartes réelles (empreinte des points, prise avant la modification), et trackMaps est le contrat de l'écran.
async function checkSprintMapsContract() {
  const { buildSprint, trackMaps } = await loadSimulation();
  const digest = (map) => { const { points, length } = buildSprint(map); return [points.length, length.toFixed(3), crypto.createHash('sha1').update(points.map((p) => `${p.x.toFixed(3)},${p.z.toFixed(3)}`).join(';')).digest('hex').slice(0, 16)]; };
  assert.deepEqual(digest('foret'), [755, '2261.673', '5b0d9841e5c1f72a']);
  assert.deepEqual(digest('ville'), [779, '2335.343', 'b898c0831b5b93b6']);
  assert.deepEqual(digest('desert'), [819, '2453.927', '191676c0177c2280']);
  assert.deepEqual(trackMaps.map(({ id }) => id), sprintMaps);
  for (const map of trackMaps) {
    assert.deepEqual(Object.keys(map), ['id', 'label', 'style', 'kind', 'place', 'source']);
    assert(['foret', 'ville', 'desert'].includes(map.style) && map.label);
    assert.equal(map.kind, baseMaps.includes(map.id) ? 'base' : 'reel');
    assert.equal(map.source !== null, map.kind === 'reel', 'attribution ODbL sur les seules cartes réelles');
    if (map.kind === 'reel') assert(map.source.includes('OpenStreetMap') && map.source.includes('ODbL') && map.place);
  }
  assert.deepEqual(trackMaps.filter(({ kind }) => kind === 'reel').map(({ id, label, style }) => [id, label, style]), [['turini', 'Col de Turini', 'foret'], ['monaco', 'Monaco', 'ville'], ['tichka', "Tizi n'Tichka", 'desert'], ['mulholland', 'Mulholland Drive', 'ville']]);
}

// Le circuit se comporte exactement comme avant l'ajout des sprints : x, z, vitesse, progression, santé de 6 bots après 33 s, graine 7 (instantané pris avant la modification).
async function checkCircuitUnchanged() {
  const { track, trackWidth } = await getTrack();
  assert.equal(track.closed, true);
  const race = arcade.createArcadeRace({ track, trackWidth, drivers: sixDrivers(), seed: 7 });
  assert.deepEqual([race.closed, race.laps, race.startIndex, race.finishIndex], [true, 3, 0, 0]);
  for (let t = 0; t < 33 * 60; t++) arcade.stepArcade(race, {}, 1 / 60);
  const now = race.cars.map((c) => [c.x, c.z, c.speed, c.progress, c.health].map((v) => Math.round(v * 100) / 100));
  assert.deepEqual(now, [[92.6,250.34,36.52,363,64.62],[22.33,339.22,39.73,400,100],[28.03,339.21,39.46,399,89.94],[29.2,336.62,40.27,398,99.16],[20.68,341.63,41.62,401,91.33],[36.04,334.6,40.13,396,100]], 'circuit : mêmes positions qu’avant les sprints');
}

// Instantanés et prédiction sur un sprint.
async function checkSprintSnapshot() {
  const { track, trackWidth } = await getTrack('ville');
  const make = () => arcade.createArcadeRace({ track, trackWidth, drivers: sixDrivers(), seed: 3 });
  const server = make(), mirror = make(), predicted = make();
  for (let t = 0; t < 25 * 60; t++) arcade.stepArcade(server, {}, 1 / 60);
  const snap = JSON.parse(JSON.stringify(arcade.snapshotArcade(server)));
  arcade.applyArcadeSnapshot(mirror, snap);
  arcade.applyArcadeSnapshot(predicted, snap);
  mirror.cars.forEach((car, i) => assert(Math.abs(car.x - server.cars[i].x) < 0.01 && car.trackIndex === server.cars[i].trackIndex && Math.abs(car.progress - server.cars[i].progress) < 0.01));
  for (let t = 0; t < 60; t++) arcade.predictArcadeCar(predicted, 'b0', { throttle: 1, brake: 0, steer: 0, handbrake: false }, 1 / 60);
  assert(predicted.cars.every((car) => Number.isFinite(car.x) && Number.isFinite(car.rx)) && predicted.cars[0].trackIndex >= mirror.cars[0].trackIndex, 'prédiction sur un sprint');
}

// Salon course en ligne : format sprint réglé par l'hôte, exposé par le salon, /rooms et la course ; piste reconstruisible côté client.
async function checkCourseSprintOnline() {
  const { buildSprint, trackWidth } = await loadSimulation();
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const get = async (route) => (await fetch(base + route)).json();
  const ana = await openCourse(base, 'room=new&mode=course&name=Ana&model=buggy&map=desert');
  assert.equal((await get(`/state?room=${ana.roomId}`)).format, 'circuit', 'circuit par défaut');
  assert.equal((await get('/rooms'))[0].format, 'circuit');
  assert.equal((await post('/settings', { token: ana.token, format: 'zigzag' })).status, 204);
  assert.equal((await get(`/state?room=${ana.roomId}`)).format, 'circuit', 'format hors liste refusé');
  assert.equal((await post('/settings', { token: ana.token, format: 'sprint', map: 'ville', opponents: 'normal', laps: 5 })).status, 204);
  await pause(100);
  const lobby = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([lobby.format, lobby.map, lobby.laps], ['sprint', 'ville', 5]);
  assert.equal(ana.lobby.format, 'sprint', 'le message lobby du flux porte le format');
  assert.equal((await get('/rooms'))[0].format, 'sprint');
  assert.equal((await post('/start', { token: ana.token })).status, 204);
  await pause(1200);
  const after = await get(`/state?room=${ana.roomId}`);
  assert.deepEqual([after.race.format, after.race.map, after.race.laps], ['sprint', 'ville', 1], 'race porte format, map et laps forcé à 1');
  assert.equal(ana.lobby.race.format, 'sprint');
  assert(ana.frames.length > 5, 'instantanés reçus');
  // le client reconstruit la même piste et applique l'instantané
  const local = arcade.createArcadeRace({ track: buildSprint(after.race.map), drivers: after.race.drivers, laps: after.race.laps, trackWidth: after.race.trackWidth, seed: after.race.seed, difficulty: after.race.difficulty });
  arcade.applyArcadeSnapshot(local, ana.frames.at(-1).snap);
  assert(!local.closed && local.cars.length === after.race.drivers.length && local.cars.every((car) => car.progress < 0 && Number.isFinite(car.x)));
  const serverRace = rooms.get(ana.roomId).course.race;
  assert.deepEqual([serverRace.closed, serverRace.startIndex, serverRace.finishIndex, serverRace.count], [false, local.startIndex, local.finishIndex, local.count], 'même piste côté serveur et côté client');
  ana.leave();
  await pause(300);
  assert(!rooms.has(ana.roomId));
}

// Cartes réelles : sprint seul. Hors sprint, le serveur ramène la carte sur son style de base ; en sprint, la course tourne sur la vraie piste.
async function checkRealMapsOnline() {
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const get = async (route) => (await fetch(base + route)).json();
  const ana = await openCourse(base, 'room=new&mode=course&name=Ana&model=buggy&map=monaco');
  const state = async () => get(`/state?room=${ana.roomId}`);
  assert.deepEqual([(await state()).map, (await state()).format], ['ville', 'circuit'], 'création en circuit : carte réelle ramenée sur son style');
  assert.equal((await post('/settings', { token: ana.token, map: 'tichka' })).status, 204);
  assert.equal((await state()).map, 'desert', 'circuit : carte réelle refusée, style de base');
  assert.equal((await post('/settings', { token: ana.token, map: 'inconnue' })).status, 204);
  assert.equal((await state()).map, 'desert', 'carte inconnue ignorée');
  assert.equal((await post('/settings', { token: ana.token, format: 'sprint', map: 'monaco', opponents: 'normal' })).status, 204);
  assert.deepEqual([(await state()).map, (await state()).format], ['monaco', 'sprint']);
  assert.equal((await post('/start', { token: ana.token })).status, 204);
  await pause(1200);
  const after = await state();
  assert.deepEqual([after.race.format, after.race.map, after.race.laps], ['sprint', 'monaco', 1]);
  assert(ana.frames.length > 5 && ana.frames.every(({ snap }) => snap.cars.every((car) => Number.isFinite(car.x) && Number.isFinite(car.z))), 'instantanés sains');
  const { buildSprint } = await loadSimulation();
  const local = arcade.createArcadeRace({ track: buildSprint('monaco'), drivers: after.race.drivers, laps: 1, trackWidth: after.race.trackWidth, seed: after.race.seed, difficulty: after.race.difficulty });
  const serverRace = rooms.get(ana.roomId).course.race;
  assert.deepEqual([serverRace.closed, serverRace.startIndex, serverRace.finishIndex, serverRace.count], [false, local.startIndex, local.finishIndex, local.count], 'même piste réelle côté serveur et côté client');
  rooms.get(ana.roomId).course.phase = 'over';
  assert.equal((await post('/settings', { token: ana.token, format: 'circuit' })).status, 204);
  assert.equal((await state()).map, 'ville', 'retour au circuit : style de base');
  ana.leave();
  await pause(300);
  assert(!rooms.has(ana.roomId));
}

// Décor réel des 4 cartes de sprint (assets/maps/<id>.json, produit par tools/extraire_decor.js) : lu sur disque, sans réseau ; three vient de vendor/.
async function checkRealMapDecor() {
  const THREE = await import(require('node:url').pathToFileURL(path.join(__dirname, 'vendor/three/build/three.module.js')));
  const { buildSprint } = new Function('THREE', `${fs.readFileSync(path.join(__dirname, 'track.js'), 'utf8')}; return { buildSprint };`)(THREE);
  const { repere, CREDITS } = require('./tools/extraire_decor');
  const segDist = (px, pz, a, b) => { const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz, t = l2 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2)) : 0; return Math.hypot(px - a[0] - t * dx, pz - a[1] - t * dz); };
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const croise = (a, b, c, d) => cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;
  const pairs = (flat) => { const r = []; for (let i = 0; i < flat.length; i += 2) r.push([flat[i], flat[i + 1]]); return r; };
  const stats = {};
  for (const id of ['turini', 'monaco', 'tichka', 'mulholland']) {
    const file = path.join(__dirname, 'assets/maps', `${id}.json`), raw = fs.readFileSync(file, 'utf8'), m = JSON.parse(raw);
    assert(raw.length <= 600 * 1024, `${id} : ${Math.round(raw.length / 1024)} Ko > 600 Ko`);
    assert.deepEqual([m.format, m.id], [1, id]);
    for (const key of ['transform', 'calage', 'facades', 'buildings', 'water', 'landcover', 'trees', 'roadside', 'tunnels', 'otherRoads', 'terrain', 'credits']) assert(key in m, `${id} : champ ${key}`);
    assert.deepEqual(m.credits, CREDITS);
    assert(m.credits[0].includes('OpenStreetMap') && m.credits[0].includes('ODbL') && m.credits[1].includes('Terrain Tiles'));
    const pts = buildSprint(id).points.map((v) => [v.x, v.z]), n = pts.length, L = m.emprise;
    assert.equal(m.calage.points, n);

    // transformation : le tracé du jeu retombe sur les routes OSM projetées avec la transformation enregistrée, à l'écart de calage près (adoucissement du tracé compris)
    const { vers } = repere(m.transform), osm = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools/osm', `${id}.json`), 'utf8'));
    const ways = osm.elements.filter((e) => e.type === 'way' && e.geometry).map((e) => e.geometry.map((q) => vers(q.lat, q.lon)));
    let pire = 0;
    for (let i = 0; i < n; i += 3) pire = Math.max(pire, Math.min(...ways.flatMap((w) => w.slice(1).map((q, k) => segDist(pts[i][0], pts[i][1], w[k], q)))));
    assert(pire <= m.calage.ecartMaxTraceReel + 0.5, `${id} : tracé à ${pire.toFixed(1)} m des routes OSM transformées (calage annoncé ${m.calage.ecartMaxTraceReel})`);
    assert(m.calage.ecartMaxTraceReel <= 16 && m.calage.ecartMaxTraceLisse <= 6, `${id} : calage ${JSON.stringify(m.calage)}`);

    // terrain : dimensions, entiers finis, 0 sur l'axe (y compris derrière les murs d'extrémité)
    const t = m.terrain;
    assert.equal(t.nx, 2 * L / t.step + 1);
    assert.equal(t.h.length, t.nx * t.nz);
    assert(t.h.every(Number.isInteger), `${id} : hauteurs entières (dm)`);
    const hAt = (x, z) => { const fx = (x - t.origin[0]) / t.step, fz = (z - t.origin[1]) / t.step, i = Math.min(t.nx - 2, Math.floor(fx)), j = Math.min(t.nz - 2, Math.floor(fz)), a = fx - i, b = fz - j, v = (k, l) => t.h[l * t.nx + k]; return ((v(i, j) * (1 - a) + v(i + 1, j) * a) * (1 - b) + (v(i, j + 1) * (1 - a) + v(i + 1, j + 1) * a) * b) / 10; };
    for (const [x, z] of pts) assert(Math.abs(hAt(x, z)) <= 0.1, `${id} : terrain ${hAt(x, z)} m sur l'axe`);
    const relief = Math.max(...t.h) / 10 - Math.min(...t.h) / 10;
    assert(Math.abs(t.max - Math.max(...t.h) / 10) < 0.1 && Math.abs(t.min - Math.min(...t.h) / 10) < 0.1);

    // couloir libre : bâtiments, arbres, murets, glissières, lampadaires à >= 8 + 3 m de l'axe, prolongé de 60 m derrière chaque extrémité
    const ext = (a, b) => [b[0] + (b[0] - a[0]) / Math.hypot(b[0] - a[0], b[1] - a[1]) * 60, b[1] + (b[1] - a[1]) / Math.hypot(b[0] - a[0], b[1] - a[1]) * 60];
    const axe = [ext(pts[2], pts[0]), ...pts, ext(pts[n - 3], pts[n - 1])], lim = m.couloirLibre;
    const segsAxe = axe.slice(1).map((q, k) => [axe[k], q]);
    const loin = (ligne, ferme) => { // distance minimale d'une polyligne (flat) à l'axe >= lim ; 0 si croisement
      const p = pairs(ligne), arretes = p.slice(1).map((q, k) => [p[k], q]); if (ferme) arretes.push([p.at(-1), p[0]]);
      const x0 = Math.min(...p.map((q) => q[0])) - lim, x1 = Math.max(...p.map((q) => q[0])) + lim, z0 = Math.min(...p.map((q) => q[1])) - lim, z1 = Math.max(...p.map((q) => q[1])) + lim;
      for (const [a, b] of segsAxe) {
        if (Math.max(a[0], b[0]) < x0 || Math.min(a[0], b[0]) > x1 || Math.max(a[1], b[1]) < z0 || Math.min(a[1], b[1]) > z1) continue;
        for (const [c, d] of arretes) if (croise(a, b, c, d) || segDist(c[0], c[1], a, b) < lim - 1e-6 || segDist(d[0], d[1], a, b) < lim - 1e-6 || segDist(a[0], a[1], c, d) < lim - 1e-6 || segDist(b[0], b[1], c, d) < lim - 1e-6) return false;
      }
      return true;
    };
    m.buildings.forEach((b) => assert(loin(b.p, true), `${id} : bâtiment dans le couloir ${b.p.slice(0, 2)}`));
    const points = [m.trees.isolated, ...m.trees.rows, m.roadside.lamps];
    for (const flat of points) for (const q of pairs(flat)) assert(loin([...q, ...q], false), `${id} : arbre ou lampadaire dans le couloir ${q}`);
    for (const k of ['guardrail', 'wall', 'retaining']) m.roadside[k].forEach((l) => assert(loin(l, false), `${id} : ${k} dans le couloir`));
    // tout reste dans l'emprise
    for (const flat of [...m.buildings.map((b) => b.p), ...m.water.map((e) => e.p), ...m.landcover.map((e) => e.p), ...m.otherRoads.flatMap((r) => r.lines)]) assert(flat.every((v) => Number.isFinite(v) && Math.abs(v) <= L + 1e-6), `${id} : coordonnée hors emprise`);
    m.tunnels.forEach(([a, b]) => assert(Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a < b && b < n));
    m.buildings.forEach((b) => assert(b.p.length >= 6 && b.h > 0 && b.c >= 0 && b.c < m.facades.length && typeof b.t === 'string'));
    stats[id] = { m, relief };
  }
  assert(stats.monaco.m.water.some((e) => e.k === 'sea') && stats.monaco.m.buildings.length >= 300 && stats.monaco.m.tunnels.length >= 1 && Number.isFinite(stats.monaco.m.terrain.seaLevel));
  assert(stats.turini.relief >= 100, `turini : relief ${stats.turini.relief}`);
  assert(stats.tichka.relief >= 100 && stats.tichka.m.buildings.length < 100 && stats.tichka.m.buildings.length < stats.monaco.m.buildings.length / 10);
  assert(stats.mulholland.m.buildings.filter((b) => b.t === 'house').length >= 10 && stats.mulholland.m.landcover.some((e) => e.k === 'scrub'));
}

// ---------- Barrières latérales, accotement et hors piste ----------

// Piste droite synthétique (sprint le long de +z, un point tous les 3 m) : lateral = -x. Sert aux scénarios d'accotement, sans courbe pour fausser les mesures.
const straightTrack = () => {
  const n = 501, points = Array.from({ length: n }, (_, i) => ({ x: 0, z: i * 3 })), tangents = points.map(() => ({ x: 0, z: 1 }));
  return { points, tangents, length: (n - 1) * 3, closed: false };
};
// Voiture humaine seule sur la piste droite, course partie ; `place` la met à l'indice `index`, décalée de `lateral` (+ = côté -x), cap décalé de `angle` (+ = vers -lateral).
function soloOnStraight(barriers, style = 'rallye') {
  const race = arcade.createArcadeRace({ track: straightTrack(), barriers, trackWidth: 16, drivers: [{ id: 'me', human: true, style }] });
  for (let t = 0; t < (arcade.COUNTDOWN + 0.1) * 60; t++) arcade.stepArcade(race, {}, 1 / 60);
  const car = race.cars[0];
  const place = (index, lateral, angle, speed) => {
    car.x = -lateral; car.z = index * 3; car.heading = angle; car.speed = speed; car.lateralSpeed = 0; car.steer = 0;
    car.trackIndex = index; car.prevIndex = car.ww.last = index; car.cum = car.progress = index - race.startIndex;
  };
  const events = [];
  const run = (seconds, input = { throttle: 1, brake: 0, steer: 0, handbrake: false }) => {
    for (let t = 0; t < seconds * 60; t++) { arcade.stepArcade(race, { me: input }, 1 / 60); events.push(...race.events); }
  };
  return { race, car, place, run, events, of: (type) => events.filter((e) => e.type === type) };
}

async function checkBarriers() {
  const { buildSprint, buildTrack, trackBarriers } = await loadSimulation();
  const { calculerBarrieres } = require('./tools/extraire_decor');
  const base = `http://localhost:${server.address().port}`;
  const lateral = (list) => list.filter((b) => b.side !== 0);
  const share = (list, side, n) => lateral(list).filter((b) => b.side === side).reduce((t, b) => t + b.i1 - b.i0 + 1, 0) / n;
  const valid = (list, n, label) => list.forEach((b) => {
    assert.deepEqual(Object.keys(b), ['side', 'i0', 'i1', 'kind'], label);
    assert([-1, 0, 1].includes(b.side) && ['wall', 'guardrail', 'end'].includes(b.kind) && Number.isInteger(b.i0) && Number.isInteger(b.i1) && b.i0 >= 0 && b.i0 <= b.i1 && b.i1 < n, `${label} : intervalle ${JSON.stringify(b)}`);
    assert.equal(b.kind === 'end', b.side === 0, `${label} : end = side 0`);
  });
  // cartes de base : ville = murs des deux côtés partout, forêt et désert = aucune barrière latérale ; sprint = deux murs d'extrémité en plus
  for (const style of baseMaps) {
    const circuit = buildTrack(), n = circuit.points.length, list = trackBarriers(circuit, style);
    valid(list, n, `circuit ${style}`);
    assert.equal(list.filter((b) => b.kind === 'end').length, 0, 'un circuit n\'a pas de mur d\'extrémité');
    assert.deepEqual([share(list, -1, n), share(list, 1, n)], style === 'ville' ? [1, 1] : [0, 0], `circuit ${style}`);
    const { track } = await getTrack(style), sprint = trackBarriers(buildSprint(style), style), m = track.points.length;
    valid(sprint, m, `sprint ${style}`);
    assert.deepEqual(sprint.filter((b) => b.kind === 'end').map((b) => [b.i0, b.i1]), [[0, 0], [m - 1, m - 1]], 'murs d\'extrémité aux deux bouts');
    assert.deepEqual([share(sprint, -1, m), share(sprint, 1, m)], style === 'ville' ? [1, 1] : [0, 0], `sprint ${style}`);
    assert.deepEqual(courseBarriers(track, style), sprint, `${style} : serveur = client`);
  }
  assert.throws(() => trackBarriers(buildSprint('monaco'), 'monaco'), /barrières de monaco absentes/);
  assert.throws(() => trackBarriers(buildTrack(), 'lune'), /inconnue/);
  // cartes réelles : calculées par tools/extraire_decor.js, stockées dans le JSON, identiques côté serveur et côté client (fetch du décor), à jour avec le terrain
  const parts = {};
  for (const id of realMaps) {
    const json = await (await fetch(`${base}/assets/maps/${id}.json`)).json(), sprint = buildSprint(id), n = sprint.points.length;
    assert(Array.isArray(json.barriers) && json.barriers.length > 0, `${id} : champ barriers`);
    valid(json.barriers, n, id);
    assert(json.barriers.every((b) => b.side !== 0 && b.kind !== 'end'), `${id} : le JSON ne porte que les barrières latérales`);
    assert(json.barriers.every((b) => (b.i1 - b.i0 + 1) * sprint.length / (n - 1) >= 19), `${id} : pas de tronçon de moins de 20 m`);
    for (const side of [-1, 1]) json.barriers.filter((b) => b.side === side).forEach((b, k, all) => {
      if (k) assert(all[k - 1].i1 < b.i0 && (all[k - 1].kind !== b.kind || (b.i0 - all[k - 1].i1 - 1) * 3 >= 29), `${id} : intervalles triés, sans recouvrement ni fusion manquée`);
    });
    const client = trackBarriers(sprint, id, json.barriers), { track } = await getTrack(id);
    assert.deepEqual(JSON.parse(JSON.stringify(client)), courseBarriers(track, id), `${id} : barrières identiques côté serveur et côté client`);
    assert.deepEqual(JSON.parse(JSON.stringify(calculerBarrieres(sprint, json))), json.barriers, `${id} : barriers à jour (node tools/extraire_decor.js ${id} --barrieres)`);
    parts[id] = { json, n, left: share(json.barriers, -1, n), right: share(json.barriers, 1, n), guard: json.barriers.filter((b) => b.kind === 'guardrail').reduce((t, b) => t + b.i1 - b.i0 + 1, 0) / n / 2 };
  }
  // plausibilité : Monaco = tunnel muré des deux côtés + zones bâties ; Turini et Tichka = glissières côté vallée sur une part notable ; Mulholland = un mélange ; le reste est franchissable
  const { monaco, turini, tichka, mulholland } = parts;
  for (const [a, b] of monaco.json.tunnels) for (const side of [-1, 1]) for (let i = a; i <= b; i++) assert(monaco.json.barriers.some((w) => w.side === side && w.kind === 'wall' && w.i0 <= i && i <= w.i1), `monaco : mur dans le tunnel (${side}, ${i})`);
  assert(monaco.json.barriers.filter((b) => b.kind === 'wall').length >= 4 && monaco.json.barriers.filter((b) => b.kind === 'guardrail').length >= 1);
  assert(turini.guard >= 0.1 && tichka.guard >= 0.05, `glissières : turini ${turini.guard.toFixed(2)}, tichka ${tichka.guard.toFixed(2)}`);
  assert(mulholland.json.barriers.some((b) => b.kind === 'wall') && mulholland.json.barriers.some((b) => b.kind === 'guardrail'), 'mulholland : murs et glissières');
  for (const [id, p] of Object.entries(parts)) assert((p.left + p.right) / 2 > 0.1 && (p.left + p.right) / 2 < 0.8, `${id} : ${(100 * (p.left + p.right) / 2).toFixed(0)} % de bord avec barrière`);
  console.log(`barrières (part de bord, gauche/droite) : ${Object.entries(parts).map(([id, p]) => `${id} ${(100 * p.left).toFixed(0)}/${(100 * p.right).toFixed(0)} %`).join(', ')}`);
}

async function checkOffRoad() {
  const { OFFROAD_TOP, SHOULDER, OFFTRACK_TIME, WRECK_TIME, GHOST_TIME } = arcade, top = arcade.STYLES.rallye.top, count = (x) => x.length;
  assert.deepEqual([SHOULDER, OFFTRACK_TIME, WRECK_TIME, GHOST_TIME], [6, 2.5, 3, 2]);
  // 1. sortie lente sans barrière : accotement (ralentit), puis hors piste au bout de 2,5 s cumulées ; même traitement que l'épave, sans dégâts
  let s = soloOnStraight([]);
  s.place(100, 0, 0.05, 50);
  s.run(10);
  const on = s.of('offRoad').find((e) => e.on), offTrack = s.of('offTrack'), respawn = s.of('respawn');
  assert(on && count(offTrack) === 1 && count(respawn) === 1, `offRoad puis un seul offTrack puis respawn : ${JSON.stringify(s.events.map((e) => e.type))}`);
  assert(Math.abs(offTrack[0].time - on.time - OFFTRACK_TIME) < 0.05, `hors piste 2,5 s après la sortie (${(offTrack[0].time - on.time).toFixed(2)} s)`);
  assert.equal(count(s.of('wallHit')) + count(s.of('damage')) + count(s.of('wrecked')), 0, 'ni mur, ni dégâts, ni épave');
  assert(Math.abs(respawn[0].time - offTrack[0].time - WRECK_TIME) < 0.02, 'même pénalité que l\'épave');
  assert(s.car.offTracks === 1 && s.car.health === 100 && !s.car.wrecked && !s.car.offTrack && !s.car.offRoad && Math.abs(s.car.lateral) < 1 && s.car.ghostUntil > s.race.time - 0.1, 'réapparue sur la piste, fantôme, santé intacte');
  assert(Math.abs(s.car.ghostUntil - respawn[0].time - GHOST_TIME) < 0.02);
  // ralentissement : à vitesse de pointe réduite pendant l'accotement
  s = soloOnStraight([]);
  s.place(100, -6.5, 0.04, 52);
  let lowest = Infinity, onShoulder = 0, maxLateral = 0;
  for (let t = 0; t < 4 * 60 && !s.car.wrecked; t++) { s.run(1 / 60); if (s.car.offRoad) { onShoulder += 1 / 60; if (onShoulder > 2) lowest = Math.min(lowest, s.car.speed); } maxLateral = Math.max(maxLateral, Math.abs(s.car.lateral)); }
  assert(lowest <= top * OFFROAD_TOP * 1.15 && maxLateral < 8 + SHOULDER, `vitesse sur l'accotement ${lowest.toFixed(1)} m/s (pointe réduite ${(top * OFFROAD_TOP).toFixed(1)})`);
  // 2. sortie franche : hors piste dès que le centre dépasse le bord + 6 m
  s = soloOnStraight([]);
  s.place(100, 0, 0.3, 40);
  s.run(2);
  assert(count(s.of('offTrack')) === 1 && s.car.wrecked && s.car.offTrack && s.car.offTracks === 1, 'hors piste au-delà de l\'accotement');
  assert(s.of('offTrack')[0].time - s.of('offRoad').find((e) => e.on).time < 2, 'avant les 2,5 s');
  assert(Math.abs(s.car.lateral) > 8 + SHOULDER - 0.5, 'arrêtée après le bord + 6 m');
  // 3. retour sur la route depuis l'accotement : pas de hors piste, le compteur repart de zéro
  s = soloOnStraight([]);
  s.place(100, 8, 0.15, 30);
  s.run(1.5, { throttle: 0, brake: 0, steer: 0, handbrake: false });
  assert(s.of('offRoad').some((e) => e.on) && s.of('offRoad').some((e) => !e.on) && !s.car.offRoad && s.car.offTime === 0 && count(s.of('offTrack')) === 0, 'sortie puis retour sans pénalité');
  // 4. barrière partielle : mur seulement là où elle couvre le côté (side -1 = lateral < 0 = x > 0), accotement ailleurs
  const walls = [{ side: -1, i0: 150, i1: 300, kind: 'wall' }, { side: 0, i0: 0, i1: 0, kind: 'end' }];
  s = soloOnStraight(walls);
  s.place(200, 0, 0.2, 40); // vers +x : lateral négatif, mur
  s.run(1.5);
  assert(count(s.of('wallHit')) >= 1 && count(s.of('offRoad')) === 0 && Math.abs(s.car.lateral) <= 7.0001, 'contre une barrière : mur comme avant');
  s = soloOnStraight(walls);
  s.place(200, 0, -0.2, 40); // vers -x : lateral positif, pas de barrière de ce côté
  s.run(1);
  assert(count(s.of('wallHit')) === 0 && s.of('offRoad').some((e) => e.on), 'côté sans barrière : on sort');
  s = soloOnStraight(walls);
  s.place(330, 0, 0.2, 40); // même côté, mais après la fin de la barrière
  s.run(1.5);
  assert(count(s.of('wallHit')) === 0 && s.of('offRoad').some((e) => e.on), 'au-delà de la fin de la barrière : on sort');
  // 5. murs partout (ville, ou aucune barrière transmise) : jamais hors route, comme avant
  for (const barriers of [undefined, [-1, 1].map((side) => ({ side, i0: 0, i1: 500, kind: 'wall' }))]) {
    s = soloOnStraight(barriers);
    s.place(100, 0, 0.3, 40);
    s.run(3);
    assert(count(s.of('wallHit')) >= 1 && count(s.of('offRoad')) === 0 && count(s.of('offTrack')) === 0 && Math.abs(s.car.lateral) <= 7.0001);
  }
  // 6. bots : 6 voitures sur chaque carte (circuit en base, sprints en base et réels) restent sur la route (jamais hors piste) et arrivent tous
  const jobs = [...baseMaps.map((style) => [undefined, style]), ...sprintMaps.map((map) => [map, map])];
  let slower = 0;
  for (const [map, style] of jobs) for (const seed of [3, 7]) {
    const { track, trackWidth } = await getTrack(map);
    const race = arcade.createArcadeRace({ track, barriers: courseBarriers(track, style), trackWidth, drivers: sixDrivers(), laps: 3, seed });
    const same = arcade.createArcadeRace({ track, trackWidth, drivers: sixDrivers(), laps: 3, seed }); // murs partout (avant)
    const finish = (r) => { for (let t = 0; t < 400 * 60 && !r.over; t++) arcade.stepArcade(r, {}, 1 / 60); return r.cars.map((c) => c.finishTime); };
    const times = finish(race), before = finish(same);
    assert(race.cars.every((c) => c.finished && c.offTracks === 0), `${map || 'circuit'} ${style} graine ${seed} : tous arrivent, aucun hors piste de bot`);
    if (style === 'ville') assert.deepEqual(race.cars.map((c) => [c.x, c.z, c.speed, c.progress, c.health]), same.cars.map((c) => [c.x, c.z, c.speed, c.progress, c.health]), 'ville : murs partout = résultat d\'avant');
    slower = Math.max(slower, Math.max(...times) - Math.max(...before));
  }
  // 5 s : un seul tir de fusée touché d'un côté et pas de l'autre décale la dernière arrivée de ~4 s (le combat n'est pas neutralisé ici)
  assert(slower < 5, `les bots ne sont pas devenus moins bons (pire retard de la dernière arrivée : ${slower.toFixed(1)} s)`);
}

// Prédiction = course pour une voiture seule hors route ; instantané et miroir portent offRoad / offTrack.
async function checkOffRoadPrediction() {
  const make = () => arcade.createArcadeRace({ track: straightTrack(), barriers: [], trackWidth: 16, drivers: [{ id: 'me', human: true, style: 'coupe' }], seed: 5 });
  const real = make(), predicted = make(), mirror = make();
  let offRoad = 0, offTrack = 0, snap = null;
  for (let frame = 0; frame < 60 * 40; frame++) {
    const t = frame / 60, input = { throttle: t % 11 < 8 ? 1 : 0, brake: t % 11 >= 8 ? 1 : 0, steer: Math.sin(t * 0.35) * 0.5, handbrake: false };
    arcade.stepArcade(real, { me: input }, 1 / 60);
    arcade.predictArcadeCar(predicted, 'me', input, 1 / 60);
    offRoad += real.events.filter((e) => e.type === 'offRoad' && e.id === 'me').length; offTrack += real.events.filter((e) => e.type === 'offTrack' && e.id === 'me').length;
    const [a, b] = [real.cars[0], predicted.cars[0]];
    for (const key of ['x', 'z', 'heading', 'speed', 'lateralSpeed', 'steer', 'health', 'trackIndex', 'offTime', 'offTracks']) assert(Math.abs(a[key] - b[key]) < 1e-9, `image ${frame} : ${key} ${a[key]} / ${b[key]}`);
    for (const key of ['offRoad', 'offTrack', 'wrecked']) assert.equal(a[key], b[key], `image ${frame} : ${key}`);
    if (offTrack === 1 && !snap && a.offTrack) snap = JSON.parse(JSON.stringify(arcade.snapshotArcade(real)));
  }
  assert(offRoad >= 2 && offTrack >= 1, `le scénario sort de la route (${offRoad} sorties, ${offTrack} hors piste)`);
  const wire = snap.cars.find((c) => c.id === 'me');
  assert(wire.offTrack === true && wire.wrecked === true && wire.offTracks >= 1 && typeof wire.offRoad === 'boolean' && Number.isFinite(wire.offTime), 'instantané : offRoad, offTrack, offTime, offTracks');
  arcade.applyArcadeSnapshot(mirror, snap);
  const m = mirror.cars.find((c) => c.id === 'me');
  assert.deepEqual([m.offRoad, m.offTrack, m.wrecked, m.offTracks], [wire.offRoad, true, true, wire.offTracks]);
}

// En ligne : le serveur décide du hors piste, l'instantané le porte, la voiture réapparaît ; les barrières sont dans le message `race` du lobby.
async function checkOffRoadOnline() {
  const base = `http://localhost:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const get = async (route) => (await fetch(base + route)).json();
  const ana = await openCourse(base, 'room=new&mode=course&name=Ana&model=rallye&map=foret');
  assert.equal((await post('/settings', { token: ana.token, format: 'sprint', map: 'foret', opponents: 'aucun' })).status, 204);
  assert.equal((await post('/start', { token: ana.token })).status, 204);
  for (let waited = 0; !ana.frames.at(-1)?.snap.started && waited < 6000; waited += 50) await pause(50);
  const room = rooms.get(ana.roomId), { track } = await getTrack('foret'), car = room.course.race.cars[0];
  assert.deepEqual((await get(`/state?room=${ana.roomId}`)).race.barriers, courseBarriers(track, 'foret'), 'le message race porte les barrières');
  assert.deepEqual(room.course.race.barriers, courseBarriers(track, 'foret'));
  const i = 300, p = track.points[i], t = track.tangents[i];
  car.x = p.x; car.z = p.z; car.heading = Math.atan2(t.x, t.z) + 0.3; car.speed = 35; car.trackIndex = i; car.prevIndex = car.ww.last = i; car.cum = car.progress = i - room.course.race.startIndex;
  let seq = 1;
  const beat = setInterval(() => { post('/drive', { token: ana.token, seq: seq++, input: { throttle: 1, steer: 0 } }).catch(() => {}); }, 50);
  for (let waited = 0; ana.events('respawn').length === 0 && waited < 9000; waited += 50) await pause(50);
  clearInterval(beat);
  assert.equal(ana.events('offTrack').filter((e) => e.id === ana.id).length >= 1, true, 'offTrack dans les instantanés');
  assert(ana.events('offRoad').some((e) => e.on) && ana.frames.some((f) => f.snap.cars.find((c) => c.id === ana.id)?.offTrack === true), 'offRoad puis état hors piste dans l\'instantané');
  assert.equal(ana.events('respawn').length >= 1 && ana.events('damage').length === 0 && ana.events('wallHit').length === 0, true, 'réapparition sans dégâts ni mur');
  assert(car.offTracks >= 1 && car.health === 100, 'compteur offTracks du serveur');
  ana.leave();
  await pause(300);
  const real = await openCourse(base, 'room=new&mode=course&name=Bao&model=rallye&map=monaco');
  assert.equal((await post('/settings', { token: real.token, format: 'sprint', map: 'monaco', opponents: 'aucun' })).status, 204);
  assert.equal((await post('/start', { token: real.token })).status, 204);
  await pause(300);
  const live = (await get(`/state?room=${real.roomId}`)).race;
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, 'assets/maps/monaco.json'), 'utf8')).barriers;
  assert.deepEqual(live.barriers.filter((b) => b.side !== 0), file, 'carte réelle : barrières du JSON dans le message race');
  real.leave();
  await pause(300);
}

checkPunctureRule()
  .then(checkArcade)
  .then(checkArcadeCombat)
  .then(checkRocketSeeking)
  .then(checkBoostPads)
  .then(checkArcadeVehicles)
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
  .then(checkCourseTrack)
  .then(checkArcadeSnapshot)
  .then(checkPredictArcadeCar)
  .then(checkPredictCarContact)
  .then(checkArcadeRenderPose)
  .then(checkWrongWay)
  .then(checkCourseOnline)
  .then(checkCourseOnlineCarContact)
  .then(checkOnlineClientContact)
  .then(checkOnlineWifi)
  .then(checkSprintTracks)
  .then(checkSprintRace)
  .then(checkSprintEnds)
  .then(checkSprintMapsContract)
  .then(checkCircuitUnchanged)
  .then(checkSprintSnapshot)
  .then(checkCourseSprintOnline)
  .then(checkRealMapsOnline)
  .then(checkRealMapDecor)
  .then(checkBarriers)
  .then(checkOffRoad)
  .then(checkOffRoadPrediction)
  .then(checkOffRoadOnline)
  .then(() => {
    console.log('OK');
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
