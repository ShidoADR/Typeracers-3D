// Course arcade : logique pure et déterministe (ni THREE ni DOM), partagée client / tests.
// Global unique `arcade` dans le navigateur, module.exports sous Node.
//
// Repère : cap h, avant f = (sin h, cos h), droite r = (-cos h, sin h) (= tangent × haut, comme la caméra).
// Braquer à droite (steer > 0) fait DIMINUER le cap. Les voitures portent x, z, heading, speed (signée,
// le long du cap), lateralSpeed (selon r), steer (braquage lissé, -1..1, pour les roues avant), trackIndex,
// lateral (décalage signé au centre, positif vers r de la piste), lap, lapsDone, progress, lapTimes, bestLap,
// finished/finishTime, wallImpact (dernier choc, m/s).
// Étapes 2-3 : health (0-100), wrecked/wreckUntil (épave), ghostUntil (sans collision), bonuses (2 max),
// boostUntil (nitro), padBoostUntil (plaque d'accélération), padReadyAt ({ [idPlaque]: s } prochain déclenchement), shieldUntil, hitAt/hitKind (dernier effet subi : 'fusee' | 'mine' | 'onde', pour l'animation).
//
// Rendu : après stepArcade / predictArcadeCar, chaque voiture porte rx, rz, rheading (pose interpolée entre l'avant-dernier et le dernier pas
// physique, retard d'au plus un pas) et race.alpha ∈ [0,1) ; à afficher à la place de x/z/heading. wrongWay : contresens (événement 'wrongWay').
// Course en ligne (le serveur fait foi) : le serveur exécute stepArcade et diffuse snapshotArcade(race, événements) à ~20 Hz ;
// le client garde une course locale (même piste, mêmes pilotes : createArcadeRace) qu'il remet à jour par applyArcadeSnapshot
// (course « miroir » : rendu seul, ne pas la faire avancer par stepArcade ; race.events y contient les événements de l'instantané).
// Entrées : le serveur ne lit pas le niveau fire/swap mais un front explicite par appui (inputs[id].fireEdge / .swapEdge, un par appel).
// Prédiction : une SECONDE course locale (copie de prédiction) reçoit chaque instantané par applyArcadeSnapshot, puis la voiture du joueur
// y avance à chaque image par predictArcadeCar(race, id, input, dt) (physique, bords, plaques ; ni collisions, ni bonus, ni tours).
// Recalage recommandé : afficher l'état prédit, et à chaque instantané remettre la voiture prédite vers l'état serveur avancé de la latence
// (predictArcadeCar sur une copie de l'état serveur, avec la dernière entrée envoyée, pendant ~RTT/2 + âge de l'instantané) :
// écart e = serveur - prédit ; si |e| > 6 m ou tête-à-queue/épave, saut direct ; sinon correction exponentielle e *= 1 - exp(-10·dt) par image
// (position, cap ; la vitesse se recale d'un coup). Les autres voitures s'interpolent entre deux instantanés (serverTime) avec ~100 ms de retard.
// Bords : `barriers` (voir track.js trackBarriers ; createArcadeRace({ track, barriers }) ou track.barriers, sinon un mur partout) dit où le bord de la route est un
// mur (événement wallHit). Ailleurs la voiture sort : offRoad (booléen, événement offRoad {id,on}) tant qu'elle est au-delà du bord et à moins de SHOULDER m (accotement :
// vitesse de pointe et adhérence réduites) ; au-delà, ou après OFFTRACK_TIME s cumulées sans revenir (offTime), elle est « hors piste » : événement offTrack {id}, wrecked ET
// offTrack vrais pendant WRECK_TIME (même traitement que l'épave, sans dégâts), puis réapparition sur la piste (respawn) et fantôme ; offTracks = compteur par voiture.
// Course : pickups (caisses), boostPads (plaques au sol {id,index,lateral,x,z,heading,width,length}), mines, projectiles. Tous les « Until/At » sont en race.time (s).
const arcade = (() => {
  // ---- Réglages (tout se calibre ici) ----
  const STEP = 1 / 120;            // pas fixe de la physique, en s
  const MAX_FRAME = 0.1;           // un dt plus grand est tronqué
  // Contresens : voir updateWrongWay
  const WW_SPEED = 3;              // m/s : vitesse minimale pour juger le cap
  const WW_DOT_ON = -0.3;          // avant·tangente sous lequel on roule à contresens
  const WW_DOT_OFF = 0.3;          // au-dessus duquel on est dans le bon sens
  const WW_ON_TIME = 0.7;          // s cumulées à contresens avant l'alerte
  const WW_OFF_TIME = 0.4;         // s consécutives dans le bon sens avant de lever l'alerte
  const WW_BACK = 15;              // m de recul depuis le maximum récent qui déclenchent l'alerte
  const COUNTDOWN = 3;             // s avant le départ
  const DEFAULT_LAPS = 3;
  const DEFAULT_TRACK_WIDTH = 16;
  const BOT_GRACE = 15;            // s après l'arrivée du premier humain avant de clore la course
  const SEARCH_RADIUS = 24;        // échantillons testés de part et d'autre du dernier index
  const START_SETBACK = 3;         // échantillons derrière la ligne (comme placeOnTrack)
  const OPEN_LINE_MARGIN = 60;     // sprint : m entre l'extrémité du tracé et la ligne (départ : place de la grille ; arrivée : dégagement pour freiner)
  const PICKUP_EDGE = 80;          // sprint : m sans caisse ni plaque après la ligne de départ et avant celle d'arrivée
  const LAP_REFERENCE = 2474;      // m : longueur du circuit, pour garder la même densité de caisses et de plaques par mètre sur un sprint
  const GRID_ROW_GAP = 9;          // m entre rangées
  const GRID_SIDE = 3.2;           // m de décalage latéral de la quinconce
  const GRID_STAGGER = 4;          // m de recul de la file de droite
  // Moteur et freins
  const BRAKE_DECEL = 38;          // m/s²
  const REVERSE_ACCEL = 14;
  const REVERSE_MAX = 12;
  const COAST_DRAG = 0.22;         // 1/s, relâché
  const ROLL_RESISTANCE = 1.2;     // m/s²
  const HANDBRAKE_DRAG = 7;        // m/s²
  // Direction
  const YAW_RATE = 1.95;           // rad/s plein braquage à basse vitesse
  const STEER_FULL_SPEED = 5;      // m/s : en dessous, le braquage s'estompe jusqu'à 0 à l'arrêt
  const STEER_FALLOFF = 32;        // m/s : yaw divisé par 1 + v/ce nombre
  const STEER_RESPONSE = 7;        // 1/s, vers la consigne
  const STEER_RETURN = 11;         // 1/s, retour au centre
  const GRIP = 9;                  // 1/s, amortissement de la vitesse latérale
  const HANDBRAKE_GRIP = 1.1;      // idem frein à main : la voiture glisse
  const HANDBRAKE_YAW = 1.35;
  // Bords
  const WALL_RESTITUTION = 0.3;
  const WALL_SCRUB = 0.9;          // perte de vitesse = SCRUB × sinus de l'angle d'impact
  const WALL_ALIGN = 0.35;         // part du cap recalée sur la piste, × sinus d'impact
  const WALL_HIT_MIN = 2;          // m/s de vitesse normale pour émettre l'événement
  const WALL_HIT_COOLDOWN = 0.3;   // s entre deux événements d'une même voiture
  // Hors route (là où le bord n'a pas de barrière, voir track.js trackBarriers) : accotement puis hors piste
  const SHOULDER = 6;              // m au-delà du bord de la route (trackWidth / 2) où la voiture roule sur l'accotement ; au-delà : hors piste
  const OFFTRACK_TIME = 2.5;       // s cumulées sur l'accotement, sans revenir sur la route, avant d'être déclaré hors piste
  const OFFROAD_TOP = 0.55;        // facteur sur la vitesse de pointe hors route
  const OFFROAD_GRIP = 0.7;        // facteur sur l'adhérence hors route
  const OFFROAD_DRAG = 14;         // m/s² : retour à la vitesse de pointe réduite (s'ajoute à la perte d'accélération au-dessus d'elle)
  const OFFROAD_HYST = 0.5;        // m : on ne repasse « sur la route » que cette marge en deçà du bord (pas de clignotement)
  // Bots
  // Niveaux : pad = probabilité qu'un bot vise une plaque donnée ; speed = facteur sur la vitesse visée (plafond 1,03 du max), margin = part du yaw disponible que le bot ose
  // utiliser, react = facteur de réactivité du volant, delay = facteur sur le délai entre deux usages de bonus. 'normal' = base.
  const DIFFICULTIES = {
    facile: { speed: 0.88, margin: 0.64, react: 0.85, delay: 1.5, pad: 0.3 },
    normal: { speed: 1, margin: 0.74, react: 1, delay: 1, pad: 0.6 },
    difficile: { speed: 1.05, margin: 0.8, react: 1.1, delay: 0.7, pad: 0.9 },
  };
  const BOT_LOOK_MIN = 12;         // m d'anticipation
  const BOT_LOOK_MAX = 55;
  const BOT_LOOK_TIME = 0.6;       // s de vitesse en anticipation
  const BOT_BRAKE_HORIZON = 160;   // m scrutés pour la courbure à venir
  const BOT_OFFSET_MAX = 3.5;      // m de décalage latéral maximal
  const BOT_STEER_GAIN = 2.6;
  const BOT_EDGE_LOOK = 0.6;       // s : un bot qui, à sa vitesse latérale actuelle, sortirait de la route sur un bord sans barrière dans ce délai, freine et se redresse
  const BOT_RECOVER_SPEED = 10;    // m/s : un bot sorti de la route freine jusque-là et vise l'axe, pour revenir avant le hors piste
  // Dégâts et épave
  const MAX_HEALTH = 100;
  const WALL_DMG_MIN = 10;         // m/s de vitesse normale sous lesquels un bord ne coûte rien
  const WALL_DMG_RATE = 0.67;      // dégâts par m/s au-dessus (55 m/s de front = 30)
  const CAR_HIT_MIN = 6;           // m/s d'approche normale sous lesquels un contact ne coûte rien
  const CAR_HIT_DMG = 0.5;         // dégâts par m/s au-dessus, × facteur de masse
  const CAR_HIT_EVENT = 2;         // m/s pour émettre carHit
  const CAR_HIT_COOLDOWN = 0.3;    // s entre deux carHit d'une même voiture
  const CAR_RESTITUTION = 0.4;
  const CAR_SPIN = 0.02;           // rad par (m · m/s) de moment du choc : la voiture pivote au choc
  const CAR_SPIN_MAX = 0.3;
  const WRECK_TIME = 3;            // s d'épave
  const GHOST_TIME = 2;            // s sans collision après réapparition
  // Bonus
  const MAX_BONUSES = 2;
  const PICKUP_ROWS = 4;           // rangées par tour
  const PICKUP_SPREAD = 0.25;      // écart entre caisses, × largeur de piste
  const PICKUP_RADIUS = 2;
  const PICKUP_RESPAWN = 6;
  const PICKUP_COOLDOWN = 0.5;     // s entre deux ramassages d'une même voiture
  const NITRO_TIME = 2.5;
  const NITRO_TOP = 1.35;          // × vitesse max
  const NITRO_ACCEL = 1.8;         // × accélération
  const OVERSPEED_DECAY = 12;      // m/s² : retour doux sous la vitesse max après la nitro
  // Plaques d'accélération : poussée courte, le maximum avec la nitro s'applique (jamais le produit)
  const BOOST_PADS_PER_LAP = 6;
  const PAD_WIDTH = 4, PAD_LENGTH = 6;       // m, dans le repère de la plaque (longueur le long de la piste)
  const PAD_LATERALS = [-4, 4, 0];           // m, décalage latéral par plaque, en boucle : il faut aller les chercher
  const PAD_HORIZON = 25, PAD_BEHIND = 6;    // échantillons (~77 m devant, ~19 m derrière) dont la courbure moyenne note un emplacement : de quoi s'aligner
  const PAD_PICKUP_GAP = 25;                 // m minimum entre une plaque et une caisse
  const PAD_GRID_BEHIND = 60, PAD_GRID_AFTER = 20; // m de piste interdits autour de la ligne de départ (grille)
  const PAD_TIME = 1.2;                      // s de poussée
  const PAD_TOP = 1.25;                      // × vitesse max
  const PAD_ACCEL = 3;                       // × accélération
  const PAD_RETRIGGER = 1;                   // s avant qu'une même voiture re-déclenche la même plaque
  const BOT_PAD_RANGE = 60;                  // m : distance à laquelle un bot repère une plaque
  const BOT_PAD_MAX_K = 0.006;               // courbure max entre le bot et la plaque pour la viser
  const BOT_PAD_LINEUP = 25, BOT_PAD_EXIT = 20, BOT_PAD_INWARD = 0.6; // m avant la plaque où le bot se redresse, m visés au-delà, part du décalage gardée
  const BOT_PAD_CLEAR = 1.2;                 // m de marge entre un bot et le bord d'une plaque qu'il évite
  const BOT_PAD_SLOPE = 0.15;                // décalage latéral max par m d'approche (pas de braquage brutal)
  const SHIELD_TIME = 6;
  const REPAIR_AMOUNT = 50;
  const MINE_LIFE = 30, MINE_ARM = 0.5, MINE_RADIUS = 2, MINE_DAMAGE = 35;
  const MINE_SLOW = 0.4;           // part de vitesse conservée
  const MINE_SPIN = 1.4;           // rad de tête-à-queue
  const ROCKET_SPEED = 95, ROCKET_LIFE = 5, ROCKET_DAMAGE = 40; // plus vite que toute voiture, nitro comprise (79 m/s)
  const ROCKET_RANGE_FRONT = 300, ROCKET_RANGE_BACK = 200; // m de piste : acquisition devant / derrière dans la course
  const ROCKET_TURN = 8;           // rad/s en suivant la piste
  const ROCKET_TURN_LOCK = 10;      // rad/s quand elle fonce droit sur la cible
  const ROCKET_DIRECT = 40;        // m : en dessous (ou dans l'axe, ROCKET_AXIS), tir droit si la cible est visible
  const ROCKET_AXIS = 0.95;        // cos du demi-angle « dans l'axe » (~18°)
  const ROCKET_SIGHT = [1.01, 2];  // visible : trajet de piste <= a × distance à vol d'oiseau + b (sinon un virage ou une épingle s'interpose)
  const ROCKET_LOOK = 15;          // m de piste visés d'avance
  const ROCKET_HIT = 1.5;          // m, + demi-largeur de la cible
  const ROCKET_SLOW = 0.4;
  const SHOCK_RADIUS = 12, SHOCK_DAMAGE = 15, SHOCK_PUSH = 20;
  // Tirage : poids [premier, dernier] selon le rang
  const BONUS_WEIGHTS = {
    nitro: [1, 3.5], bouclier: [3.5, 1], reparation: [2, 2], mine: [3.5, 1], fusee: [1, 3.5], onde: [2, 2],
  };
  const BONUSES = Object.keys(BONUS_WEIGHTS);
  // Bots et bonus
  const BOT_NITRO_K = 0.006;       // courbure maximale de l'horizon pour lancer la nitro
  const BOT_ROCKET_RANGE = 150, BOT_MINE_RANGE = 30, BOT_SHOCK_RANGE = 10, BOT_REPAIR_BELOW = 50;
  const BOT_SHIELD_MEAN = 8;       // s : bouclier tiré au hasard en moyenne toutes les 8 s
  const BOT_DELAY_MIN = 1.2, BOT_DELAY_SPAN = 2; // s entre deux usages, propre à chaque bot
  // Modèles : top = vitesse max (m/s), accel (m/s², pente à l'arrêt), yaw/grip = facteurs, half = demi-largeur, mass = masse relative (collisions),
  // toughness = multiplicateur des dégâts reçus (plus petit = plus solide), accelFalloff (optionnel) = vitesse (m/s) à laquelle l'accélération a déjà chuté de moitié.
  const STYLES = {
    rallye:     { top: 55, accel: 22, yaw: 1.000, grip: 1.00, half: 1, mass: 1, toughness: 1 },
    coupe:      { top: 58.6, accel: 22, yaw: 0.979, grip: 0.82, half: 1, mass: 0.95, toughness: 1 },
    pickup:     { top: 58, accel: 22, yaw: 1.016, grip: 1.00, half: 0.95, mass: 1.5, toughness: 0.6 },
    buggy:      { top: 52, accel: 28, yaw: 0.973, grip: 1.00, half: 1, mass: 0.8, toughness: 1.2 },
    f1:         { top: 58.6, accel: 20, yaw: 0.806, grip: 1.10, half: 0.9, mass: 0.6, toughness: 2.5 },
    moto:       { top: 54, accel: 24, yaw: 1.039, grip: 0.62, half: 0.5, mass: 0.45, toughness: 1.5 },
    trottinette:{ top: 50, accel: 38, yaw: 1.045, grip: 1.00, half: 0.4, mass: 0.3, toughness: 1.6, accelFalloff: 30 },
    trex:       { top: 58, accel: 22, yaw: 1.170, grip: 1.00, half: 1, mass: 2.4, toughness: 0.35 },
  };
  const DEFAULT_STYLE = 'rallye';

  // Accélération (m/s²) du style à la vitesse v : pente à l'arrêt, nulle à la vitesse max, et chute avec la vitesse si accelFalloff.
  const accelAt = (st, v, top = st.top) => st.accel * (1 - v / top) / (st.accelFalloff ? 1 + Math.max(0, v) / st.accelFalloff : 1);
  // Lacet effectif (rad/s plein braquage) : le lacet du style, entamé par une adhérence faible (la voiture glisse, la trajectoire s'élargit).
  const massYaw = (st) => Math.pow(st.mass, -0.3); // un poids lourd pivote moins : le lacet est divisé par masse^0,3 (la rallye pèse 1)
  // Agilité d'un style (lacet effectif relatif) : une seule fonction pour la physique des bots, la note de maniabilité et le test.
  const agility = (st) => st.yaw * Math.sqrt(st.grip) * massYaw(st);
  const effectiveYaw = (st) => YAW_RATE * agility(st);

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  const idle = () => ({ throttle: 0, brake: 0, steer: 0, handbrake: false });

  // PRNG déterministe (mulberry32)
  function makeRng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Touches (event.code, positionnel : KeyW/A/S/D = ZQSD en AZERTY) -> entrée de conduite.
  function arcadeInputFromKeys(pressed) {
    const has = (code) => (pressed.has ? pressed.has(code) : Array.prototype.includes.call(pressed, code));
    const fire = has('ShiftLeft') || has('ShiftRight');
    return {
      throttle: has('ArrowUp') || has('KeyW') ? 1 : 0,
      brake: has('ArrowDown') || has('KeyS') ? 1 : 0,
      steer: (has('ArrowRight') || has('KeyD') ? 1 : 0) - (has('ArrowLeft') || has('KeyA') ? 1 : 0),
      handbrake: has('Space'),
      fire: fire,
      fireBack: fire && (has('ArrowDown') || has('KeyS')),
      swap: has('KeyE'),
    };
  }

  // Indice d'échantillon ramené sur la piste : bouclé sur un circuit, borné aux extrémités sur un sprint.
  const wrapIdx = (race, i) => (race.closed ? ((i % race.count) + race.count) % race.count : clamp(i, 0, race.count - 1));
  // Écart signé d'indices de `from` vers `to` (le plus court sens sur un circuit, simple différence sur un sprint).
  function idxDelta(race, from, to) {
    let d = to - from;
    if (race.closed) { if (d > race.count / 2) d -= race.count; else if (d < -race.count / 2) d += race.count; }
    return d;
  }

  // Position / tangente interpolées à une position fractionnaire d'échantillon.
  function pointAt(race, position) {
    const { points, tangents } = race.track;
    const i = Math.floor(position);
    const b = position - i;
    const i0 = wrapIdx(race, i), i1 = wrapIdx(race, i + 1);
    const p0 = points[i0], p1 = points[i1];
    const t0 = tangents[i0], t1 = tangents[i1];
    let tx = t0.x + (t1.x - t0.x) * b, tz = t0.z + (t1.z - t0.z) * b;
    const len = Math.hypot(tx, tz) || 1;
    tx /= len; tz /= len;
    return { x: p0.x + (p1.x - p0.x) * b, z: p0.z + (p1.z - p0.z) * b, tx, tz };
  }

  // Courbure (1/m) par échantillon : angle entre tangentes à ±3 échantillons.
  function curvatureTable(track, spacing) {
    const n = track.points.length, closed = track.closed !== false;
    return track.points.map((_, i) => {
      const ia = closed ? (i + n - 3) % n : Math.max(0, i - 3), ib = closed ? (i + 3) % n : Math.min(n - 1, i + 3);
      const a = track.tangents[ia], b = track.tangents[ib];
      return Math.abs(wrapAngle(Math.atan2(b.x, b.z) - Math.atan2(a.x, a.z))) / ((closed ? 6 : ib - ia) * spacing);
    });
  }

  // Recherche locale du plus proche échantillon, puis décalage latéral signé (+ vers la droite de la piste).
  function locate(race, car) {
    const { points } = race.track;
    let best = car.trackIndex, bestD = Infinity;
    for (let k = -SEARCH_RADIUS; k <= SEARCH_RADIUS; k++) {
      if (!race.closed && (car.trackIndex + k < 0 || car.trackIndex + k >= race.count)) continue;
      const i = wrapIdx(race, car.trackIndex + k);
      const dx = car.x - points[i].x, dz = car.z - points[i].z;
      const d = dx * dx + dz * dz;
      if (d < bestD) { bestD = d; best = i; }
    }
    car.trackIndex = best;
    const t = race.track.tangents[best];
    car.lateral = (car.x - points[best].x) * -t.z + (car.z - points[best].z) * t.x;
  }

  // Tables de murs par côté (index 0 : lateral < 0, index 1 : lateral > 0) : 1 là où une barrière couvre l'indice. Les intervalles 'end' (side 0) n'y sont pas.
  function wallTable(list, count) {
    const table = [new Uint8Array(count), new Uint8Array(count)];
    for (const { side, i0, i1 } of list) if (side) table[side > 0 ? 1 : 0].fill(1, Math.max(0, i0), Math.min(count - 1, i1) + 1);
    return table;
  }
  const wallAt = (race, side, index) => race.wall[side > 0 ? 1 : 0][index] === 1;

  function createArcadeRace({ track, barriers, drivers, laps = DEFAULT_LAPS, trackWidth = DEFAULT_TRACK_WIDTH, seed = 1, difficulty = 'normal' }) {
    const level = DIFFICULTIES[difficulty];
    if (!level) throw new Error(`difficulté inconnue : ${difficulty}`);
    const count = track.points.length;
    const closed = track.closed !== false;
    const spacing = track.length / (closed ? count : count - 1);
    if (!closed) laps = 1; // un sprint n'a qu'un passage
    // Sprint : ligne de départ et d'arrivée à OPEN_LINE_MARGIN m des extrémités (grille derrière la première, dégagement derrière la seconde). Circuit : la ligne est l'échantillon 0.
    const startIndex = closed ? 0 : Math.round(OPEN_LINE_MARGIN / spacing), finishIndex = closed ? 0 : count - 1 - Math.round(OPEN_LINE_MARGIN / spacing);
    // Barrières : celles passées, sinon track.barriers ; ni l'une ni l'autre = un mur partout des deux côtés (comportement d'avant les barrières).
    const list = barriers || track.barriers || [-1, 1].map((side) => ({ side, i0: 0, i1: count - 1, kind: 'wall' }));
    const rng = makeRng(seed);
    const rand = makeRng((seed ^ 0x9E3779B9) >>> 0); // flux séparé : tirages des bonus, bots, tête-à-queue
    const race = {
      rand, nextId: 1, pickups: [], mines: [], projectiles: [],
      track, count, spacing, laps, trackWidth, closed, startIndex, finishIndex, curvature: curvatureTable(track, spacing),
      barriers: list, wall: wallTable(list, count),
      clock: 0, time: 0, countdown: COUNTDOWN, started: false, over: false, acc: 0,
      events: [], cars: [], humanFinishAt: null,
    };
    drivers.forEach((driver, i) => {
      const style = STYLES[driver.style] ? driver.style : DEFAULT_STYLE;
      const row = Math.floor(i / 2), side = i % 2 === 0 ? -1 : 1;
      const back = START_SETBACK * spacing + 6 + row * GRID_ROW_GAP + (side > 0 ? GRID_STAGGER : 0);
      const p = pointAt(race, startIndex - back / spacing);
      const car = {
        ...driver, style,
        x: p.x + -p.tz * side * GRID_SIDE, z: p.z + p.tx * side * GRID_SIDE,
        heading: Math.atan2(p.tx, p.tz), speed: 0, lateralSpeed: 0, steer: 0,
        trackIndex: wrapIdx(race, Math.round(startIndex - back / spacing)),
        lateral: 0, lapsDone: 0, lap: 1, cum: 0, progress: 0, lapStart: 0, lapTimes: [], bestLap: null,
        finished: false, finishTime: 0, wallImpact: 0, wallCooldown: 0, lastInput: idle(),
        health: MAX_HEALTH, wrecked: false, wreckUntil: 0, ghostUntil: 0, carCooldown: 0, offRoad: false, offTime: 0, offTrack: false, offTracks: 0,
        bonuses: [], boostUntil: 0, padBoostUntil: 0, padReadyAt: {}, shieldUntil: 0, pickReadyAt: 0, hitAt: -Infinity, hitKind: null,
        fireHeld: false, swapHeld: false, pending: { fire: false, back: false, swap: false },
        wrongWay: false, ww: { bad: 0, good: 0, pos: 0, peak: 0, last: 0 },
      };
      car.px = car.rx = car.x; car.pz = car.rz = car.z; car.pheading = car.rheading = car.heading;
      locate(race, car);
      car.cum = closed ? (car.trackIndex > count / 2 ? car.trackIndex - count : car.trackIndex) : car.trackIndex - startIndex;
      car.progress = car.cum;
      car.prevIndex = car.ww.last = car.trackIndex;
      if (!driver.human) {
        const skill = rng();
        car.bot = {
          speedFrac: Math.min(1.03, (0.85 + 0.15 * skill) * level.speed), margin: level.margin,
          react: (0.75 + 0.25 * rng()) * level.react, steerCmd: 0,
          offsetPhase: rng() * 6.28, offsetFreq: 0.15 + 0.2 * rng(), offsetAmp: 1 + (BOT_OFFSET_MAX - 1) * rng(),
          delay: (BOT_DELAY_MIN + BOT_DELAY_SPAN * rand()) * level.delay, readyAt: 0,
          padChance: level.pad, padSeed: Math.imul(seed + 1, 0x9E3779B1) ^ Math.imul(i + 1, 0x85EBCA6B), // sans tirage : le flux des bots reste celui d'avant
        };
      }
      race.cars.push(car);
    });
    // Caisses : PICKUP_ROWS rangées de 3 par tour, décalées d'un demi-intervalle (loin de la grille).
    // Sprint : même densité par mètre, réparties entre PICKUP_EDGE m après la ligne de départ et PICKUP_EDGE m avant l'arrivée.
    const [lo, hi] = closed ? [0, count] : [startIndex + Math.ceil(PICKUP_EDGE / spacing), finishIndex - Math.ceil(PICKUP_EDGE / spacing)];
    const rows = closed ? PICKUP_ROWS : Math.max(1, Math.round(PICKUP_ROWS * (hi - lo) * spacing / LAP_REFERENCE));
    for (let r = 0; r < rows; r++) {
      const i = lo + Math.floor((hi - lo) * (r + 0.5) / rows), t = track.tangents[i], c = track.points[i];
      for (let k = -1; k <= 1; k++) {
        const off = k * PICKUP_SPREAD * trackWidth;
        race.pickups.push({ id: race.pickups.length, row: r, index: i, x: c.x + -t.z * off, z: c.z + t.x * off, active: true, respawnAt: 0 });
      }
    }
    race.boostPads = placeBoostPads(race);
    return race;
  }

  // Plaques : un emplacement par sixième de tour, celui dont la piste est la plus droite sur l'horizon qui suit,
  // hors grille et à PAD_PICKUP_GAP des caisses. Déterministe : ne dépend que de la piste.
  function placeBoostPads(race) {
    const { track, count: n, spacing, pickups } = race;
    const pads = [];
    // Sprint : même densité par mètre qu'en circuit, entre PICKUP_EDGE m après le départ et PICKUP_EDGE m avant l'arrivée.
    const [lo, hi] = race.closed ? [0, n] : [race.startIndex + Math.ceil(PICKUP_EDGE / spacing), race.finishIndex - Math.ceil(PICKUP_EDGE / spacing)];
    const total = race.closed ? BOOST_PADS_PER_LAP : Math.max(1, Math.round(BOOST_PADS_PER_LAP * (hi - lo) * spacing / LAP_REFERENCE));
    for (let k = 0; k < total; k++) {
      let best = -1, bestScore = Infinity;
      for (let i = lo + Math.floor((hi - lo) * k / total); i < lo + Math.floor((hi - lo) * (k + 1) / total); i++) {
        const fromLine = !race.closed ? (i - race.startIndex) * spacing : i * spacing > track.length / 2 ? i * spacing - track.length : i * spacing; // m signés depuis la ligne
        if (fromLine > -PAD_GRID_BEHIND && fromLine < PAD_GRID_AFTER) continue;
        const c = track.points[i], t = track.tangents[i], lat = PAD_LATERALS[k % PAD_LATERALS.length];
        const x = c.x + -t.z * lat, z = c.z + t.x * lat;
        if (pickups.some((q) => Math.hypot(q.x - x, q.z - z) < PAD_PICKUP_GAP)) continue;
        let score = 0;
        for (let j = -PAD_BEHIND; j <= PAD_HORIZON; j++) score += race.curvature[wrapIdx(race, i + j)];
        if (score < bestScore) { bestScore = score; best = i; }
      }
      if (best < 0) continue;
      const c = track.points[best], t = track.tangents[best], lateral = PAD_LATERALS[k % PAD_LATERALS.length];
      pads.push({
        id: pads.length, index: best, lateral, x: c.x + -t.z * lateral, z: c.z + t.x * lateral,
        heading: Math.atan2(t.x, t.z), width: PAD_WIDTH, length: PAD_LENGTH,
      });
    }
    return pads;
  }

  // Facteurs de poussée d'une voiture : le plus fort de la nitro et de la plaque, jamais leur produit.
  function boostFactors(race, car) {
    const nitro = car.boostUntil > race.time, pad = car.padBoostUntil > race.time;
    return {
      active: nitro || pad,
      top: Math.max(nitro ? NITRO_TOP : 1, pad ? PAD_TOP : 1),
      accel: Math.max(nitro ? NITRO_ACCEL : 1, pad ? PAD_ACCEL : 1),
    };
  }

  // Plaque visée par un bot : la prochaine à moins de BOT_PAD_RANGE m (jusqu'à son bord d'entrée), tirée selon la
  // difficulté (déterministe par plaque et par bot) et atteignable sans braquage brutal. Rend la plaque ou null.
  const wantsPad = (bot, pad) => makeRng((bot.padSeed ^ Math.imul(pad.id + 1, 0xC2B2AE35)) >>> 0)() < bot.padChance;

  // Plaque non voulue sur la trajectoire (à moins de BOT_PAD_RANGE m, à portée latérale) : décalage latéral qui la contourne
  // par le côté du centre de la piste, ou null. Sans lui, la difficulté ne changerait presque rien : on roule dessus par hasard.
  function botAvoidPad(race, car) {
    for (const pad of race.boostPads) {
      const d = idxDelta(race, car.trackIndex, pad.index);
      const ahead = d * race.spacing;
      if (ahead < -PAD_LENGTH / 2 || ahead > BOT_PAD_RANGE || wantsPad(car.bot, pad)) continue;
      if (Math.abs(pad.lateral - car.lateral) < PAD_WIDTH / 2 + BOT_PAD_CLEAR) return pad.lateral + (pad.lateral > 0 ? -1 : 1) * (PAD_WIDTH / 2 + BOT_PAD_CLEAR);
    }
    return null;
  }

  function botPad(race, car) {
    for (const pad of race.boostPads) {
      const d = idxDelta(race, car.trackIndex, pad.index);
      const ahead = d * race.spacing;
      if (ahead < PAD_LENGTH / 2 || ahead > BOT_PAD_RANGE) continue;
      if (!wantsPad(car.bot, pad)) continue;
      if (Math.abs(pad.lateral - car.lateral) > BOT_PAD_SLOPE * Math.max(ahead, 0) + PAD_WIDTH / 2) continue;
      let maxK = 0; // pas de décalage dans un virage : la piste doit être droite jusqu'à la plaque
      for (let j = 0; j <= Math.max(d, 0); j++) maxK = Math.max(maxK, race.curvature[wrapIdx(race, car.trackIndex + j)]);
      if (maxK > BOT_PAD_MAX_K) continue;
      return pad;
    }
    return null;
  }

  // Entrée d'un bot : même contrat que le joueur, analogique (throttle/brake/steer dans [-1, 1]).
  function botInput(race, car) {
    const bot = car.bot, st = STYLES[car.style], sp = race.spacing;
    const speed = Math.max(0, car.speed);
    const pad = car.offRoad ? null : botPad(race, car); // en approche d'une plaque voulue : on vise la plaque elle-même, puis trajectoire ordinaire
    const afterPad = race.boostPads.some((p) => (car.padReadyAt[p.id] || 0) > race.time); // sorti d'une plaque : se recentrer
    const avoid = pad || afterPad ? null : botAvoidPad(race, car);
    // Sorti de la route (accotement), ou sur le point de sortir par un bord sans barrière : retour sur l'axe, vite fait. Un mur rattrapait ces dérapages avant.
    const side = Math.sign(car.lateral), tn = race.track.tangents[car.trackIndex], gone = ((car.speed * Math.sin(car.heading) + car.lateralSpeed * -Math.cos(car.heading)) * -tn.z
      + (car.speed * Math.cos(car.heading) + car.lateralSpeed * Math.sin(car.heading)) * tn.x) * side; // vitesse latérale vers l'extérieur, m/s
    const out = car.offRoad || (!wallAt(race, side, car.trackIndex) && Math.abs(car.lateral) + gone * BOT_EDGE_LOOK > race.trackWidth / 2);
    const offset = out || afterPad ? 0 : avoid !== null ? avoid : clamp(Math.sin(bot.offsetPhase + race.time * bot.offsetFreq) * bot.offsetAmp,
      -BOT_OFFSET_MAX, BOT_OFFSET_MAX);
    const look = out ? BOT_LOOK_MIN : clamp(BOT_LOOK_MIN + speed * BOT_LOOK_TIME, BOT_LOOK_MIN, BOT_LOOK_MAX);
    const target = pointAt(race, car.trackIndex + look / sp);
    let aimX = target.x + -target.tz * offset, aimZ = target.z + target.tx * offset;
    if (pad) { // de loin on vise la plaque ; de près, un point au-delà et vers le centre : on la traverse déjà redressé
      const ahead = idxDelta(race, car.trackIndex, pad.index) * sp;
      const q = ahead > BOT_PAD_LINEUP ? null : pointAt(race, pad.index + BOT_PAD_EXIT / sp);
      aimX = q ? q.x + -q.tz * pad.lateral * BOT_PAD_INWARD : pad.x;
      aimZ = q ? q.z + q.tx * pad.lateral * BOT_PAD_INWARD : pad.z;
    }
    const tx = aimX, tz = aimZ;
    const err = wrapAngle(Math.atan2(tx - car.x, tz - car.z) - car.heading);
    const wanted = clamp(-err * BOT_STEER_GAIN, -1, 1);
    bot.steerCmd += (wanted - bot.steerCmd) * Math.min(1, STEP * 14 * bot.react);
    // Vitesse sûre : v·k <= marge · yaw(v)  =>  (k/F)v² + k·v - marge·Y = 0
    const yawMax = effectiveYaw(st) * bot.margin;
    const boosted = car.boostUntil > race.time;
    let limit = st.top * bot.speedFrac * boostFactors(race, car).top, maxK = 0;
    for (let d = 0; d <= BOT_BRAKE_HORIZON; d += sp * 3) {
      const k = race.curvature[wrapIdx(race, car.trackIndex + Math.round(d / sp))];
      maxK = Math.max(maxK, k);
      const safe = k < 1e-5 ? Infinity
        : (-k + Math.sqrt(k * k + 4 * (k / STEER_FALLOFF) * yawMax)) / (2 * k / STEER_FALLOFF);
      limit = Math.min(limit, Math.sqrt(safe * safe + 2 * BRAKE_DECEL * 0.6 * d));
    }
    if (out) limit = Math.min(limit, BOT_RECOVER_SPEED);
    return {
      throttle: clamp((limit - speed) / 3, 0, 1),
      brake: clamp((speed - limit) / 4, 0, 1),
      steer: bot.steerCmd,
      handbrake: false,
      ...botAction(race, car, maxK < BOT_NITRO_K && !boosted && speed > 0.75 * st.top),
    };
  }

  // Usage des bonus par un bot : au plus un par `delay`, le premier emplacement qui a sa raison d'être.
  function botAction(race, car, straight) {
    const bot = car.bot, none = { fire: false, fireBack: false, swap: false };
    if (!car.bonuses.length || race.time < bot.readyAt) return none;
    const others = race.cars.filter((c) => c !== car && canInteract(c));
    const near = (range, front) => others.some((c) => {
      const dx = c.x - car.x, dz = c.z - car.z, d = Math.hypot(dx, dz);
      return d <= range && (front === undefined || (dx * Math.sin(car.heading) + dz * Math.cos(car.heading)) / (d || 1) * (front ? 1 : -1) > 0.82);
    });
    const shot = () => findTarget(race, car, 1, BOT_ROCKET_RANGE, car.id) ? 1 : findTarget(race, car, -1, Math.min(BOT_ROCKET_RANGE, ROCKET_RANGE_BACK), car.id) ? -1 : 0;
    const incoming = () => race.projectiles.some((p) => {
      const dx = car.x - p.x, dz = car.z - p.z, d = Math.hypot(dx, dz);
      return p.owner !== car.id && d < 70 && (dx * Math.sin(p.heading) + dz * Math.cos(p.heading)) / (d || 1) > 0.9;
    });
    const wants = (b) => ({
      nitro: () => straight,
      reparation: () => car.health < BOT_REPAIR_BELOW,
      fusee: () => shot() !== 0,
      mine: () => near(BOT_MINE_RANGE, false),
      bouclier: () => car.shieldUntil <= race.time && (incoming() || race.rand() < STEP / BOT_SHIELD_MEAN),
      onde: () => near(BOT_SHOCK_RANGE),
    })[b]();
    const i = car.bonuses.findIndex(wants);
    if (i < 0) return none;
    if (i === 1) return { ...none, swap: true }; // la suivante passe devant, on tire au pas suivant
    bot.readyAt = race.time + bot.delay;
    return { ...none, fire: true, fireBack: car.bonuses[0] === 'fusee' && shot() < 0 };
  }

  function emit(race, event) { race.events.push({ time: race.time, ...event }); }

  function integrate(race, car, input) {
    const h = STEP, st = STYLES[car.style];
    const boost = boostFactors(race, car), boosted = boost.active, off = car.offRoad, top = st.top * boost.top * (off ? OFFROAD_TOP : 1);
    const brake = clamp(input.brake || 0, 0, 1);
    const throttle = boosted && brake === 0 ? 1 : clamp(input.throttle || 0, 0, 1);
    const steerIn = clamp(input.steer || 0, -1, 1), hb = !!input.handbrake;
    car.steer += (steerIn - car.steer) * Math.min(1, h * (Math.abs(steerIn) < Math.abs(car.steer) ? STEER_RETURN : STEER_RESPONSE));
    let vf = car.speed, vl = car.lateralSpeed;
    if (throttle > 0) vf += (vf < 0 ? BRAKE_DECEL : accelAt(st, vf, top) * boost.accel) * throttle * h;
    if (brake > 0) vf = vf > 0 ? Math.max(0, vf - BRAKE_DECEL * brake * h) : Math.max(-REVERSE_MAX, vf - REVERSE_ACCEL * brake * h);
    if (throttle === 0 && brake === 0) vf -= Math.sign(vf) * Math.min(Math.abs(vf), (COAST_DRAG * Math.abs(vf) + ROLL_RESISTANCE) * h);
    if (hb && vf > 0) vf = Math.max(0, vf - HANDBRAKE_DRAG * h);
    vf = Math.max(vf, -REVERSE_MAX);
    if (vf > top) vf = Math.max(top, vf - (off ? OFFROAD_DRAG : OVERSPEED_DECAY) * h); // retour doux après la nitro ; hors route : traînée forte
    // Rotation du cap : la vitesse du monde est conservée, donc la part latérale naît du braquage.
    const yaw = YAW_RATE * st.yaw * massYaw(st) * car.steer * clamp(Math.abs(vf) / STEER_FULL_SPEED, 0, 1)
      / (1 + Math.abs(vf) / STEER_FALLOFF) * (hb ? HANDBRAKE_YAW : 1) * (vf < 0 ? -1 : 1);
    let sin = Math.sin(car.heading), cos = Math.cos(car.heading);
    let vx = vf * sin + vl * -cos, vz = vf * cos + vl * sin;
    car.heading += -yaw * h;
    sin = Math.sin(car.heading); cos = Math.cos(car.heading);
    vf = vx * sin + vz * cos;
    vl = (vx * -cos + vz * sin) * Math.exp(-GRIP * st.grip * (hb ? HANDBRAKE_GRIP / GRIP : 1) * (off ? OFFROAD_GRIP : 1) * h);
    vx = vf * sin + vl * -cos; vz = vf * cos + vl * sin;
    car.x += vx * h; car.z += vz * h;
    locate(race, car);
    // Bords : mur là où une barrière couvre le côté, sinon la voiture sort (accotement, puis hors piste décidé par checkOffTrack)
    const limit = race.trackWidth / 2 - st.half, walled = Math.abs(car.lateral) > limit && wallAt(race, car.lateral, car.trackIndex);
    setOffRoad(race, car, !walled && Math.abs(car.lateral) > limit - (car.offRoad ? OFFROAD_HYST : 0));
    if (walled) {
      const side = Math.sign(car.lateral), t = race.track.tangents[car.trackIndex];
      const ox = -t.z * side, oz = t.x * side; // normale sortante
      const excess = Math.abs(car.lateral) - limit;
      car.x -= ox * excess; car.z -= oz * excess;
      car.lateral = side * limit;
      const speed = Math.hypot(vx, vz);
      const vn = vx * ox + vz * oz;
      if (vn > 0) {
        vx -= (1 + WALL_RESTITUTION) * vn * ox; vz -= (1 + WALL_RESTITUTION) * vn * oz;
        const sinImpact = speed > 0 ? vn / speed : 0;
        const keep = 1 - WALL_SCRUB * sinImpact;
        vx *= keep; vz *= keep;
        const along = Math.sign(sin * t.x + cos * t.z) || 1;
        const wallHeading = Math.atan2(t.x * along, t.z * along);
        car.heading += wrapAngle(wallHeading - car.heading) * WALL_ALIGN * sinImpact;
        sin = Math.sin(car.heading); cos = Math.cos(car.heading);
        vf = vx * sin + vz * cos; vl = vx * -cos + vz * sin;
        car.wallImpact = vn;
        if (vn > WALL_DMG_MIN) hurt(race, car, (vn - WALL_DMG_MIN) * WALL_DMG_RATE, 'wall');
        if (vn >= WALL_HIT_MIN && car.wallCooldown <= 0) {
          car.wallCooldown = WALL_HIT_COOLDOWN;
          emit(race, { type: 'wallHit', id: car.id, intensity: vn, side });
        }
      }
    }
    car.speed = vf; car.lateralSpeed = vl;
    endWall(race, car);
  }

  function setOffRoad(race, car, on) {
    car.offTime = on ? car.offTime + STEP : 0; // cumulé tant qu'on reste hors de la route, remis à zéro au retour
    if (car.offRoad === on) return;
    car.offRoad = on;
    emit(race, { type: 'offRoad', id: car.id, on });
  }

  // Hors piste : au-delà de l'accotement, ou trop longtemps sur l'accotement. Même traitement que l'épave (arrêt, réapparition sur la piste
  // après WRECK_TIME, fantôme), sans dégâts : `wrecked` est levé aussi, `offTrack` dit pourquoi.
  function checkOffTrack(race, car) {
    if (!race.started || !canInteract(car)) return;
    if (Math.abs(car.lateral) <= race.trackWidth / 2 + SHOULDER && car.offTime < OFFTRACK_TIME) return;
    car.wrecked = true; car.offTrack = true; car.offTracks++; car.wreckUntil = race.time + WRECK_TIME; car.boostUntil = 0; car.padBoostUntil = 0;
    emit(race, { type: 'offTrack', id: car.id });
  }

  // Sprint : le début et la fin du tracé sont fermés. Au-delà du premier ou du dernier point, la voiture est ramenée sur la ligne
  // d'extrémité et la vitesse sortante est renvoyée (restitution des bords).
  function endWall(race, car) {
    if (race.closed || (car.trackIndex !== 0 && car.trackIndex !== race.count - 1)) return;
    const p = race.track.points[car.trackIndex], t = race.track.tangents[car.trackIndex], out = car.trackIndex === 0 ? -1 : 1;
    const along = ((car.x - p.x) * t.x + (car.z - p.z) * t.z) * out;
    if (along <= 0) return;
    car.x -= t.x * out * along; car.z -= t.z * out * along;
    const v = getV(car), vn = (v.x * t.x + v.z * t.z) * out;
    if (vn > 0) setV(car, v.x - (1 + WALL_RESTITUTION) * vn * t.x * out, v.z - (1 + WALL_RESTITUTION) * vn * t.z * out);
  }

  function trackProgress(race, car) {
    const delta = idxDelta(race, car.prevIndex, car.trackIndex);
    car.prevIndex = car.trackIndex;
    car.cum += delta;
    if (car.cum > car.progress) car.progress = car.cum; // seul le maximum compte : marche arrière et demi-tour sont neutres
    if (!race.closed) { // sprint : un seul passage, l'arrivée est la ligne finishIndex (progress est en échantillons depuis startIndex), pas d'événement 'lap'
      if (!car.finished && car.progress >= race.finishIndex - race.startIndex) {
        car.finished = true; car.finishTime = race.time; car.lapsDone = 1; car.lapTimes = [race.time]; car.bestLap = race.time;
        emit(race, { type: 'finish', id: car.id, time: race.time });
        if (car.human && race.humanFinishAt === null) race.humanFinishAt = race.time;
      }
      return;
    }
    while (!car.finished && car.progress >= (car.lapsDone + 1) * race.count) {
      car.lapsDone++;
      const lapTime = race.time - car.lapStart;
      car.lapStart = race.time;
      car.lapTimes.push(lapTime);
      const isBest = car.bestLap === null || lapTime < car.bestLap;
      if (isBest) car.bestLap = lapTime;
      car.lap = Math.min(race.laps, car.lapsDone + 1);
      emit(race, { type: 'lap', id: car.id, lap: car.lapsDone, lapTime, best: isBest });
      if (car.lapsDone >= race.laps) {
        car.finished = true; car.finishTime = race.time;
        emit(race, { type: 'finish', id: car.id, time: race.time });
        if (car.human && race.humanFinishAt === null) race.humanFinishAt = race.time;
      }
    }
  }

  // ---- Dégâts, épave, réapparition ----
  const canInteract = (car) => !car.wrecked && !car.finished;
  const isGhost = (race, car) => race.time < car.ghostUntil;

  // Rend true si les dégâts passent ; faux si ignorés ou absorbés par le bouclier (le bouclier annule aussi l'effet).
  function hurt(race, car, amount, source, by) {
    if (amount <= 0 || !canInteract(car) || isGhost(race, car)) return false;
    amount *= STYLES[car.style].toughness; // solidité du style : s'applique à toutes les sources (bords, voitures, mine, fusée, onde)
    if (car.shieldUntil > race.time) {
      car.shieldUntil = 0;
      emit(race, { type: 'shieldBlock', id: car.id });
      return false;
    }
    car.health = Math.max(0, car.health - amount);
    emit(race, { type: 'damage', id: car.id, amount, source, by });
    if (car.health <= 0) {
      car.wrecked = true; car.wreckUntil = race.time + WRECK_TIME; car.boostUntil = 0; car.padBoostUntil = 0;
      emit(race, { type: 'wrecked', id: car.id });
    }
    return true;
  }

  function respawn(race, car) {
    const p = pointAt(race, car.trackIndex); // trackIndex inchangé : tours et progression intacts
    car.x = p.x; car.z = p.z; car.heading = Math.atan2(p.tx, p.tz);
    car.speed = 0; car.lateralSpeed = 0; car.steer = 0;
    if (car.health <= 0) car.health = MAX_HEALTH; // un hors piste garde sa santé
    car.wrecked = false; car.offTrack = false; setOffRoad(race, car, false); car.ghostUntil = race.time + GHOST_TIME;
    locate(race, car);
    emit(race, { type: 'respawn', id: car.id });
  }

  // ---- Vitesse monde <-> (speed, lateralSpeed) ----
  function getV(car) {
    const s = Math.sin(car.heading), c = Math.cos(car.heading);
    return { x: car.speed * s + car.lateralSpeed * -c, z: car.speed * c + car.lateralSpeed * s };
  }
  function setV(car, vx, vz) {
    const s = Math.sin(car.heading), c = Math.cos(car.heading);
    car.speed = vx * s + vz * c; car.lateralSpeed = vx * -c + vz * s;
  }
  // Pivote le cap en gardant la vitesse monde : l'élan reste, la voiture glisse puis reprend (tête-à-queue).
  function rotateCar(car, dh) {
    const v = getV(car);
    car.heading += dh;
    setV(car, v.x, v.z);
  }

  // Replace dans la piste après un déplacement (choc, onde) : jamais dehors, vitesse sortante annulée.
  function confine(race, car) {
    locate(race, car);
    endWall(race, car);
    const limit = race.trackWidth / 2 - STYLES[car.style].half;
    if (Math.abs(car.lateral) <= limit || !wallAt(race, car.lateral, car.trackIndex)) return; // sans barrière, la voiture peut être poussée hors de la route
    const side = Math.sign(car.lateral), t = race.track.tangents[car.trackIndex];
    const ox = -t.z * side, oz = t.x * side, excess = Math.abs(car.lateral) - limit;
    car.x -= ox * excess; car.z -= oz * excess; car.lateral = side * limit;
    const v = getV(car), vn = v.x * ox + v.z * oz;
    if (vn > 0) setV(car, v.x - vn * ox, v.z - vn * oz);
  }

  // ---- Collisions voiture / voiture : capsule (segment de longueur 2·half le long du cap, rayon half) ----
  function closestParams(a, b) { // Ericson, segments a + s·ad et b + t·bd, s,t dans [0,1]
    const rx = a.x - b.x, rz = a.z - b.z;
    const A = a.dx * a.dx + a.dz * a.dz, E = b.dx * b.dx + b.dz * b.dz, F = b.dx * rx + b.dz * rz;
    const C = a.dx * rx + a.dz * rz, B = a.dx * b.dx + a.dz * b.dz, D = A * E - B * B;
    let s = D > 1e-9 ? clamp((B * F - C * E) / D, 0, 1) : 0, t = (B * s + F) / E;
    if (t < 0) { t = 0; s = clamp(-C / A, 0, 1); } else if (t > 1) { t = 1; s = clamp((B - C) / A, 0, 1); }
    return { s, t };
  }
  const capsule = (car) => {
    const h = STYLES[car.style].half, s = Math.sin(car.heading), c = Math.cos(car.heading);
    return { x: car.x - s * h, z: car.z - c * h, dx: 2 * s * h, dz: 2 * c * h, r: h };
  };

  // kinematic : b est un obstacle hors course (prédiction client, voir predictArcadeCar) : même choc, sans événement, dégâts ni confinement de b.
  function collide(race, a, b, kinematic = false) {
    const sa = STYLES[a.style], sb = STYLES[b.style];
    if (Math.hypot(a.x - b.x, a.z - b.z) > 2 * (sa.half + sb.half)) return;
    const A = capsule(a), B = capsule(b), { s, t } = closestParams(A, B);
    const pax = A.x + s * A.dx, paz = A.z + s * A.dz, pbx = B.x + t * B.dx, pbz = B.z + t * B.dz;
    let nx = pax - pbx, nz = paz - pbz, dist = Math.hypot(nx, nz);
    const reach = A.r + B.r;
    if (dist >= reach) return;
    if (dist < 1e-6) { nx = a.x - b.x; nz = a.z - b.z; dist = Math.hypot(nx, nz); if (dist < 1e-6) { nx = 1; nz = 0; dist = 1; } }
    nx /= dist; nz /= dist;
    const ma = sa.mass, mb = sb.mass, depth = reach - dist;
    a.x += nx * depth * mb / (ma + mb); a.z += nz * depth * mb / (ma + mb);
    b.x -= nx * depth * ma / (ma + mb); b.z -= nz * depth * ma / (ma + mb);
    const va = getV(a), vb = getV(b), approach = -((va.x - vb.x) * nx + (va.z - vb.z) * nz);
    if (approach > 0) {
      const j = (1 + CAR_RESTITUTION) * approach / (1 / ma + 1 / mb);
      const cx = pbx + nx * B.r, cz = pbz + nz * B.r;
      const spin = (car, dvx, dvz) => clamp(-((cx - car.x) * dvz - (cz - car.z) * dvx) * CAR_SPIN, -CAR_SPIN_MAX, CAR_SPIN_MAX);
      const dax = nx * j / ma, daz = nz * j / ma, dbx = -nx * j / mb, dbz = -nz * j / mb;
      setV(a, va.x + dax, va.z + daz); setV(b, vb.x + dbx, vb.z + dbz);
      const ha = spin(a, dax, daz), hb = spin(b, dbx, dbz);
      if (approach >= CAR_HIT_EVENT) { rotateCar(a, ha); rotateCar(b, hb); } // un frottement ne fait pas pivoter
      if (!kinematic && approach >= CAR_HIT_EVENT && (a.carCooldown <= 0 || b.carCooldown <= 0)) {
        a.carCooldown = b.carCooldown = CAR_HIT_COOLDOWN;
        emit(race, { type: 'carHit', a: a.id, b: b.id, intensity: approach });
      }
      if (!kinematic && approach > CAR_HIT_MIN) {
        const base = (approach - CAR_HIT_MIN) * CAR_HIT_DMG;
        hurt(race, a, base * clamp(2 * mb / (ma + mb), 0.5, 1.8), 'car', b.id);
        hurt(race, b, base * clamp(2 * ma / (ma + mb), 0.5, 1.8), 'car', a.id);
      }
    }
    confine(race, a);
    if (!kinematic) confine(race, b);
  }

  function collisions(race) {
    const cars = race.cars;
    for (let i = 0; i < cars.length; i++) {
      if (!canInteract(cars[i]) || isGhost(race, cars[i])) continue;
      for (let k = i + 1; k < cars.length; k++) {
        if (canInteract(cars[k]) && !isGhost(race, cars[k])) collide(race, cars[i], cars[k]);
      }
    }
  }

  // ---- Caisses et bonus ----
  function drawBonus(race, car) {
    const n = race.cars.length, rank = arcadeRanking(race).indexOf(car), f = n > 1 ? rank / (n - 1) : 0.5;
    const w = BONUSES.map((b) => BONUS_WEIGHTS[b][0] + (BONUS_WEIGHTS[b][1] - BONUS_WEIGHTS[b][0]) * f);
    let r = race.rand() * w.reduce((x, y) => x + y, 0);
    for (let i = 0; i < w.length; i++) { r -= w[i]; if (r < 0) return BONUSES[i]; }
    return BONUSES[BONUSES.length - 1];
  }

  function collectPickups(race) {
    for (const k of race.pickups) if (!k.active && race.time >= k.respawnAt) k.active = true;
    for (const car of race.cars) {
      if (!canInteract(car) || car.bonuses.length >= MAX_BONUSES || race.time < car.pickReadyAt) continue;
      const k = race.pickups.find((c) => c.active && Math.hypot(c.x - car.x, c.z - car.z) < PICKUP_RADIUS);
      if (!k) continue;
      k.active = false; k.respawnAt = race.time + PICKUP_RESPAWN;
      car.pickReadyAt = race.time + PICKUP_COOLDOWN;
      const bonus = drawBonus(race, car);
      car.bonuses.push(bonus);
      if (car.bot) car.bot.readyAt = Math.max(car.bot.readyAt, race.time + car.bot.delay * 0.5);
      emit(race, { type: 'pickup', id: car.id, bonus, crate: k.id });
    }
  }

  // Plaques : le centre de la voiture, dans le repère de la plaque, doit être dans son rectangle.
  function collectPads(race, cars = race.cars) {
    for (const car of cars) {
      if (!canInteract(car)) continue;
      for (const pad of race.boostPads) {
        if (race.time < (car.padReadyAt[pad.id] || 0)) continue;
        const ps = Math.sin(pad.heading), pc = Math.cos(pad.heading), dx = car.x - pad.x, dz = car.z - pad.z;
        if (Math.abs(dx * ps + dz * pc) > pad.length / 2 || Math.abs(dx * -pc + dz * ps) > pad.width / 2) continue;
        car.padBoostUntil = race.time + PAD_TIME;
        car.padReadyAt[pad.id] = race.time + PAD_RETRIGGER;
        emit(race, { type: 'boostPad', id: car.id, pad: pad.id });
      }
    }
  }

  // Distance de piste (m) de `from` à `c` dans le sens `dir` (+1 devant, -1 derrière) : positive si `c` est dans ce sens.
  const trackGap = (race, from, dir, c) => dir * idxDelta(race, from.trackIndex, c.trackIndex) * race.spacing;
  const isTarget = (race, c) => c && canInteract(c) && !isGhost(race, c);

  // Adversaire valide le plus proche dans la course, dans le sens `dir` de `from` (voiture ou fusée), à moins de `range` m de piste.
  function findTarget(race, from, dir, range, ownerId) {
    let best = null, bestGap = range;
    for (const c of race.cars) {
      if (c.id === ownerId || !isTarget(race, c)) continue;
      const gap = trackGap(race, from, dir, c);
      if (gap > 0 && gap <= bestGap) { best = c; bestGap = gap; }
    }
    return best;
  }

  function useBonus(race, car, back) {
    const bonus = car.bonuses.shift(), st = STYLES[car.style];
    emit(race, { type: 'bonusUsed', id: car.id, bonus, back });
    const s = Math.sin(car.heading), c = Math.cos(car.heading);
    if (bonus === 'nitro') {
      car.boostUntil = race.time + NITRO_TIME;
      emit(race, { type: 'boost', id: car.id });
    } else if (bonus === 'bouclier') {
      car.shieldUntil = race.time + SHIELD_TIME;
    } else if (bonus === 'reparation') {
      car.health = Math.min(MAX_HEALTH, car.health + REPAIR_AMOUNT);
    } else if (bonus === 'mine') { // toujours derrière : c'est son usage
      const d = 2 * st.half + 2;
      race.mines.push({ id: race.nextId++, x: car.x - s * d, z: car.z - c * d, owner: car.id, armedAt: race.time + MINE_ARM, expiresAt: race.time + MINE_LIFE });
    } else if (bonus === 'fusee') {
      const d = 2 * st.half + 1.5, dir = back ? -1 : 1, target = findTarget(race, car, dir, back ? ROCKET_RANGE_BACK : ROCKET_RANGE_FRONT, car.id);
      const p = {
        id: race.nextId++, kind: 'fusee', x: car.x + dir * s * d, z: car.z + dir * c * d, heading: back ? car.heading + Math.PI : car.heading, speed: ROCKET_SPEED,
        owner: car.id, target: target ? target.id : null, born: race.time, expiresAt: race.time + ROCKET_LIFE, trackIndex: car.trackIndex, dir,
      };
      race.projectiles.push(p);
      emit(race, { type: 'rocketLock', id: p.id, owner: p.owner, target: p.target });
    } else if (bonus === 'onde') {
      emit(race, { type: 'shockwave', id: car.id, x: car.x, z: car.z, radius: SHOCK_RADIUS });
      for (const o of race.cars) {
        if (o === car || !canInteract(o)) continue;
        const dx = o.x - car.x, dz = o.z - car.z, d = Math.hypot(dx, dz);
        if (d > SHOCK_RADIUS || !hurt(race, o, SHOCK_DAMAGE, 'onde', car.id)) continue;
        const ux = d > 1e-6 ? dx / d : -c, uz = d > 1e-6 ? dz / d : s; // pile sur le lanceur : vers sa droite
        const push = SHOCK_PUSH * (1 - 0.5 * d / SHOCK_RADIUS) / Math.sqrt(STYLES[o.style].mass), v = getV(o);
        setV(o, v.x + ux * push, v.z + uz * push);
        o.hitAt = race.time; o.hitKind = 'onde';
        confine(race, o);
      }
    }
  }

  function updateMines(race) {
    race.mines = race.mines.filter((m) => {
      if (race.time >= m.expiresAt) return false;
      if (race.time < m.armedAt) return true;
      const car = race.cars.find((c) => canInteract(c) && !isGhost(race, c) && Math.hypot(c.x - m.x, c.z - m.z) < MINE_RADIUS);
      if (!car) return true;
      const blocked = !hurt(race, car, MINE_DAMAGE, 'mine', m.owner);
      if (!blocked) {
        const v = getV(car);
        setV(car, v.x * MINE_SLOW, v.z * MINE_SLOW);
        rotateCar(car, (race.rand() < 0.5 ? -1 : 1) * MINE_SPIN);
        car.hitAt = race.time; car.hitKind = 'mine';
      }
      emit(race, { type: 'mineHit', id: car.id, owner: m.owner, x: m.x, z: m.z, blocked });
      return false;
    });
  }

  // Fusée : suit la piste (point de la ligne de course en avant) et fonce droit sur sa cible quand elle est proche et visible.
  // Cible invalide (épave, fantôme, arrivée, hors piste) ou dépassée : réacquisition dans le même sens, sinon tout droit.
  function updateProjectiles(race) {
    const alive = [];
    for (const p of race.projectiles) {
      if (race.time >= p.expiresAt) continue;
      let target = p.target === null ? null : race.cars.find((c) => c.id === p.target);
      if (!isTarget(race, target) || trackGap(race, p, p.dir, target) < -ROCKET_HIT) {
        target = findTarget(race, p, p.dir, p.dir > 0 ? ROCKET_RANGE_FRONT : ROCKET_RANGE_BACK, p.owner);
        if ((target ? target.id : null) !== p.target) {
          p.target = target ? target.id : null;
          emit(race, { type: 'rocketLock', id: p.id, owner: p.owner, target: p.target });
        }
      }
      let direct = false;
      if (target) {
        const dx = target.x - p.x, dz = target.z - p.z, d = Math.hypot(dx, dz) || 1;
        const sees = Math.abs(trackGap(race, p, p.dir, target)) <= ROCKET_SIGHT[0] * d + ROCKET_SIGHT[1];
        direct = sees && (d < ROCKET_DIRECT || (dx * Math.sin(p.heading) + dz * Math.cos(p.heading)) / d >= ROCKET_AXIS);
      }
      let ax, az;
      if (direct) { ax = target.x; az = target.z; } else {
        const q = pointAt(race, p.trackIndex + p.dir * ROCKET_LOOK / race.spacing), lat = target ? target.lateral : 0;
        ax = q.x + -q.tz * lat; az = q.z + q.tx * lat;
      }
      const turn = (direct ? ROCKET_TURN_LOCK : ROCKET_TURN) * STEP;
      p.heading += clamp(wrapAngle(Math.atan2(ax - p.x, az - p.z) - p.heading), -turn, turn);
      p.x += Math.sin(p.heading) * p.speed * STEP; p.z += Math.cos(p.heading) * p.speed * STEP;
      locate(race, p);
      if (Math.abs(p.lateral) > race.trackWidth / 2) {
        if (wallAt(race, p.lateral, p.trackIndex)) { // barrière : explosion sans dégât
          emit(race, { type: 'projectileHit', id: null, owner: p.owner, kind: p.kind, projectile: p.id, x: p.x, z: p.z, blocked: true, wall: true });
          continue;
        }
        if (Math.abs(p.lateral) > race.trackWidth / 2 + SHOULDER) continue; // éteinte loin de la piste
      }
      const victim = race.cars.find((c) => c.id !== p.owner && canInteract(c) && !isGhost(race, c)
        && Math.hypot(c.x - p.x, c.z - p.z) < ROCKET_HIT + STYLES[c.style].half);
      if (!victim) { alive.push(p); continue; }
      const blocked = !hurt(race, victim, ROCKET_DAMAGE, p.kind, p.owner);
      if (!blocked) {
        const v = getV(victim);
        setV(victim, v.x * ROCKET_SLOW, v.z * ROCKET_SLOW);
        victim.hitAt = race.time; victim.hitKind = p.kind;
      }
      emit(race, { type: 'projectileHit', id: victim.id, owner: p.owner, kind: p.kind, projectile: p.id, x: p.x, z: p.z, blocked });
    }
    race.projectiles = alive;
  }

  // ---- Boucle ----
  function respawnDue(race) {
    for (const car of race.cars) if (car.wrecked && race.time >= car.wreckUntil) respawn(race, car);
  }

  // Horloge de course : avance d'un pas, déclenche le départ.
  function tickClock(race) {
    race.clock += STEP;
    if (!race.started && race.clock >= COUNTDOWN) { race.started = true; emit(race, { type: 'go' }); }
    race.countdown = Math.max(0, COUNTDOWN - race.clock);
    race.time = race.started ? race.clock - COUNTDOWN : 0;
  }

  // Entrée appliquée à une voiture pour ce pas (partagée par la course et la prédiction).
  function carInput(race, car, inputs) {
    if (!race.started) return idle();
    // épave : freine à fond, sans jamais passer en marche arrière (le frein seul reculerait à REVERSE_MAX)
    if (car.wrecked) return { throttle: car.speed < 0 ? 1 : 0, brake: car.speed > 0 ? 1 : 0, steer: 0, handbrake: false };
    if (car.finished) return { throttle: 0, brake: car.speed > 1 ? 1 : 0, steer: 0, handbrake: false };
    return car.bot ? botInput(race, car) : (inputs && inputs[car.id]) || idle();
  }

  // Contresens avec hystérésis (course et prédiction). Le sens de marche est celui de la vitesse : en marche arrière, il est inversé.
  // Recul : position le long de la piste (indices dépliés, indépendante de trackProgress) comparée à son maximum récent,
  // remis à la position courante à la levée de l'alerte.
  function updateWrongWay(race, car) {
    const w = car.ww;
    const d = idxDelta(race, w.last, car.trackIndex);
    w.last = car.trackIndex; w.pos += d; w.peak = Math.max(w.peak, w.pos);
    const set = (on) => { if (car.wrongWay !== on) { car.wrongWay = on; emit(race, { type: 'wrongWay', id: car.id, on }); } };
    if (!race.started || car.wrecked || car.finished) { w.bad = w.good = 0; w.peak = w.pos; set(false); return; }
    const t = race.track.tangents[car.trackIndex];
    const dot = (Math.sin(car.heading) * t.x + Math.cos(car.heading) * t.z) * (car.speed < -WW_SPEED ? -1 : 1);
    const hdgBad = Math.abs(car.speed) > WW_SPEED && dot < WW_DOT_ON;
    w.bad = hdgBad ? w.bad + STEP : Math.max(0, w.bad - STEP);
    if (!car.wrongWay) {
      if (w.bad >= WW_ON_TIME || (w.peak - w.pos) * race.spacing > WW_BACK) { w.good = 0; set(true); }
      return;
    }
    w.good = dot > WW_DOT_OFF ? w.good + STEP : 0;
    if (w.good >= WW_OFF_TIME) { w.bad = w.good = 0; w.peak = w.pos; set(false); }
  }

  // Pose de rendu : interpolée entre la pose d'avant le dernier pas (px…) et la pose courante ; cap par le plus court chemin (rheading reste proche de heading, sans être replié).
  function setRenderPose(race, cars) {
    const alpha = race.over ? 1 : Math.min(race.acc / STEP, 0.999999);
    race.alpha = alpha;
    const a = race.started ? alpha : 1;
    for (const c of cars) {
      c.rx = c.px + (c.x - c.px) * a; c.rz = c.pz + (c.z - c.pz) * a;
      c.rheading = c.heading - wrapAngle(c.heading - c.pheading) * (1 - a); // numériquement proche de heading : pas de saut de 2π pour le rendu
    }
  }

  function substep(race, inputs) {
    tickClock(race);
    respawnDue(race);
    for (const car of race.cars) {
      car.wallCooldown = Math.max(0, car.wallCooldown - STEP);
      car.carCooldown = Math.max(0, car.carCooldown - STEP);
      car.px = car.x; car.pz = car.z; car.pheading = car.heading; // après respawnDue : pas d'interpolation à travers une réapparition
      const input = carInput(race, car, inputs);
      car.lastInput = input;
      integrate(race, car, input);
      checkOffTrack(race, car);
      // Actions de bonus : front montant détecté dans stepArcade pour les humains, impulsion unique pour les bots.
      const act = car.bot ? input : { fire: car.pending.fire, fireBack: car.pending.back, swap: car.pending.swap };
      car.pending.fire = car.pending.swap = false;
      if (race.started && canInteract(car)) {
        if (act.swap && car.bonuses.length === 2) car.bonuses.reverse();
        if (act.fire && car.bonuses.length) useBonus(race, car, !!act.fireBack);
      }
    }
    if (race.started) {
      collisions(race);
      collectPickups(race);
      collectPads(race);
      updateMines(race);
      updateProjectiles(race);
    }
    for (const car of race.cars) { trackProgress(race, car); updateWrongWay(race, car); }
    const done = race.cars.every((c) => c.finished)
      || (race.humanFinishAt !== null && race.time - race.humanFinishAt >= BOT_GRACE);
    if (done) { race.over = true; emit(race, { type: 'over' }); }
  }

  // inputs : { [idVoiture]: {throttle, brake, steer, handbrake, fire?, fireBack?, swap?} } pour les humains (les bots se pilotent seuls).
  // fire / swap : front montant géré ici (maintenir ne tire qu'une fois). fireBack est lu au moment du front de fire.
  // fireEdge / swapEdge (booleens) : front injecté explicitement pour cet appel, sans passer par le niveau (serveur : un par appui compté).
  // race.events est vidé puis rempli : { type: 'go' | 'wallHit' | 'lap' | 'finish' | 'over'
  //   | 'carHit' {a,b,intensity} | 'damage' {id,amount,source,by} | 'wrecked' {id} | 'respawn' {id}
  //   | 'pickup' {id,bonus,crate} | 'bonusUsed' {id,bonus,back} | 'projectileHit' {id,owner,kind,projectile,x,z,blocked} (id null + wall: true = barrière, sans dégât)
  //   | 'rocketLock' {id: projectile, owner, target: id|null} (au tir et à chaque changement de cible)
  //   | 'mineHit' {id,owner,x,z,blocked} | 'shockwave' {id,x,z,radius} | 'shieldBlock' {id} | 'boost' {id} | 'boostPad' {id,pad} | 'wrongWay' {id,on} | 'offRoad' {id,on} | 'offTrack' {id}, time, ... }.
  function stepArcade(race, inputs, dt) {
    race.events = [];
    if (race.over) return race;
    for (const car of race.cars) {
      const inp = (!car.bot && inputs && inputs[car.id]) || {};
      if ((inp.fire && !car.fireHeld) || inp.fireEdge) { car.pending.fire = true; car.pending.back = !!inp.fireBack; }
      if ((inp.swap && !car.swapHeld) || inp.swapEdge) car.pending.swap = true;
      car.fireHeld = !!inp.fire; car.swapHeld = !!inp.swap;
    }
    race.acc += clamp(dt, 0, MAX_FRAME);
    while (race.acc >= STEP && !race.over) { race.acc -= STEP; substep(race, inputs); }
    setRenderPose(race, race.cars);
    return race;
  }

  // ---- Prédiction client : UNE voiture, sans bonus ni tours ----
  // Mêmes pas fixes, même horloge, même physique et mêmes plaques que stepArcade (trajectoire identique pour une voiture seule sans bonus).
  // Fait avancer race.clock / race.time de dt : à n'employer que sur la course de prédiction. Les événements émis (bords, plaques) sont jetés.
  // others (facultatif) : les autres voitures au temps de la prédiction, { id, style, x, z, heading, speed, lateralSpeed, wrecked, finished, ghostUntil } ;
  // obstacles cinématiques avancés à leur vitesse à chaque pas, que ma voiture heurte comme au serveur (repoussés, mais ni dégâts ni événement).
  function predictArcadeCar(race, id, input, dt, others = []) {
    const car = race.cars.find((c) => c.id === id);
    if (!car || race.over) return car;
    const kept = race.events;
    race.events = [];
    race.acc += clamp(dt, 0, MAX_FRAME);
    while (race.acc >= STEP) {
      race.acc -= STEP;
      tickClock(race);
      if (car.wrecked && race.time >= car.wreckUntil) respawn(race, car);
      car.wallCooldown = Math.max(0, car.wallCooldown - STEP);
      car.px = car.x; car.pz = car.z; car.pheading = car.heading;
      car.lastInput = carInput(race, car, { [id]: input });
      integrate(race, car, car.lastInput);
      checkOffTrack(race, car); // même décision que le serveur (déterministe pour une voiture seule) ; l'état serveur fait foi au prochain instantané
      for (const other of others) {
        const v = getV(other);
        other.x += v.x * STEP; other.z += v.z * STEP;
        if (race.started && canInteract(car) && !isGhost(race, car) && canInteract(other) && !isGhost(race, other)) collide(race, car, other, true);
      }
      if (race.started) collectPads(race, [car]);
      updateWrongWay(race, car);
    }
    setRenderPose(race, [car]);
    race.events = kept;
    return car;
  }

  // ---- Instantanés (serveur -> client) ----
  const round = (v, digits) => { const k = 10 ** digits; return Math.round(v * k) / k; };

  // Etat sérialisable compact (JSON) de la course : temps en ms, positions au cm. `events` : ceux à joindre (défaut : race.events du dernier appel).
  function snapshotArcade(race, events = race.events) {
    const padReady = (car) => Object.fromEntries(Object.entries(car.padReadyAt).filter(([, t]) => t > race.time).map(([k, t]) => [k, round(t, 3)]));
    return {
      time: round(race.time, 3), countdown: round(race.countdown, 3), started: race.started, over: race.over,
      humanFinishAt: race.humanFinishAt === null ? null : round(race.humanFinishAt, 3),
      cars: race.cars.map((c) => ({
        id: c.id, x: round(c.x, 2), z: round(c.z, 2), heading: round(c.heading, 3), speed: round(c.speed, 2), lateralSpeed: round(c.lateralSpeed, 2),
        steer: round(c.steer, 3), trackIndex: c.trackIndex, health: round(c.health, 1), wrecked: c.wrecked, wreckUntil: round(c.wreckUntil, 3),
        offRoad: c.offRoad, offTrack: c.offTrack, offTime: round(c.offTime, 3), offTracks: c.offTracks,
        ghostUntil: round(c.ghostUntil, 3), boostUntil: round(c.boostUntil, 3), padBoostUntil: round(c.padBoostUntil, 3), padReadyAt: padReady(c),
        shieldUntil: round(c.shieldUntil, 3), hitAt: Number.isFinite(c.hitAt) ? round(c.hitAt, 3) : null, hitKind: c.hitKind,
        lap: c.lap, lapsDone: c.lapsDone, progress: round(c.progress, 2), bestLap: c.bestLap === null ? null : round(c.bestLap, 3),
        wrongWay: c.wrongWay, lapTimes: c.lapTimes.map((t) => round(t, 3)), finished: c.finished, finishTime: round(c.finishTime, 3), bonuses: [...c.bonuses],
      })),
      pickups: race.pickups.map((k) => (k.active ? 1 : 0)),
      mines: race.mines.map((m) => ({ id: m.id, x: round(m.x, 2), z: round(m.z, 2), owner: m.owner, armedAt: round(m.armedAt, 3), expiresAt: round(m.expiresAt, 3) })),
      projectiles: race.projectiles.map((p) => ({ id: p.id, kind: p.kind, x: round(p.x, 2), z: round(p.z, 2), heading: round(p.heading, 3), owner: p.owner, target: p.target, speed: p.speed, born: round(p.born, 3) })),
      events: events.map((e) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, typeof v === 'number' ? round(v, 3) : v]))),
    };
  }

  // Met à jour une course locale (créée avec la même piste et les mêmes pilotes) depuis un instantané ; renvoie la course.
  // Les voitures absentes de l'instantané (joueur parti) sont retirées ; celles que la course locale ne connaît pas sont ignorées.
  // race.events devient la liste d'événements de l'instantané. Course « miroir » : rendu seul (respawnAt des caisses, trajectoires des
  // fusées, compteurs de front ne sont pas reconstitués).
  function applyArcadeSnapshot(race, snap) {
    race.time = snap.time; race.countdown = snap.countdown; race.started = snap.started; race.over = snap.over;
    race.humanFinishAt = snap.humanFinishAt;
    race.clock = snap.started ? snap.time + COUNTDOWN : COUNTDOWN - snap.countdown;
    const present = new Set(snap.cars.map((c) => c.id));
    race.cars = race.cars.filter((c) => present.has(c.id));
    for (const { id, hitAt, ...state } of snap.cars) {
      const car = race.cars.find((c) => c.id === id);
      if (!car) continue;
      Object.assign(car, state, { hitAt: hitAt === null ? -Infinity : hitAt });
      car.cum = car.progress; car.prevIndex = car.trackIndex;
      locate(race, car);
      car.px = car.rx = car.x; car.pz = car.rz = car.z; car.pheading = car.rheading = car.heading; // saut : pas d'interpolation
    }
    race.pickups.forEach((k, i) => { k.active = Boolean(snap.pickups[i]); });
    race.mines = snap.mines.map((m) => ({ ...m }));
    race.projectiles = snap.projectiles.map((p) => ({ ...p }));
    race.events = snap.events.map((e) => ({ ...e }));
    return race;
  }

  function arcadeRanking(race) {
    const order = new Map(race.cars.map((c, i) => [c, i]));
    return [...race.cars].sort((a, b) => (a.finished !== b.finished ? (a.finished ? -1 : 1)
      : a.finished ? a.finishTime - b.finishTime || order.get(a) - order.get(b)
        : b.progress - a.progress || order.get(a) - order.get(b)));
  }

  // ---- Fiche et notes d'un véhicule (affichage) ----
  const KMH = 3.6;
  // Temps (s) pour atteindre la vitesse cible (m/s) depuis l'arrêt, calculé avec la même courbe d'accélération que la physique.
  function timeTo(st, target) {
    let v = 0, t = 0;
    while (v < target && t < 60) { v += accelAt(st, v) * STEP; t += STEP; }
    return t;
  }
  // Valeurs brutes d'un style (inconnu : rallye).
  function vehicleProfile(style) {
    const key = STYLES[style] ? style : DEFAULT_STYLE, st = STYLES[key];
    return { style: key, top: st.top * KMH, zeroTo50: timeTo(st, 50 / KMH), zeroTo100: timeTo(st, 100 / KMH), yaw: st.yaw, grip: st.grip, mass: st.mass, toughness: st.toughness, half: st.half };
  }
  // Notes 1 à 5 par pas de 0,5, relatives à la rallye (3 partout) : note = 3 + k × écart relatif à la rallye, bornée.
  // k par axe : l'extrême de l'axe touche 1 ou 5 sans écraser les autres. Chaque écart est un gain relatif (0 = comme la rallye).
  //  - accélération : le départ compte pour 0,7 (0-50), la fin pour 0,3 (0-100) ;
  //  - maniabilité : lacet effectif (celui des bots : lacet × √adhérence × masse^-0,3, la même fonction `agility` que la physique) ;
  //  - solidité : masse / toughness, en logarithme (facteur 30 entre extrêmes).
  const RATED = {
    vitesse: [20, (p, r) => p.top / r.top - 1],
    acceleration: [20, (p, r) => 0.7 * (r.zeroTo50 / p.zeroTo50 - 1) + 0.3 * (r.zeroTo100 / p.zeroTo100 - 1)],
    maniabilite: [14, (p, r) => agility(p) / agility(r) - 1],
    solidite: [1.3, (p, r) => Math.log(p.mass / p.toughness) - Math.log(r.mass / r.toughness)],
  };
  function vehicleRatings(style) {
    const me = vehicleProfile(style), ref = vehicleProfile(DEFAULT_STYLE), out = {};
    for (const [name, [k, gap]] of Object.entries(RATED)) out[name] = clamp(Math.round((3 + k * gap(me, ref)) * 2) / 2, 1, 5);
    return out;
  }

  return {
    vehicleProfile, vehicleRatings,
    createArcadeRace, stepArcade, predictArcadeCar, snapshotArcade, applyArcadeSnapshot, arcadeRanking, arcadeInputFromKeys, STYLES, DIFFICULTIES, STEP, COUNTDOWN, BOT_GRACE,
    BONUSES, MAX_BONUSES, MAX_HEALTH, NITRO_TOP, WRECK_TIME, GHOST_TIME, SHOULDER, OFFTRACK_TIME, OFFROAD_TOP, OFFROAD_GRIP, PICKUP_RESPAWN, SHOCK_RADIUS,
    BOOST_PADS_PER_LAP, PAD_TIME, PAD_TOP, PAD_RETRIGGER, PAD_WIDTH, PAD_LENGTH,
  };
})();

if (typeof module !== 'undefined') module.exports = arcade;
