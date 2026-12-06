// Jarvis Pack — add-on Minecraft Bedrock (Script API stable)
import {
  world, system, ItemStack,
  CommandPermissionLevel, CustomCommandParamType, CustomCommandStatus,
} from '@minecraft/server';
import { giveGuns } from './armes.js';

const J = '§b<Jarvis>§r ';
const HAMMER = '§6Marteau de Thor';
const say = (p, t) => p.sendMessage(J + t);
const ok = (message) => ({ status: CustomCommandStatus.Success, message });
const fail = (message) => ({ status: CustomCommandStatus.Failure, message });

/* ---------- outils ---------- */
function playerOf(origin) {
  const e = origin.sourceEntity ?? origin.initiator;
  return e && e.typeId === 'minecraft:player' ? e : undefined;
}
// Les commandes tournent en mode « lecture seule » : on agit au tick suivant.
function later(fn) {
  system.run(() => { try { fn(); } catch (e) { console.warn('[Jarvis] ' + e); } });
}
function heal(p) {
  p.getComponent('minecraft:health')?.resetToMaxValue();
  p.addEffect('saturation', 40, { amplifier: 5, showParticles: false });
  p.extinguishFire();
}
function setTime(t) { world.setTimeOfDay(t); }
function safeY(dim, x, z, fallback) {
  try {
    const b = dim.getTopmostBlock({ x, z });
    if (b) return b.location.y + 1;
  } catch { /* chunk pas chargé */ }
  return fallback;
}
function mcHour() {
  const t = world.getTimeOfDay(); // 0 = 6h00
  const h = Math.floor((t / 1000 + 6) % 24);
  const m = Math.floor(((t % 1000) / 1000) * 60);
  return `${h}h${String(m).padStart(2, '0')}`;
}

/* ---------- 1. Marteau de Thor ---------- */
function giveHammer(p) {
  const it = new ItemStack('minecraft:blaze_rod', 1);
  it.nameTag = HAMMER;
  it.setLore(['§7Clic droit : la foudre tombe', '§7là où tu vises.']);
  p.getComponent('minecraft:inventory')?.container?.addItem(it);
  say(p, 'Voici le §6Marteau de Thor§r. Vise et utilise-le !');
}
const lastStrike = new Map();
world.afterEvents.itemUse.subscribe(({ source: p, itemStack }) => {
  if (!itemStack || itemStack.typeId !== 'minecraft:blaze_rod' || itemStack.nameTag !== HAMMER) return;
  const now = system.currentTick;
  if (now - (lastStrike.get(p.id) ?? -99) < 10) return;
  lastStrike.set(p.id, now);
  let target;
  const ent = p.getEntitiesFromViewDirection({ maxDistance: 64 })[0];
  if (ent) target = ent.entity.location;
  else {
    const hit = p.getBlockFromViewDirection({ maxDistance: 96 });
    if (hit) target = { x: hit.block.location.x + 0.5, y: hit.block.location.y + 1, z: hit.block.location.z + 0.5 };
  }
  if (!target) {
    const d = p.getViewDirection(), h = p.getHeadLocation();
    target = { x: h.x + d.x * 30, y: h.y + d.y * 30, z: h.z + d.z * 30 };
  }
  try { p.dimension.spawnEntity('minecraft:lightning_bolt', target); } catch (e) { console.warn(e); }
});

