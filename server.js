const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { typeCharacter, punctureDuration, normalizeCustomText, customTextMin, customTextMax } = require('./typing');
const arcade = require('./arcade');

const port = Number(process.env.PORT) || 7824;
const maxPlayers = 12;
const minimumCars = 5;
const countdownMs = 5000;
const tickMs = 100;
const punctureChoices = [1, 2, 3, 5];
const punctureModes = ['fixe', 'rattrapage'];
const abandonedRaceMs = 5 * 60 * 1000;
const latencyGraceMs = 300;
const rateWindowMs = 2000;
const maxKeysPerWindow = 40;
const regularityWindow = 30;
const regularityRatio = 0.05;
const keyBackdateMs = 1000;
const palette = [0xff3b1f, 0x2f7bff, 0x2fd67b, 0xffd21a, 0xb04dff, 0x19d3da, 0xff5fa2, 0xf2f2f2, 0xff8c1a, 0x8cff1a, 0x1a3cff, 0x8b5a2b];
const carModels = ['rallye', 'coupe', 'pickup', 'buggy', 'f1', 'moto', 'trottinette', 'trex'];
// BOT_MODELS=trex,moto : modèles des bots, dans l'ordre (essais de performance) ; sinon tirés au hasard
const botModels = (process.env.BOT_MODELS || '').split(',').filter((model) => carModels.includes(model));
// Cartes : la liste vient de track.js (trackMaps). Une carte réelle (kind 'reel') n'existe qu'en sprint de course : partout ailleurs elle retombe sur son style de base.
const trackContext = vm.createContext({});
const trackMaps = vm.runInContext(`${fs.readFileSync(path.join(__dirname, 'track.js'), 'utf8')}\n;trackMaps`, trackContext);
const mapNames = trackMaps.map(({ id }) => id);
const realMapStyle = new Map(trackMaps.filter(({ kind }) => kind === 'reel').map(({ id, style }) => [id, style]));
const fitMap = (room) => { if (realMapStyle.has(room.map) && !(room.mode === 'course' && room.format === 'sprint')) room.map = realMapStyle.get(room.map); };
const textThemes = ['tous', 'poles', 'perso'];

// Mode course : le serveur exécute arcade.js (course arcade) et diffuse des instantanés ; pas de frappe.
const maxCoursePlayers = 8;
const courseCars = 6;                              // voitures au départ, bots compris
const courseOpponents = ['aucun', 'facile', 'normal', 'difficile'];
const courseLapChoices = [1, 2, 3, 5];
const courseFormats = ['circuit', 'sprint'];
const courseBotNames = ['Vega', 'Orion', 'Lynx', 'Atlas', 'Nova'];
const courseStepMs = 1000 / 60;                    // cadence de la boucle de simulation
const courseCatchUpMs = 250;                       // rattrapage borné : un blocage plus long ralentit la course au lieu de la téléporter
const courseFrameMs = 50;                          // 20 instantanés par seconde
const staleInputMs = 1000;                         // sans message plus longtemps : point mort
const courseAbandonedMs = 15 * 60 * 1000;          // une course plus vieille se relance même si elle n'est pas finie
const maxEdgeBurst = 4, maxEdgeQueue = 8;          // appuis (bonus) acceptés par message / en attente

const botProfiles = [
  { name: 'Vega', wordsPerMinute: 55, errorRate: 0.008 },
  { name: 'Orion', wordsPerMinute: 46, errorRate: 0.011 },
  { name: 'Lynx', wordsPerMinute: 38, errorRate: 0.014 },
  { name: 'Atlas', wordsPerMinute: 30, errorRate: 0.018 },
];

const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'texts.json'), 'utf8'));
const textLengths = [
  { name: 'court', max: 130 },
  { name: 'moyen', max: 200 },
  { name: 'long', max: 320 },
];
const languageShares = { fr: 0.7, mg: 0.15, en: 0.15 };
const minimumTextsPerLength = 5;
const decks = new Map();

const pickRandom = (list) => list[Math.floor(Math.random() * list.length)];
const shuffled = (list) => list.map((item) => [Math.random(), item]).sort(([a], [b]) => a - b).map(([, item]) => item);

