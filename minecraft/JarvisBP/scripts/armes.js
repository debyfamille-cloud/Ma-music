// Armes à feu du Jarvis Pack
import { world, system, ItemStack, EntityDamageCause } from '@minecraft/server';

const AMMO = 'jarvis:munitions';
// dmg = dégâts par balle (2 = 1 cœur), cd = délai entre deux tirs (ticks), cost = munitions par tir
export const GUNS = {
  'jarvis:pistolet':        { nom: 'Pistolet',        dmg: 6,  range: 48,  cd: 6,  cost: 1, sound: 'firework.blast', pitch: 1.6 },
  'jarvis:fusil_assaut':    { nom: "Fusil d'assaut",  dmg: 5,  range: 64,  cd: 10, cost: 3, burst: 3, sound: 'firework.blast', pitch: 1.3 },
  'jarvis:fusil_pompe':     { nom: 'Fusil à pompe',   dmg: 4,  range: 16,  cd: 18, cost: 2, pellets: 6, spread: 0.12, sound: 'random.explode', vol: 0.5, pitch: 1.6 },
  'jarvis:sniper':          { nom: 'Sniper',          dmg: 22, range: 160, cd: 35, cost: 2, sound: 'firework.large_blast', pitch: 0.8 },
  'jarvis:lance_roquettes': { nom: 'Lance-roquettes', dmg: 0,  range: 80,  cd: 50, cost: 5, rocket: true, sound: 'mob.ghast.fireball', pitch: 1 },
};

const last = new Map();

function countAmmo(inv) {
  let n = 0;
  for (let i = 0; i < inv.size; i++) { const it = inv.getItem(i); if (it?.typeId === AMMO) n += it.amount; }
  return n;
}
function useAmmo(p, n) {
  if (p.getGameMode?.() === 'Creative' || p.getGameMode?.() === 'creative') return true;
  const inv = p.getComponent('minecraft:inventory')?.container;
  if (!inv || countAmmo(inv) < n) return false;
  for (let i = 0; i < inv.size && n > 0; i++) {
    const it = inv.getItem(i);
    if (it?.typeId !== AMMO) continue;
    const take = Math.min(n, it.amount);
    n -= take;
    if (it.amount === take) inv.setItem(i); else { it.amount -= take; inv.setItem(i, it); }
  }
  return true;
}

function spreadDir(d, s) {
  if (!s) return d;
  const r = () => (Math.random() * 2 - 1) * s;
  const v = { x: d.x + r(), y: d.y + r(), z: d.z + r() };
  const l = Math.hypot(v.x, v.y, v.z);
  return { x: v.x / l, y: v.y / l, z: v.z / l };
}

function shoot(p, g, dir) {
  const dim = p.dimension;
  const h = p.getHeadLocation();
  const start = { x: h.x + dir.x * 0.4, y: h.y + dir.y * 0.4, z: h.z + dir.z * 0.4 };
  // distance jusqu'au premier bloc (les balles ne traversent pas les murs)
  const bh = dim.getBlockFromRay(start, dir, { maxDistance: g.range, includeLiquidBlocks: false, includePassableBlocks: false });
  let dist = g.range;
  if (bh) {
    const f = bh.block.location, o = bh.faceLocation;
    const hit = { x: f.x + o.x, y: f.y + o.y, z: f.z + o.z };
    dist = Math.hypot(hit.x - start.x, hit.y - start.y, hit.z - start.z);
  }
  const target = dim.getEntitiesFromRay(start, dir, { maxDistance: dist })
    .find((e) => e.entity.id !== p.id && e.entity.getComponent('minecraft:health'));
  if (target) dist = target.distance;
  // traînée de la balle
  for (let t = 1; t < dist; t += g.rocket ? 0.7 : 1.5) {
    try {
      dim.spawnParticle(g.rocket ? 'minecraft:basic_smoke_particle' : 'minecraft:basic_crit_particle',
        { x: start.x + dir.x * t, y: start.y + dir.y * t, z: start.z + dir.z * t });
    } catch { /* hors zone */ }
  }
  const end = { x: start.x + dir.x * dist, y: start.y + dir.y * dist, z: start.z + dir.z * dist };
  if (g.rocket) {
    dim.createExplosion(end, 3, { breaksBlocks: true, causesFire: false, source: p });
    return;
  }
  if (target) {
    const e = target.entity;
    e.applyDamage(g.dmg, { cause: EntityDamageCause.entityAttack, damagingEntity: p });
    try { e.applyKnockback({ x: dir.x * 0.4, z: dir.z * 0.4 }, 0.15); } catch { /* certains mobs refusent */ }
  } else if (bh) {
    try { dim.spawnParticle('minecraft:critical_hit_emitter', end); } catch { }
  }
}

function fire(p, id) {
  const g = GUNS[id];
  const now = system.currentTick;
  const k = p.id + id;
  if (now - (last.get(k) ?? -999) < g.cd) return;
  last.set(k, now);
  if (!useAmmo(p, g.cost)) {
    p.dimension.playSound('random.click', p.location, { pitch: 1.8 });
    p.onScreenDisplay.setActionBar(`§cPlus de munitions !§r Il en faut ${g.cost} (fer + poudre à canon à l'établi).`);
    return;
  }
  const shots = g.burst ?? 1;
  for (let s = 0; s < shots; s++) {
    system.runTimeout(() => {
      if (!p.isValid) return;
      p.dimension.playSound(g.sound, p.location, { volume: g.vol ?? 1, pitch: g.pitch });
      const d = p.getViewDirection();
      for (let i = 0; i < (g.pellets ?? 1); i++) shoot(p, g, spreadDir(d, g.spread ?? (g.burst ? 0.02 : 0)));
    }, s * 3);
  }
  const inv = p.getComponent('minecraft:inventory')?.container;
  if (inv) p.onScreenDisplay.setActionBar(`§e${g.nom}§r — munitions : ${countAmmo(inv)}`);
}

world.afterEvents.itemUse.subscribe(({ source, itemStack }) => {
  if (itemStack && GUNS[itemStack.typeId]) {
    try { fire(source, itemStack.typeId); } catch (e) { console.warn('[Jarvis armes] ' + e); }
  }
});

export function giveGuns(p) {
  const inv = p.getComponent('minecraft:inventory')?.container;
  if (!inv) return;
  for (const id of Object.keys(GUNS)) inv.addItem(new ItemStack(id, 1));
  inv.addItem(new ItemStack(AMMO, 64));
  inv.addItem(new ItemStack(AMMO, 64));
  p.sendMessage('§b<Jarvis>§r Arsenal livré : pistolet, fusil d\'assaut, fusil à pompe, sniper, lance-roquettes et 128 munitions.');
}