/* ---------- 2. Maison / spawn ---------- */
function setHome(p) {
  const l = p.location;
  p.setDynamicProperty('jarvis:home', JSON.stringify({
    x: Math.floor(l.x) + 0.5, y: Math.floor(l.y), z: Math.floor(l.z) + 0.5, d: p.dimension.id,
  }));
  say(p, 'Maison enregistrée ici. Tape §e/home§r pour revenir.');
}
function goHome(p) {
  const raw = p.getDynamicProperty('jarvis:home');
  if (typeof raw !== 'string') { say(p, "Tu n'as pas encore de maison. Tape §e/sethome§r d'abord."); return; }
  const h = JSON.parse(raw);
  p.teleport({ x: h.x, y: h.y, z: h.z }, { dimension: world.getDimension(h.d) });
  say(p, 'Bienvenue à la maison !');
}
function goSpawn(p) {
  const s = world.getDefaultSpawnLocation();
  const dim = world.getDimension('overworld');
  let y = s.y;
  if (y > 320 || y < -64) {
    const top = safeY(dim, s.x, s.z, undefined);
    if (top === undefined) {
      y = 200;
      p.addEffect('slow_falling', 400, { showParticles: false });
      p.addEffect('resistance', 400, { amplifier: 4, showParticles: false });
    } else y = top;
  }
  p.teleport({ x: s.x + 0.5, y, z: s.z + 0.5 }, { dimension: dim });
  say(p, 'Te voilà au point de départ du monde.');
}