function textsOfLength(language, tierIndex) {
  const min = tierIndex === 0 ? 0 : textLengths[tierIndex - 1].max + 1;
  return corpus[language].filter((text) => text.length >= min && text.length <= textLengths[tierIndex].max);
}

function pickLanguage() {
  let roll = Math.random();
  return Object.keys(languageShares).find((language) => (roll -= languageShares[language]) < 0) ?? 'fr';
}

// Le thème « poles » est une pseudo-langue : paquet dédié, pas de tirage de langue.
// Sans palier assez fourni, on pioche dans tout le thème (palier -1).
function drawRaceText(theme = 'tous') {
  const language = theme === 'poles' && corpus.poles.length ? 'poles' : pickLanguage();
  const tiers = textLengths.map((_, i) => i).filter((i) => textsOfLength(language, i).length >= minimumTextsPerLength);
  const tier = tiers.length || language !== 'poles' ? pickRandom(tiers) : -1;
  const key = `${language}-${tier}`;
  if (!decks.get(key)?.length) decks.set(key, shuffled(tier < 0 ? corpus[language] : textsOfLength(language, tier)));
  return decks.get(key).pop();
}

const rooms = new Map();
const players = new Map();

const hostId = (room) => room.members.keys().next().value;

const capacityOf = (room) => (room.mode === 'course' ? maxCoursePlayers : maxPlayers);

function snapshot(room) {
  if (room.mode === 'course') return courseLobby(room);
  const { race } = room;
  return {
    now: Date.now(),
    roomId: room.id,
    solo: room.solo,
    hostId: hostId(room),
    botsEnabled: room.botsEnabled,
    map: room.map,
    punctureSeconds: room.punctureSeconds,
    punctureMode: room.punctureMode,
    textTheme: room.textTheme,
    customLength: room.customText.length,
    polesCount: corpus.poles.length,
    racePunctureSeconds: race ? race.punctureSeconds : 0,
    racePunctureMode: race ? race.punctureMode : 'fixe',
    players: [...room.members.values()].map(({ id, name, color, model }) => ({ id, name, color, model })),
    text: race ? race.text : '',
    startAt: race ? race.startAt : 0,
    cars: race ? race.cars.map(({ watch, ...car }) => car) : [],
  };
}

function openRooms() {
  return [...rooms.values()].filter((room) => !room.solo && room.members.size > 0).map((room) => ({
    id: room.id,
    host: room.members.get(hostId(room)).name,
    players: room.members.size,
    mode: room.mode,
    format: room.format,
    map: room.map,
    maxPlayers: capacityOf(room),
    full: room.members.size >= capacityOf(room),
    racing: room.mode === 'course' ? !canStartCourse(room) : Boolean(room.race) && !canStartRace(room),
  }));
}

function broadcast(room) {
  const message = `data: ${JSON.stringify(snapshot(room))}\n\n`;
  for (const player of room.members.values()) player.stream.write(message);
}

function createRace(room) {
  const humans = [...room.members.values()].map(({ id, name, color, model }) => ({ id, name, color, model, isBot: false }));
  const freeColors = palette.filter((color) => !humans.some((human) => human.color === color));
  const bots = botProfiles.slice(0, room.botsEnabled ? Math.max(0, minimumCars - humans.length) : 0).map((profile, i) => ({
    ...profile, id: `bot-${profile.name}`, color: freeColors[i], model: botModels.length ? botModels[i % botModels.length] : pickRandom(carModels), isBot: true, keystrokeBudget: 0,
  }));
  const drivers = [...humans, ...bots];
  const laneSpacing = drivers.length > 1 ? Math.min(3, 14 / (drivers.length - 1)) : 0;
  return {
    text: room.textTheme === 'perso' ? room.customText : drawRaceText(room.textTheme),
    startAt: Date.now() + countdownMs,
    punctureSeconds: room.punctureSeconds,
    punctureMode: room.punctureMode,
    cars: drivers.map((driver, i) => ({
      ...driver, lane: (i - (drivers.length - 1) / 2) * laneSpacing,
      typed: 0, punctures: 0, streak: 0, penaltyUntil: 0, penaltySpan: 0, finished: false, finishTime: 0, unranked: false,
      watch: { received: 0, times: [] },
    })),
  };
}

