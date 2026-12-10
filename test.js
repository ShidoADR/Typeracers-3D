const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { server, corpus: liveCorpus, drawRaceText, looksInhuman, replayKey } = require('./server');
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
  vm.runInContext(`${scripts[0]}; track = buildTrack(); globalThis.api = { buildTrack, trackWidth, createCar, stepRace, typeCharacter, pressKey, adoptRemoteCar };`, context);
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
  // Tir arrière : droit vers l'arrière, sans cible
  place(race, a, straight + 40, 0, 0); a.bonuses = ['fusee']; race.projectiles.length = 0;
  step(race, 0.1, { a: idle }); step(race, 0.1, { a: { ...idle, fire: true, fireBack: true } });
  const back = race.projectiles[0];
  assert.ok(back && back.target === null && Math.abs(Math.cos(back.heading - a.heading) + 1) < 1e-6);
  step(race, 3.2, { a: idle });
  assert.equal(race.projectiles.length, 0, 'durée de vie 3 s');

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

checkPunctureRule()
  .then(checkArcade)
  .then(checkArcadeCombat)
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
  .then(() => {
    console.log('OK');
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