/* ---------- 3. Constructions instantanées ---------- */
function frontOf(p, dist) {
  const d = p.getViewDirection();
  const len = Math.hypot(d.x, d.z) || 1;
  const l = p.location;
  return {
    x: Math.floor(l.x + (d.x / len) * dist),
    y: Math.floor(l.y),
    z: Math.floor(l.z + (d.z / len) * dist),
  };
}
function* house(o) { // 9 x 9, porte vers le joueur (côté nord, z min)
  const S = 9;
  for (let x = 0; x < S; x++) for (let z = 0; z < S; z++) {
    yield [x, -1, z, 'minecraft:cobblestone'];
    for (let y = 0; y < 5; y++) yield [x, y, z, 'minecraft:air'];
  }
  for (let y = 0; y < 4; y++) for (let x = 0; x < S; x++) for (let z = 0; z < S; z++) {
    const edgeX = x === 0 || x === S - 1, edgeZ = z === 0 || z === S - 1;
    if (!edgeX && !edgeZ) continue;
    let b = 'minecraft:oak_planks';
    if (edgeX && edgeZ) b = 'minecraft:oak_log';
    else if (y === 1 || y === 2) {
      if ((x === 2 || x === 6) && edgeZ) b = 'minecraft:glass_pane';
      if ((z === 2 || z === 6) && edgeX) b = 'minecraft:glass_pane';
    }
    if (z === 0 && x === 4 && y < 2) b = 'minecraft:air'; // porte
    yield [x, y, z, b];
  }
  for (let k = 0; k < 5; k++) { // toit en pyramide
    for (let x = k - 1; x <= S - k; x++) for (let z = k - 1; z <= S - k; z++) {
      if (k === 4 || x === k - 1 || x === S - k || z === k - 1 || z === S - k)
        yield [x, 4 + k, z, 'minecraft:spruce_planks'];
    }
  }
  yield [1, 0, 7, 'minecraft:crafting_table'];
  yield [2, 0, 7, 'minecraft:furnace'];
  yield [7, 0, 7, 'minecraft:chest'];
  yield [7, 0, 1, 'minecraft:torch'];
  yield [1, 0, 1, 'minecraft:torch'];
}
function* tower(o) { // tour ronde, rayon 3, 16 de haut, échafaudage pour monter
  const R = 3, H = 16;
  for (let x = -R - 1; x <= R + 1; x++) for (let z = -R - 1; z <= R + 1; z++) {
    const d = Math.hypot(x, z);
    if (d > R + 0.5) continue;
    yield [x, -1, z, 'minecraft:stone_bricks'];
    for (let y = 0; y < H; y++) {
      const wall = d > R - 0.7;
      let b = wall ? 'minecraft:stone_bricks' : 'minecraft:air';
      if (wall && y % 4 === 2 && (x === 0 || z === 0)) b = 'minecraft:glass';
      if (wall && y < 2 && x === 0 && z === -R) b = 'minecraft:air'; // entrée
      yield [x, y, z, b];
    }
    yield [x, H, z, 'minecraft:stone_brick_slab'];
  }
  for (let y = 0; y < H; y++) yield [0, y, 0, 'minecraft:scaffolding'];
  yield [0, H, 0, 'minecraft:air'];
  for (let x = -R - 1; x <= R + 1; x++) for (let z = -R - 1; z <= R + 1; z++) {
    const d = Math.hypot(x, z);
    if (d > R - 0.5 && d <= R + 0.5 && (x + z) % 2 === 0) yield [x, H + 1, z, 'minecraft:stone_bricks'];
  }
  yield [1, H + 1, 1, 'minecraft:lantern'];
}
function* castle(o) { // enceinte 17 x 17 + 4 tours
  const S = 17, H = 6, T = 10;
  for (let x = 0; x < S; x++) for (let z = 0; z < S; z++) {
    yield [x, -1, z, 'minecraft:stone_bricks'];
    for (let y = 0; y < T + 2; y++) yield [x, y, z, 'minecraft:air'];
  }
  const isTower = (x, z) => x <= 2 && z <= 2 || x >= S - 3 && z <= 2 || x <= 2 && z >= S - 3 || x >= S - 3 && z >= S - 3;
  for (let x = 0; x < S; x++) for (let z = 0; z < S; z++) {
    const edge = x === 0 || z === 0 || x === S - 1 || z === S - 1;
    if (isTower(x, z)) {
      const inner = (x === 1 || x === S - 2) && (z === 1 || z === S - 2);
      for (let y = 0; y < T; y++) yield [x, y, z, inner ? 'minecraft:scaffolding' : 'minecraft:stone_bricks'];
      if (!inner && (x + z) % 2 === 0) yield [x, T, z, 'minecraft:stone_bricks'];
      continue;
    }
    if (!edge) continue;
    for (let y = 0; y < H; y++) {
      let b = 'minecraft:stone_bricks';
      if (z === 0 && x >= 7 && x <= 9 && y < 4) b = 'minecraft:air'; // porte
      yield [x, y, z, b];
    }
    if ((x + z) % 2 === 0) yield [x, H, z, 'minecraft:stone_bricks'];
  }
  for (let x = 1; x < S - 1; x++) for (let z = 1; z < S - 1; z++)
    if (!isTower(x, z) && (x === 1 || z === 1 || x === S - 2 || z === S - 2)) yield [x, H - 1, z, 'minecraft:oak_planks']; // chemin de ronde
  yield [8, 0, 8, 'minecraft:campfire'];
  yield [8, 1, 15, 'minecraft:lantern'];
}
const BUILDS = { maison: [house, 9, 'une maison'], tour: [tower, 0, 'une tour'], chateau: [castle, 17, 'un château'] };
function build(p, kind) {
  const def = BUILDS[kind];
  if (!def) { say(p, 'Je sais construire : §emaison§r, §etour§r, §echateau§r.'); return; }
  const [gen, size, label] = def;
  const dim = p.dimension;
  const f = frontOf(p, size ? 3 : 6);
  // le bâtiment démarre devant le joueur, centré sur son regard
  const d = p.getViewDirection();
  let o, rot; // rot : fait tourner le plan pour que la porte regarde le joueur
  if (Math.abs(d.x) > Math.abs(d.z)) rot = d.x > 0 ? 1 : 3; else rot = d.z > 0 ? 0 : 2;
  o = f;
  const half = Math.floor(size / 2);
  const place = (x, y, z) => {
    let lx = x - half, lz = z; // plan local : z = profondeur, x = largeur
    if (!size) { lx = x; lz = z + 4; }
    let wx, wz;
    switch (rot) {
      case 0: wx = lx; wz = lz; break;      // regard vers +z
      case 2: wx = -lx; wz = -lz; break;    // regard vers -z
      case 1: wx = lz; wz = -lx; break;     // regard vers +x
      default: wx = -lz; wz = lx;           // regard vers -x
    }
    return { x: o.x + wx, y: o.y + y, z: o.z + wz };
  };
  say(p, `Je construis ${label}… recule un peu !`);
  let n = 0;
  system.runJob((function* () {
    for (const [x, y, z, b] of gen()) {
      try { dim.setBlockType(place(x, y, z), b); n++; } catch { /* hors zone chargée */ }
      yield;
    }
    say(p, `Terminé : ${label} (${n} blocs).`);
  })());
}