function canStartRace(room) {
  const { race } = room;
  if (!race || Date.now() - race.startAt > abandonedRaceMs) return true;
  return race.cars.filter((car) => !car.isBot && room.members.has(car.id)).every((car) => car.finished);
}

// Un thème est acceptable si son contenu existe ; « perso » attend son texte, vérifié au départ.
const themeAvailable = (theme) => textThemes.includes(theme) && (theme !== 'poles' || corpus.poles.length > 0);
const canStartText = (room) => room.textTheme !== 'perso' || room.customText.length >= customTextMin;

function startRace(room) {
  room.race = createRace(room);
  broadcast(room);
}

function finish(race, car, now) {
  car.finished = true;
  car.finishTime = (now - race.startAt) / 1000;
}

function botTypes(race, bot, now) {
  if (bot.finished || now < bot.penaltyUntil) return;
  bot.keystrokeBudget += ((bot.wordsPerMinute * 5) / 60) * (tickMs / 1000);
  while (bot.keystrokeBudget >= 1 && !bot.finished) {
    bot.keystrokeBudget--;
    if (Math.random() < bot.errorRate) {
      bot.penaltySpan = punctureDuration(race, bot);
      bot.penaltyUntil = now + bot.penaltySpan * 1000;
      bot.punctures++;
      bot.streak = 0;
      bot.keystrokeBudget = 0;
    } else {
      bot.streak++;
      if (++bot.typed === race.text.length) finish(race, bot, now);
    }
  }
}

function tick() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.race) continue;
    if (now >= room.race.startAt) for (const car of room.race.cars) if (car.isBot) botTypes(room.race, car, now);
    broadcast(room);
  }
}

function looksInhuman(times) {
  if (times.length > maxKeysPerWindow && times.at(-1) - times.at(-1 - maxKeysPerWindow) < rateWindowMs) return true;
  if (times.length <= regularityWindow) return false;
  const recent = times.slice(-regularityWindow - 1);
  const intervals = recent.slice(1).map((time, i) => time - recent[i]);
  const mean = intervals.reduce((sum, interval) => sum + interval, 0) / regularityWindow;
  const deviation = Math.sqrt(intervals.reduce((sum, interval) => sum + (interval - mean) ** 2, 0) / regularityWindow);
  return deviation <= mean * regularityRatio;
}

function replayKey(race, car, character, now) {
  race.countdown = (race.startAt - now) / 1000;
  race.time = Math.max(0, -race.countdown);
  car.penalty = Math.max(0, (car.penaltyUntil - latencyGraceMs - now) / 1000);
  if (typeCharacter(race, car, character) === 'puncture') car.penaltyUntil = now + car.penalty * 1000;
}

function recordKeys(player, report) {
  const race = player.room.race;
  const car = race && report.startAt === race.startAt && race.cars.find((candidate) => candidate.id === player.id);
  if (!car || !(report.from >= 0 && report.from <= car.watch.received) || !Array.isArray(report.keys)) return false;
  const { watch } = car;
  const now = Date.now();
  for (const key of report.keys.slice(watch.received - report.from)) {
    const [character, clientTime] = Array.isArray(key) ? key : [];
    watch.received++;
    if (car.finished || typeof character !== 'string' || character.length !== 1) continue;
    watch.times.push(Math.min(now, Math.max(now - keyBackdateMs, watch.times.at(-1) ?? 0, Number(clientTime) || 0)));
    if (looksInhuman(watch.times)) car.unranked = true;
    replayKey(race, car, character, now);
  }
  broadcast(player.room);
  return true;
}

// ---- Mode course ----

// La piste est celle du jeu : track.js (partagé avec index.html) exécuté avec le three local, sans réseau.
// Sans argument : le circuit ; avec une carte : le sprint de cette carte. Une promesse par piste, gardée en cache.
const trackPromises = new Map();
async function loadTrack(map) {
  const THREE = await import(pathToFileURL(path.join(__dirname, 'vendor/three/build/three.module.js')));
  const script = fs.readFileSync(path.join(__dirname, 'track.js'), 'utf8');
  const context = vm.createContext({ THREE });
  context.mapName = map;
  const { points, tangents, length, closed, trackWidth } = vm.runInContext(`${script}\n;({ ...(mapName ? buildSprint(mapName) : buildTrack()), trackWidth })`, context);
  const plain = ({ x, z }) => ({ x, z });
  return { track: { points: points.map(plain), tangents: tangents.map(plain), length, closed, ...(map ? { map } : {}) }, trackWidth };
}
function getTrack(map) {
  if (!trackPromises.has(map)) trackPromises.set(map, loadTrack(map).catch((error) => { trackPromises.delete(map); throw error; }));
  return trackPromises.get(map);
}

const membersOf = (room) => [...room.members.values()];

// Une course est relançable quand elle est finie, abandonnée, ou n'a pas encore eu lieu.
function canStartCourse(room, now = Date.now()) {
  const { course } = room;
  return !course || course.phase === 'over' || now - course.startedAt > courseAbandonedMs;
}

function courseLobby(room) {
  const { course } = room;
  return {
    mode: 'course', kind: 'lobby', serverTime: Date.now(), roomId: room.id, solo: room.solo, hostId: hostId(room),
    map: room.map, format: room.format, opponents: room.opponents, laps: room.laps, maxPlayers: maxCoursePlayers,
    players: membersOf(room).map(({ id, name, color, model }) => ({ id, name, color, model })),
    phase: course ? course.phase : 'lobby',   // 'lobby' | 'racing' | 'over'
    raceId: course ? course.raceId : 0,
    // De quoi recréer la course à l'identique côté client : createArcadeRace({ track, barriers, drivers, laps, trackWidth, seed, difficulty }) (barriers : déjà calculées ici,
    // à passer telles quelles ; le client peut aussi les refaire par trackBarriers(track, map, decor.barriers)),
    // avec buildTrack() si format = 'circuit', buildSprint(map) si format = 'sprint' (laps vaut alors 1).
    race: course ? { raceId: course.raceId, format: course.format, map: course.map, seed: course.seed, laps: course.race.laps, trackWidth: course.race.trackWidth, difficulty: course.difficulty, drivers: course.drivers, barriers: course.race.barriers } : null,
  };
}

// Barrières latérales de la piste d'une course (track.js, trackBarriers) : base par règle, ou lues dans assets/maps/<id>.json pour une carte réelle de sprint.
// `map` = room.map (l'id de la carte en sprint, son style pour un circuit : voir fitMap).
const realBarriersCache = new Map();
function courseBarriers(track, map) {
  let real;
  if (realMapStyle.has(map)) {
    if (!realBarriersCache.has(map)) realBarriersCache.set(map, JSON.parse(fs.readFileSync(path.join(__dirname, 'assets/maps', `${map}.json`), 'utf8')).barriers);
    real = realBarriersCache.get(map);
  }
  return JSON.parse(JSON.stringify(vm.runInContext('trackBarriers', trackContext)(track, map, real))); // JSON : objets de ce contexte, pas du contexte vm
}

let courseCounter = 0;
function startCourse(room, track, trackWidth, now = Date.now()) {
  const humans = membersOf(room).map(({ id, name, color, model }) => ({ id, name, color, style: model, human: true }));
  const freeColors = palette.filter((color) => !humans.some((human) => human.color === color));
  const botCount = room.opponents === 'aucun' ? 0 : Math.max(0, courseCars - humans.length);
  const bots = courseBotNames.slice(0, botCount).map((name, i) => ({ id: `bot-${name}`, name, color: freeColors[i], style: pickRandom(carModels) }));
  const drivers = [...humans, ...bots];
  const difficulty = room.opponents === 'aucun' ? 'normal' : room.opponents;
  const seed = crypto.randomInt(1, 0xffffffff);
  const race = arcade.createArcadeRace({ track, barriers: courseBarriers(track, room.map), drivers, laps: room.laps, trackWidth, seed, difficulty });
  room.course = { raceId: ++courseCounter, race, drivers, seed, difficulty, format: track.closed ? 'circuit' : 'sprint', map: track.map ?? room.map, phase: 'racing', startedAt: now, lastAt: now, nextFrameAt: now, events: [] };
  for (const player of room.members.values()) player.drive = { seq: -1, input: {}, at: 0, fireCount: 0, swapCount: 0, fireQueue: [], swapQueue: 0, appliedSeq: -1, appliedAt: 0 };
  broadcast(room);
}