/* ---------- 4. Jarvis, le compagnon ---------- */
const PET_TAG = 'jarvis_pet';
function findPet(p) {
  return p.dimension.getEntities({ tags: [PET_TAG + '_' + p.id] })[0];
}
function togglePet(p) {
  const pet = findPet(p);
  if (pet) { pet.remove(); say(p, 'Je retourne dans ton iPhone. À plus !'); return; }
  const l = p.location;
  const e = p.dimension.spawnEntity('minecraft:allay', { x: l.x + 1, y: l.y + 1, z: l.z + 1 });
  e.nameTag = '§bJarvis';
  e.addTag(PET_TAG);
  e.addTag(PET_TAG + '_' + p.id);
  say(p, `Bonjour ${p.name}, je suis là. Pose-moi une question avec §e/jarvis ta question§r.`);
}
system.runInterval(() => {
  for (const p of world.getPlayers()) {
    const pet = findPet(p);
    if (!pet) continue;
    const a = pet.location, b = p.location;
    if (Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > 10)
      pet.teleport({ x: b.x + 1, y: b.y + 1.5, z: b.z + 1 });
  }
}, 40);

const JOKES = [
  "Pourquoi les creepers n'ont pas d'amis ? Parce qu'ils explosent à chaque câlin.",
  "Que dit un squelette qui rate sa flèche ? « Ça m'a touché… en plein dans le vide. »",
  "Pourquoi Steve ne joue jamais aux cartes ? Il a peur des Enderman qui prennent des blocs… euh, des cartes.",
  "Un zombie entre dans un bar. Il commande… un cerveau-lait fraise.",
];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
function answer(p, q) {
  const t = q.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const has = (...w) => w.some((x) => new RegExp('\\b' + x).test(t));
  if (has('bonjour', 'salut', 'coucou', 'hello') && t.split(' ').length <= 3) return say(p, `Salut ${p.name} ! Prêt pour l'aventure ?`);
  if (has('heure')) return say(p, `Dans ce monde, il est ${mcHour()}.`);
  if (has('jour\\b', 'matin')) { setTime(1000); return say(p, 'Et la lumière fut ☀'); }
  if (has('nuit')) { setTime(13000); return say(p, 'Mode nuit activé. Attention aux monstres.'); }
  if (has('soign', 'soin', 'vie\\b', 'faim')) { heal(p); return say(p, 'Santé et faim au maximum.'); }
  if (has('maison', 'chateau', 'tour') && has('construi', 'fais', 'cree')) {
    return build(p, has('chateau') ? 'chateau' : has('tour') ? 'tour' : 'maison');
  }
  if (has('marteau', 'thor', 'foudre')) return giveHammer(p);
  if (has('arme', 'pistolet', 'fusil', 'sniper', 'munition')) return giveGuns(p);
  if (has('diamant')) return say(p, 'Les diamants : creuse vers la couche §eY -59§r, en galerie. Prends une pioche en fer minimum.');
  if (has('netherite', 'ancient', 'debris')) return say(p, 'Débris antiques : dans le Nether, vers §eY 15§r. Utilise des lits pour exploser la roche, mais pas dans l’Overworld.');
  if (has('portail', 'nether')) return say(p, "Portail du Nether : un cadre d'obsidienne de 4×5 (les coins sont facultatifs), puis allume-le avec un briquet.");
  if (has('ender', 'dragon', 'end\\b')) return say(p, "Pour l'End : yeux d'Ender (perle + poudre de blaze), lance-les pour trouver le fort, puis remplis le portail.");
  if (has('blague', 'rigole', 'drole')) return say(p, pick(JOKES));
  if (has('bonjour', 'salut', 'coucou', 'hello')) return say(p, `Salut ${p.name} ! Prêt pour l'aventure ?`);
  if (has('merci')) return say(p, 'Avec plaisir, chef.');
  if (has('aide', 'quoi faire', 'commande')) return help(p);
  say(p, "Je n'ai pas Internet dans Minecraft, donc je connais surtout : l'heure, jour/nuit, soin, construire, marteau, diamants, Nether, End et les blagues.");
}
function help(p) {
  p.sendMessage([
    '§b=== Jarvis Pack ===',
    '§e/marteau§r — le Marteau de Thor',
    '§e/armes§r — pistolet, fusils, sniper, lance-roquettes + munitions',
    '§e/sethome§r puis §e/home§r — ta maison',
    '§e/spawn§r — retour au point de départ',
    '§e/jour§r, §e/nuit§r, §e/soin§r',
    '§e/construire maison§r | §etour§r | §echateau§r',
    '§e/jarvis§r — fait apparaître (ou partir) Jarvis',
    '§e/jarvis ta question§r — parle à Jarvis',
  ].join('\n'));
}