// Entrée de conduite : champs optionnels, mais chacun, s'il est présent, dans ses bornes et de son type ; sinon tout le message est refusé.
const driveFields = {
  throttle: (v) => typeof v === 'number' && v >= 0 && v <= 1,
  brake: (v) => typeof v === 'number' && v >= 0 && v <= 1,
  steer: (v) => typeof v === 'number' && v >= -1 && v <= 1,
  handbrake: (v) => typeof v === 'boolean',
  fire: (v) => typeof v === 'boolean',
  fireBack: (v) => typeof v === 'boolean',
  swap: (v) => typeof v === 'boolean',
  fireCount: (v) => Number.isSafeInteger(v) && v >= 0,
  swapCount: (v) => Number.isSafeInteger(v) && v >= 0,
};

function parseDriveInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const clean = {};
  for (const [field, valid] of Object.entries(driveFields)) {
    if (input[field] === undefined) continue;
    if (!valid(input[field])) return null; // NaN et Infinity échouent aussi : ils ne sont pas représentables en JSON
    clean[field] = input[field];
  }
  return clean;
}

function acceptDrive(player, { seq, input }) {
  const { course } = player.room;
  const drive = player.drive;
  if (!course || course.phase !== 'racing' || !drive || !course.race.cars.some((car) => car.id === player.id)) return false;
  if (!Number.isSafeInteger(seq) || seq <= drive.seq) return false;
  const clean = parseDriveInput(input);
  if (!clean) return false;
  drive.seq = seq;
  drive.at = Date.now();
  drive.input = clean;
  // Un front par appui compté, même si plusieurs appuis tiennent entre deux pas ; le sens de tir (fireBack) est celui du message qui porte l'appui.
  const presses = (count, last) => Math.min(maxEdgeBurst, Math.max(0, (count ?? last) - last));
  for (let i = presses(clean.fireCount, drive.fireCount); i > 0 && drive.fireQueue.length < maxEdgeQueue; i--) drive.fireQueue.push(Boolean(clean.fireBack));
  drive.swapQueue = Math.min(maxEdgeQueue, drive.swapQueue + presses(clean.swapCount, drive.swapCount));
  drive.fireCount = Math.max(drive.fireCount, clean.fireCount ?? 0);
  drive.swapCount = Math.max(drive.swapCount, clean.swapCount ?? 0);
  return true;
}

// Entrées d'un pas : niveau (point mort si périmé) + au plus un front de chaque sorte, pris dans la file des appuis.
function courseInputs(room, now) {
  const inputs = {};
  for (const player of room.members.values()) {
    const { drive } = player;
    if (!drive) continue;
    const live = now - drive.at <= staleInputMs ? drive.input : {};
    const input = { throttle: live.throttle ?? 0, brake: live.brake ?? 0, steer: live.steer ?? 0, handbrake: live.handbrake ?? false };
    if (drive.fireQueue.length) { input.fireEdge = true; input.fireBack = drive.fireQueue.shift(); }
    if (drive.swapQueue > 0) { input.swapEdge = true; drive.swapQueue--; }
    inputs[player.id] = input;
  }
  return inputs;
}

function sendCourseFrame(room, now) {
  const { course } = room;
  const acks = {}, ackAt = {};
  for (const player of room.members.values()) {
    if (!player.drive || player.drive.seq < 0) continue;
    acks[player.id] = player.drive.seq;
    ackAt[player.id] = Math.round(player.drive.appliedAt * 1000) / 1000; // temps de course (s) où l'entrée `acks` a commencé à s'appliquer : le client rejoue la suite
  }
  const message = `data: ${JSON.stringify({ mode: 'course', kind: 'frame', raceId: course.raceId, serverTime: now, acks, ackAt, snap: arcade.snapshotArcade(course.race, course.events) })}\n\n`;
  course.events = [];
  for (const player of room.members.values()) player.stream.write(message);
}

// Avance les courses en cours jusqu'à `now` (ms) ; appelée à 60 Hz avec l'horloge réelle, avec une horloge simulée dans les tests.
function courseTick(now = Date.now()) {
  for (const room of rooms.values()) {
    const { course } = room;
    if (!course || course.phase !== 'racing') continue;
    let remaining = Math.min(Math.max(0, now - course.lastAt), courseCatchUpMs) / 1000;
    course.lastAt = now;
    for (const { drive } of room.members.values()) {
      if (drive && drive.seq !== drive.appliedSeq) { drive.appliedSeq = drive.seq; drive.appliedAt = course.race.clock - arcade.COUNTDOWN; } // temps de course, négatif pendant le compte à rebours
    }
    while (remaining > 0 && !course.race.over) {
      const dt = Math.min(remaining, 1 / 60);
      remaining -= dt;
      arcade.stepArcade(course.race, courseInputs(room, now), dt);
      course.events.push(...course.race.events);
    }
    const over = course.race.over;
    if (over) course.phase = 'over';
    if (over || now >= course.nextFrameAt) {
      sendCourseFrame(room, now);
      course.nextFrameAt = Math.max(course.nextFrameAt + courseFrameMs, now - courseFrameMs);
    }
    if (over) broadcast(room); // la salle repasse en « over » : relance possible
  }
}

// Un joueur qui quitte en pleine course : sa voiture est retirée de la course (pas d'épave qui encombre la piste) ; un événement `left` le signale.
function removeCourseDriver(room, id) {
  const { course } = room;
  if (!course || course.phase !== 'racing') return;
  course.race.cars = course.race.cars.filter((car) => car.id !== id);
  course.events.push({ type: 'left', time: course.race.time, id });
}

function findOrCreateRoom(requested, map, theme, mode) {
  if (requested !== 'new' && requested !== 'solo') return rooms.get(requested);
  const room = { id: crypto.randomBytes(3).toString('hex'), mode: mode === 'course' ? 'course' : 'frappe', opponents: 'normal', format: 'circuit', laps: 3, course: null, solo: requested === 'solo', members: new Map(), race: null, botsEnabled: true, punctureSeconds: 2, punctureMode: 'fixe', textTheme: themeAvailable(theme) ? theme : 'tous', customText: '', map: mapNames.includes(map) ? map : 'foret' };
  fitMap(room); // format circuit à la création : une carte réelle demandée retombe sur son style de base
  rooms.set(room.id, room);
  if (room.mode === 'course') getTrack().catch(() => {}); // chauffe le chargement de la piste ; l'échec se dit au lancement
  return room;
}

function openEventStream(request, response, url) {
  const room = findOrCreateRoom(url.searchParams.get('room') || 'new', url.searchParams.get('map'), url.searchParams.get('theme'), url.searchParams.get('mode'));
  if (!room) {
    response.writeHead(404).end();
    return;
  }
  if (room.members.size >= capacityOf(room) || (room.solo && room.members.size > 0)) {
    response.writeHead(503).end();
    return;
  }
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(24).toString('hex');
  const name = (url.searchParams.get('name') || '').trim().slice(0, 16) || 'Pilote';
  const freeColors = palette.filter((candidate) => ![...room.members.values()].some((player) => player.color === candidate));
  const requestedColor = Number(url.searchParams.get('color'));
  const requestedModel = url.searchParams.get('model');
  const color = freeColors.includes(requestedColor) ? requestedColor : freeColors[0];
  const model = carModels.includes(requestedModel) ? requestedModel : carModels[0];
  const player = { id, token, name, color, model, stream: response, room };
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  response.write(`event: welcome\ndata: ${JSON.stringify({ id, token, roomId: room.id, mode: room.mode })}\n\n`);
  room.members.set(id, player);
  players.set(token, player);
  request.on('close', () => {
    room.members.delete(id);
    removeCourseDriver(room, id);
    players.delete(token);
    if (room.members.size === 0) rooms.delete(room.id);
    else broadcast(room);
  });
  if (room.mode === 'frappe' && room.solo && canStartText(room)) startRace(room); // en solo « perso », le texte arrive par POST /settings
  else broadcast(room);
}