/* ---------- Commandes ---------- */
system.beforeEvents.startup.subscribe(({ customCommandRegistry: R }) => {
  const simple = (name, description, fn) => R.registerCommand(
    { name: 'jarvis:' + name, description, permissionLevel: CommandPermissionLevel.Any, cheatsRequired: false },
    (origin) => {
      const p = playerOf(origin);
      if (!p) return fail('À lancer par un joueur.');
      later(() => fn(p));
      return ok();
    });
  simple('marteau', 'Donne le Marteau de Thor', giveHammer);
  simple('sethome', 'Enregistre ta maison ici', setHome);
  simple('home', 'Retourne à ta maison', goHome);
  simple('spawn', 'Retourne au point de départ', goSpawn);
  simple('jour', 'Passe au jour', (p) => { setTime(1000); say(p, 'Il fait jour ☀'); });
  simple('nuit', 'Passe à la nuit', (p) => { setTime(13000); say(p, 'Il fait nuit 🌙'); });
  simple('soin', 'Soigne et nourrit', (p) => { heal(p); say(p, 'Santé et faim au maximum.'); });
  simple('aide', 'Liste des commandes du Jarvis Pack', help);
  simple('armes', 'Donne toutes les armes et des munitions', giveGuns);

  R.registerEnum('jarvis:batiment', ['maison', 'tour', 'chateau']);
  R.registerCommand({
    name: 'jarvis:construire', description: 'Construit une maison, une tour ou un château',
    permissionLevel: CommandPermissionLevel.Any, cheatsRequired: false,
    mandatoryParameters: [{ name: 'jarvis:batiment', type: CustomCommandParamType.Enum }],
  }, (origin, kind) => {
    const p = playerOf(origin);
    if (!p) return fail('À lancer par un joueur.');
    later(() => build(p, String(kind)));
    return ok();
  });

  // /jarvis [jusqu'à 8 mots] : sans mot = compagnon, sinon question
  const words = [];
  for (let i = 1; i <= 8; i++) words.push({ name: 'mot' + i, type: CustomCommandParamType.String });
  R.registerCommand({
    name: 'jarvis:jarvis', description: 'Appelle Jarvis ou pose-lui une question',
    permissionLevel: CommandPermissionLevel.Any, cheatsRequired: false,
    optionalParameters: words,
  }, (origin, ...w) => {
    const p = playerOf(origin);
    if (!p) return fail('À lancer par un joueur.');
    const q = w.filter((x) => typeof x === 'string').join(' ').trim();
    later(() => (q ? answer(p, q) : togglePet(p)));
    return ok();
  });
});

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (initialSpawn) say(player, 'Jarvis Pack actif. Tape §e/aide§r pour voir les commandes.');
});