function readJson(request) {
  return new Promise((resolve) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 20000) request.destroy();
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(body) ?? {});
      } catch {
        resolve({});
      }
    });
    request.on('error', () => resolve({}));
  });
}

const staticDirs = { '/assets/': path.join(__dirname, 'assets'), '/vendor/': path.join(__dirname, 'vendor') };
const assetTypes = { '.jpg': 'image/jpeg', '.png': 'image/png', '.hdr': 'application/octet-stream', '.glb': 'model/gltf-binary', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.webp': 'image/webp', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
// Formats déjà compressés (jpg, png, webp, woff2) absents de cette liste : on ne les recompresse pas.
const gzipTypes = new Set(['.js', '.json', '.glb', '.hdr']);
const staticCacheControl = 'no-cache'; // le navigateur garde le fichier mais revalide à chaque chargement (ETag, 304) : une mise à jour du jeu n'est jamais masquée par un cache périmé
const gzipCache = new Map(); // fichier -> { etag, promise } ; l'etag change quand le fichier change

function serveStatic(request, response, file, type) {
  const stat = fs.statSync(file);
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = { 'Content-Type': type, 'Cache-Control': staticCacheControl, ETag: etag, Vary: 'Accept-Encoding' };
  if (request.headers['if-none-match'] === etag) return response.writeHead(304, headers).end();
  if (!gzipTypes.has(path.extname(file)) || !/\bgzip\b/.test(request.headers['accept-encoding'] || '')) {
    response.writeHead(200, { ...headers, 'Content-Length': stat.size });
    return request.method === 'HEAD' ? response.end() : fs.createReadStream(file).pipe(response);
  }
  let entry = gzipCache.get(file);
  if (!entry || entry.etag !== etag) {
    // ponytail: résultat gardé en mémoire sans plafond (une quarantaine de fichiers) ; ajouter une borne si le dossier grossit.
    entry = { etag, promise: fs.promises.readFile(file).then((data) => promisify(zlib.gzip)(data, { level: 9 })) };
    gzipCache.set(file, entry);
  }
  entry.promise.then((body) => response.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': body.length }).end(body), () => response.writeHead(500).end());
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const staticPrefix = Object.keys(staticDirs).find((prefix) => url.pathname.startsWith(prefix));
  if (request.method === 'GET' && url.pathname === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(__dirname, 'index.html')).pipe(response);
  } else if (request.method === 'GET' && url.pathname === '/typing.js') {
    response.writeHead(200, { 'Content-Type': assetTypes['.js'] });
    fs.createReadStream(path.join(__dirname, 'typing.js')).pipe(response);
  } else if (request.method === 'GET' && url.pathname === '/arcade.js') {
    response.writeHead(200, { 'Content-Type': assetTypes['.js'] });
    fs.createReadStream(path.join(__dirname, 'arcade.js')).pipe(response);
  } else if (request.method === 'GET' && url.pathname === '/track.js') {
    response.writeHead(200, { 'Content-Type': assetTypes['.js'] });
    fs.createReadStream(path.join(__dirname, 'track.js')).pipe(response);
  } else if (request.method === 'GET' && url.pathname === '/stats.js') {
    response.writeHead(200, { 'Content-Type': assetTypes['.js'] });
    fs.createReadStream(path.join(__dirname, 'stats.js')).pipe(response);
  } else if ((request.method === 'GET' || request.method === 'HEAD') && staticPrefix) {
    const file = path.resolve(staticDirs[staticPrefix], url.pathname.slice(staticPrefix.length));
    const type = assetTypes[path.extname(file)];
    if (!file.startsWith(staticDirs[staticPrefix] + path.sep) || !type || !fs.existsSync(file)) return response.writeHead(404).end();
    serveStatic(request, response, file, type);
  } else if (request.method === 'GET' && url.pathname === '/events') {
    openEventStream(request, response, url);
  } else if (request.method === 'GET' && url.pathname === '/rooms') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(openRooms()));
  } else if (request.method === 'GET' && url.pathname === '/state' && rooms.has(url.searchParams.get('room'))) {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot(rooms.get(url.searchParams.get('room')))));
  } else if (request.method === 'POST' && url.pathname === '/start') {
    const player = players.get((await readJson(request)).token);
    const room = player?.room;
    const isCourse = room?.mode === 'course';
    const allowed = Boolean(player) && player.id === hostId(room) && (isCourse ? canStartCourse(room) : canStartRace(room) && canStartText(room));
    if (allowed && isCourse) {
      try {
        const { track, trackWidth } = await getTrack(room.format === 'sprint' ? room.map : undefined);
        if (!room.members.has(player.id) || !canStartCourse(room)) return response.writeHead(409).end();
        startCourse(room, track, trackWidth);
      } catch {
        return response.writeHead(500).end();
      }
    } else if (allowed) startRace(room);
    response.writeHead(allowed ? 204 : 409).end();
  } else if (request.method === 'POST' && url.pathname === '/lobby') {
    // Retour au salon : l'hôte, course finie, efface la course (phase 'lobby') pour changer les réglages avant de relancer.
    const player = players.get((await readJson(request)).token);
    const room = player?.room;
    const allowed = Boolean(player) && room.mode === 'course' && player.id === hostId(room) && room.course?.phase === 'over';
    if (allowed) { room.course = null; broadcast(room); }
    response.writeHead(allowed ? 204 : 409).end();
  } else if (request.method === 'POST' && url.pathname === '/settings') {
    const { token, botsEnabled, punctureSeconds, punctureMode, map, textTheme, customText, opponents, laps, format } = await readJson(request);
    const player = players.get(token);
    const allowed = Boolean(player) && player.id === hostId(player.room);
    const custom = customText === undefined ? undefined : normalizeCustomText(customText);
    if (allowed && custom !== undefined && (custom.length < customTextMin || custom.length > customTextMax)) {
      response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `Le texte doit faire entre ${customTextMin} et ${customTextMax} caractères (${custom.length} saisis).` }));
      return;
    }
    if (allowed) {
      if (custom !== undefined) player.room.customText = custom;
      if (typeof botsEnabled === 'boolean') player.room.botsEnabled = botsEnabled;
      if (punctureChoices.includes(punctureSeconds)) player.room.punctureSeconds = punctureSeconds;
      if (punctureModes.includes(punctureMode)) player.room.punctureMode = punctureMode;
      if (mapNames.includes(map)) player.room.map = map;
      if (themeAvailable(textTheme)) player.room.textTheme = textTheme;
      if (player.room.mode === 'course') {
        if (courseOpponents.includes(opponents)) player.room.opponents = opponents;
        if (courseLapChoices.includes(laps)) player.room.laps = laps;
        if (courseFormats.includes(format)) player.room.format = format;
      }
      const { room } = player;
      fitMap(room);
      if (room.mode === 'frappe' && room.solo && !room.race && canStartText(room)) startRace(room);
      else broadcast(room);
    }
    response.writeHead(allowed ? 204 : 409).end();
  } else if (request.method === 'POST' && url.pathname === '/drive') {
    const message = await readJson(request);
    const player = players.get(message.token);
    response.writeHead(player && acceptDrive(player, message) ? 204 : 409).end();
  } else if (request.method === 'POST' && url.pathname === '/progress') {
    const report = await readJson(request);
    const player = players.get(report.token);
    response.writeHead(player && recordKeys(player, report) ? 204 : 409).end();
  } else {
    response.writeHead(404).end();
  }
});

setInterval(tick, tickMs).unref();
setInterval(() => courseTick(), courseStepMs).unref();

if (require.main === module) {
  server.listen(port, '0.0.0.0', () => {
    const addresses = Object.values(os.networkInterfaces()).flat().filter((address) => address.family === 'IPv4' && !address.internal);
    for (const { address } of addresses) console.log(`Rallye Nova : http://${address}:${port}`);
  });
}

module.exports = { server, corpus, drawRaceText, looksInhuman, replayKey, rooms, courseTick, getTrack, courseBarriers };
