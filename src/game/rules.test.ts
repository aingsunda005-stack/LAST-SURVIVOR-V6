import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyFirebaseIdToken } from '../../server/authVerify.ts';
import {
  applyConsumableHeal,
  applyMatchProgression,
  attachScopeToWeaponSlot,
  claimSeasonPassReward,
  computeAuthoritativeMatchRewards,
  computeWeaponDamage,
  computeZoneDistanceAndHeading,
  detachScopeFromWeaponSlot,
  getBackpackCapacity,
  getBotDifficultyForExperience,
  getEffectiveAdsZoom,
  getMatchmakingQueueKey,
  getRankTierForPoints,
  getScopeSensitivityMultiplier,
  getTeamSizeMaxMembers,
  isOutsideSafeZone,
  isScopeCompatible,
  mergeGuestCacheIntoFreshProfile,
  mergeHudLayout,
  normalizeExperienceLevel,
  normalizeServerRegion,
  pickBestCompatibleScope,
  purchaseCatalogItem,
  resetSeasonRank,
  rollLuckyRoyale,
  stepEnergyPointsConversion,
  stepSafeZone,
  unlockEliteSeasonPass,
} from './rules.ts';
import {
  getWalkableFloorHeight,
  raycastCollidersAndGround,
  resolveCameraObstruction,
  resolveCircleColliderPush,
  resolveWaterCollision,
  testBareboneHitbox,
  validateSpawnPosition,
} from '../engine/collision.ts';
import type { ColliderBox } from '../engine/collision.ts';
import {
  BERMUDA_BOT_PATROL_WAYPOINTS,
  BERMUDA_BRIDGES,
  BERMUDA_BUILDINGS,
  BERMUDA_LOOT_DEFS,
  BERMUDA_REGIONS,
  BERMUDA_ROADS,
  OCEAN_WATER_LEVEL,
  WORLD_SEA_BOUNDARY_OFFSET,
  auditBermudaEnvironment,
  buildBridgeColliders,
  buildEnterableBuildingColliders,
  clampToWorldSeaBoundary,
  getBermudaRegionAt,
  getIslandCoastRadiusAt,
  getRiverChannelAtZ,
  getWorldSeaBoundaryRadiusAt,
  groundHeightAt,
  waterHeightAt,
} from './bermudaMap.ts';
import {
  BOT_DIFFICULTY_CONFIG,
  computeBotHitChance,
  computeBotShotDamage,
  evaluateBotDetection,
  findBotCoverPosition,
  findNearestBotLoot,
  getBotDifficultyConfig,
  shouldBotJumpObstacle,
  stepBotAiBrain,
} from './botAi.ts';
import type { BotAiBrain } from './botAi.ts';
import {
  CATALOG_ITEMS,
  CHARACTERS,
  DEFAULT_HUD_LAYOUT,
  DEFAULT_SETTINGS,
  HUD_ICON_PATHS,
  HUD_PRESETS,
  SCOPES,
  SEASON_PASS_TIERS,
  WEAPONS,
  getItemImagePath,
} from './catalog.ts';
import { TACTICAL_NINE_KEYS, resolveResponsiveHudLayout } from './hudResponsive.ts';
import {
  LUCKY_ROYALE_EVENTS,
  equipCatalogItemsBatch,
  formatEventCountdown,
  getLuckySpinQuote,
  resolveLuckyRoyaleSpin,
  toggleLuckyFavorite,
} from './luckyRoyale.ts';
import type { ActiveWeaponSlot, PlayerProfile, SafeZoneState, ScopeId } from './types.ts';

function makeTestProfile(): PlayerProfile {
  return {
    uid: 'test-user',
    playerCode: 'LS-1001',
    nickname: 'Tester',
    email: 'tester@example.com',
    isGuest: false,
    authProvider: 'google',
    level: 1,
    xp: 0,
    rankTier: 'Bronze',
    rankPoints: 100,
    coins: 5000,
    diamonds: 500,
    ticketsGold: 3,
    ticketsDiamond: 2,
    totalMatches: 0,
    totalWins: 0,
    totalEliminations: 0,
    seasonNumber: 1,
    seasonXp: 0,
    seasonTier: 1,
    seasonPassElite: false,
    claimedSeasonTiers: [],
    ownedItems: ['char_kael', 'top_vanguard'],
    equipped: {
      characterId: 'char_kael',
      topId: 'top_vanguard',
      pantsId: 'pants_tactical',
      shoesId: 'shoes_combat',
      hatId: 'hat_none',
      weaponSkinId: 'wskin_factory',
      emoteId: 'emote_salute',
      backpackId: 'pack_standard',
      parachuteId: 'chute_vanguard',
      vehicleId: 'veh_sandrunner',
    },
    settings: DEFAULT_SETTINGS,
    hudLayout: DEFAULT_HUD_LAYOUT,
    claimedAchievements: [],
    luckyHistory: [],
    matchHistory: [],
  };
}

test('weapon damage accounts for headshot multiplier and armor mitigation', () => {
  const unarmoredBody = computeWeaponDamage({
    weaponId: 'vx47',
    distance: 20,
    isHeadshot: false,
    targetArmor: 0,
    targetHelmet: 0,
  });
  const armoredBody = computeWeaponDamage({
    weaponId: 'vx47',
    distance: 20,
    isHeadshot: false,
    targetArmor: 50,
    targetHelmet: 0,
  });
  const headshot = computeWeaponDamage({
    weaponId: 'longbow9',
    distance: 40,
    isHeadshot: true,
    targetArmor: 50,
    targetHelmet: 0,
  });
  assert.ok(armoredBody.hpDamage < unarmoredBody.hpDamage);
  assert.ok(armoredBody.armorDamage > 0);
  assert.ok(headshot.hpDamage > 150);
});

test('safe zone shrinks over phase transitions and detects out-of-zone players', () => {
  let zone: SafeZoneState = {
    phase: 1,
    centerX: 0,
    centerZ: 0,
    currentRadius: 190,
    targetRadius: 130,
    nextCenterX: 10,
    nextCenterZ: -10,
    phaseTimeRemaining: 1,
    isShrinking: false,
    damagePerSecond: 2,
  };
  assert.equal(isOutsideSafeZone(50, 50, zone), false);
  assert.equal(isOutsideSafeZone(180, 180, zone), true);

  zone = stepSafeZone(zone, 1.5);
  assert.equal(zone.isShrinking, true);
  const initialR = zone.currentRadius;
  zone = stepSafeZone(zone, 2.0);
  assert.ok(zone.currentRadius <= initialR);
});

test('match progression awards XP, Season XP, levels up, and maps Master rank tier', () => {
  const profile = makeTestProfile();
  const res = applyMatchProgression(profile, {
    mode: 'Ranked',
    teamSize: 'Squad',
    placement: 1,
    totalPlayers: 20,
    eliminations: 6,
    damageDealt: 980,
    survivalSeconds: 320,
  });
  assert.ok(res.xpEarned > 400);
  assert.ok(res.seasonXpEarned > 250);
  assert.ok(res.updated.level >= 2);
  assert.ok(res.updated.seasonTier >= 2);
  assert.equal(res.updated.totalWins, 1);
  assert.equal(res.updated.totalEliminations, 6);
  assert.equal(getRankTierForPoints(2100), 'Diamond');
  assert.equal(getRankTierForPoints(3300), 'Master');
});

test('classic vs ranked rewards, queue keys, and team size limits work accurately', () => {
  const classicReward = computeAuthoritativeMatchRewards({
    mode: 'Classic',
    teamSize: 'Duo',
    placement: 1,
    totalPlayers: 18,
    eliminations: 4,
    damageDealt: 600,
    survivalSeconds: 200,
  });
  const rankedReward = computeAuthoritativeMatchRewards({
    mode: 'Ranked',
    teamSize: 'Duo',
    placement: 1,
    totalPlayers: 18,
    eliminations: 4,
    damageDealt: 600,
    survivalSeconds: 200,
  });
  assert.ok(rankedReward.rankDelta > classicReward.rankDelta);
  assert.equal(getTeamSizeMaxMembers('Solo'), 1);
  assert.equal(getTeamSizeMaxMembers('Duo'), 2);
  assert.equal(getTeamSizeMaxMembers('Squad'), 4);
  assert.equal(getMatchmakingQueueKey('Classic', 'Duo'), 'Classic:Duo');
  assert.equal(getMatchmakingQueueKey('Ranked', 'Squad'), 'Ranked:Squad');
});

test('season 1 pass unlock, tier claims, and season reset behave consistently', () => {
  const base = makeTestProfile();
  const unlocked = unlockEliteSeasonPass(base, 300);
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.updated!.seasonPassElite, true);
  assert.equal(unlocked.updated!.diamonds, 200);

  const progressed = applyMatchProgression(unlocked.updated!, {
    mode: 'Classic',
    teamSize: 'Solo',
    placement: 1,
    totalPlayers: 18,
    eliminations: 5,
    damageDealt: 700,
    survivalSeconds: 280,
  }).updated;

  const claimFree = claimSeasonPassReward(progressed, SEASON_PASS_TIERS[0], 'free');
  assert.equal(claimFree.ok, true);
  const claimElite = claimSeasonPassReward(claimFree.updated!, SEASON_PASS_TIERS[1], 'elite');
  assert.equal(claimElite.ok, true);
  assert.ok(claimElite.updated!.ownedItems.includes('pants_cobalt_strike'));

  const highRank: PlayerProfile = { ...claimElite.updated!, rankPoints: 3400, rankTier: 'Master' };
  const afterReset = resetSeasonRank(highRank);
  assert.equal(afterReset.rankTier, 'Platinum');
  assert.equal(afterReset.seasonXp, 0);
  assert.equal(afterReset.seasonTier, 1);
});

test('shop purchase validates balance and prevents duplicate ownership', () => {
  const profile = makeTestProfile();
  const target = CATALOG_ITEMS.find((i) => i.id === 'char_nyx')!;
  const res = purchaseCatalogItem(profile, target, 'coins');
  assert.equal(res.ok, true);
  assert.equal(res.updated!.coins, 5000 - target.priceCoins!);
  assert.ok(res.updated!.ownedItems.includes('char_nyx'));

  const dup = purchaseCatalogItem(res.updated!, target, 'coins');
  assert.equal(dup.ok, false);
});

test('lucky royale deterministic roll returns valid catalog item and backpack scaling works', () => {
  const itemA = rollLuckyRoyale('Gold Royale', 0.01);
  const itemB = rollLuckyRoyale('Diamond Royale', 0.99);
  assert.ok(itemA.id);
  assert.ok(itemB.id);
  assert.ok(getBackpackCapacity(3).maxMedkits > getBackpackCapacity(1).maxMedkits);
});

test('scope compatibility, zoom progression, ADS sensitivity, and attach/detach work', () => {
  // Compatibility checks
  assert.equal(isScopeCompatible('vx47', 'scope_1x'), true);
  assert.equal(isScopeCompatible('vx47', 'scope_4x'), true);
  assert.equal(isScopeCompatible('kestrel9', 'scope_2x'), true);
  assert.equal(isScopeCompatible('kestrel9', 'scope_4x'), false);
  assert.equal(isScopeCompatible('brimstone12', 'scope_1x'), true);
  assert.equal(isScopeCompatible('brimstone12', 'scope_3x'), false);
  assert.equal(isScopeCompatible('longbow9', 'scope_4x'), true);
  assert.equal(isScopeCompatible('carbon_blade', 'scope_1x'), false);

  // Zoom & sensitivity scaling
  const z1 = getEffectiveAdsZoom('vx47', 'scope_1x');
  const z2 = getEffectiveAdsZoom('vx47', 'scope_2x');
  const z3 = getEffectiveAdsZoom('vx47', 'scope_3x');
  const z4 = getEffectiveAdsZoom('vx47', 'scope_4x');
  assert.ok(z1 < z2 && z2 < z3 && z3 < z4);
  assert.ok(getScopeSensitivityMultiplier('scope_4x', true) < getScopeSensitivityMultiplier('scope_1x', true));
  assert.equal(getScopeSensitivityMultiplier('scope_4x', false), 1.0);

  // Attach / Swap / Detach
  const weapons: ActiveWeaponSlot[] = [
    { weaponId: 'vx47', ammoInMag: 30, reserveAmmo: 90, scopeId: 'none' },
    { weaponId: 'kestrel9', ammoInMag: 36, reserveAmmo: 72, scopeId: 'none' },
  ];
  const inv: ScopeId[] = ['scope_1x', 'scope_4x'];
  const attach4x = attachScopeToWeaponSlot(weapons, 0, inv, 'scope_4x');
  assert.equal(attach4x.ok, true);
  assert.equal(attach4x.weapons[0].scopeId, 'scope_4x');
  assert.deepEqual(attach4x.scopeInventory, ['scope_1x']);

  // Incompatible 4x on SMG fails cleanly
  const badAttach = attachScopeToWeaponSlot(attach4x.weapons, 1, ['scope_4x'], 'scope_4x');
  assert.equal(badAttach.ok, false);

  // Swap 4x -> 1x returns 4x to inventory
  const swap1x = attachScopeToWeaponSlot(attach4x.weapons, 0, attach4x.scopeInventory, 'scope_1x');
  assert.equal(swap1x.ok, true);
  assert.equal(swap1x.weapons[0].scopeId, 'scope_1x');
  assert.deepEqual(swap1x.scopeInventory, ['scope_4x']);

  // Detach puts 1x back in inventory
  const detach = detachScopeFromWeaponSlot(swap1x.weapons, 0, swap1x.scopeInventory);
  assert.equal(detach.ok, true);
  assert.equal(detach.weapons[0].scopeId, 'none');
  assert.deepEqual(detach.scopeInventory, ['scope_4x', 'scope_1x']);
  assert.equal(pickBestCompatibleScope('kestrel9', ['scope_4x', 'scope_1x']), 'scope_1x');
});

test('collision solver prevents building penetration, wall bullet shots, camera clipping, and bad spawns', () => {
  const flatGround = () => 0;
  const colliders: ColliderBox[] = [
    { minX: -5, maxX: 5, minZ: -5, maxZ: 5, minY: 0, maxY: 6, walkable: true, tag: 'building' },
  ];

  // Player attempting to walk inside building gets pushed cleanly outside
  const push = resolveCircleColliderPush(3.5, 0, 0, 0.55, 1.8, colliders);
  assert.equal(push.collided, true);
  assert.ok(push.x >= 5.54);

  // Player standing on top of roof (y = 6) can move freely
  const roofWalk = resolveCircleColliderPush(0, 6.0, 0, 0.55, 1.8, colliders);
  assert.equal(roofWalk.collided, false);

  // Bullet ray from (-10, 1.4, 0) toward (+10, 1.4, 0) stops at building wall x = -5
  const bulletRay = raycastCollidersAndGround({ x: -10, y: 1.4, z: 0 }, { x: 1, y: 0, z: 0 }, 40, colliders, flatGround);
  assert.equal(bulletRay.hit, true);
  assert.equal(bulletRay.type, 'collider');
  assert.ok(Math.abs(bulletRay.distance - 5) < 0.05);

  // Camera spring-arm from player (-7, 1.6, 0) looking back inside building (0, 1.6, 0) pulls forward before wall x = -5
  const camPos = resolveCameraObstruction({ x: -7, y: 1.6, z: 0 }, { x: 0, y: 1.6, z: 0 }, colliders, flatGround);
  assert.ok(camPos.x <= -5.4);

  // Spawn validation moves loot placed inside building center (0, 0) safely outside collider
  const validLoot = validateSpawnPosition(0, 0, 0.7, colliders, flatGround);
  assert.ok(Math.abs(validLoot.x) > 5.4 || Math.abs(validLoot.z) > 5.4);

  // Barebone hitbox distinguishes cranium headshot from torso body shot
  const hs = testBareboneHitbox({ x: 0, y: 1.66, z: -5 }, { x: 0, y: 0, z: 1 }, 30, {
    x: 0,
    y: 0,
    z: 0,
    stance: 'stand',
  });
  assert.equal(hs.hit, true);
  assert.equal(hs.isHeadshot, true);

  const body = testBareboneHitbox({ x: 0, y: 1.0, z: -5 }, { x: 0, y: 0, z: 1 }, 30, {
    x: 0,
    y: 0,
    z: 0,
    stance: 'stand',
  });
  assert.equal(body.hit, true);
  assert.equal(body.isHeadshot, false);
});

test('bot AI difficulty balancing matches Easy(8/25%), Normal(12/40%), Hard(17/60%) and supports config overrides', () => {
  assert.equal(BOT_DIFFICULTY_CONFIG.Easy.damage, 8);
  assert.equal(BOT_DIFFICULTY_CONFIG.Easy.accuracy, 0.25);
  assert.equal(BOT_DIFFICULTY_CONFIG.Normal.damage, 12);
  assert.equal(BOT_DIFFICULTY_CONFIG.Normal.accuracy, 0.4);
  assert.equal(BOT_DIFFICULTY_CONFIG.Hard.damage, 17);
  assert.equal(BOT_DIFFICULTY_CONFIG.Hard.accuracy, 0.6);

  assert.equal(computeBotHitChance('Easy', 12, 'stand'), 0.25);
  assert.equal(computeBotHitChance('Normal', 12, 'stand'), 0.4);
  assert.equal(computeBotHitChance('Hard', 12, 'stand'), 0.6);
  assert.ok(computeBotHitChance('Normal', 12, 'prone') < computeBotHitChance('Normal', 12, 'stand'));

  assert.equal(computeBotShotDamage({ difficulty: 'Easy', distance: 15, targetArmor: 0 }).hpDamage, 8);
  assert.equal(computeBotShotDamage({ difficulty: 'Normal', distance: 15, targetArmor: 0 }).hpDamage, 12);
  assert.equal(computeBotShotDamage({ difficulty: 'Hard', distance: 15, targetArmor: 0 }).hpDamage, 17);

  const custom = getBotDifficultyConfig('Normal', { damage: 10, reactionTimeSec: 0.75 });
  assert.equal(custom.damage, 10);
  assert.equal(custom.reactionTimeSec, 0.75);
});

test('bot AI cannot see through walls, respects reaction delay & attack pause, patrols, and seeks cover', () => {
  const flatGround = () => 0;
  const wallColliders: ColliderBox[] = [
    { minX: -4, maxX: 4, minZ: -1, maxZ: 1, minY: 0, maxY: 4, walkable: false, tag: 'cover_wall' },
  ];
  const cfg = getBotDifficultyConfig('Normal');

  // 1. Wall blocks detection completely
  const blocked = evaluateBotDetection({
    botPos: { x: 0, y: 0, z: 8 },
    botYaw: 0,
    targetPos: { x: 0, y: 0, z: -8 },
    targetStance: 'stand',
    config: cfg,
    colliders: wallColliders,
    groundHeightFn: flatGround,
  });
  assert.equal(blocked.canSee, false);
  assert.equal(blocked.blockedByWall, true);

  // 2. Open LOS triggers reaction delay first, then attack windup pause, before firing
  const brain: BotAiBrain = {
    aiState: 'patrol',
    patrolTarget: { x: 20, z: 20 },
    patrolWaitTimer: 0,
    relocateTimer: 10,
    reactionTimer: 0,
    attackPauseTimer: 0.4,
    fireCooldown: 0,
    alerted: false,
    lastKnownTarget: null,
    memoryTimer: 0,
    coverTarget: null,
    coverTimer: 0,
    recentDamageTaken: 0,
    strafeDir: 1,
    strafeTimer: 2,
  };

  // Initial spotting enters reacting state and MUST NOT fire immediately
  const stepReact = stepBotAiBrain({
    brain,
    botPos: { x: 0, y: 0, z: 12 },
    botYaw: 0, // facing -Z toward (0, 0, -2)
    botHp: 100,
    policy: 'flanker',
    targetPos: { x: 0, y: 0, z: -2 },
    targetStance: 'stand',
    safeZone: null,
    outsideZone: false,
    config: cfg,
    colliders: [],
    groundHeightFn: flatGround,
    waypoints: BERMUDA_BOT_PATROL_WAYPOINTS,
    dt: 0.1,
    rng: () => 0.5,
  });
  assert.equal(brain.aiState, 'reacting');
  assert.equal(stepReact.shouldFire, false);

  // Finish reaction time -> enters attack windup pause (still shouldn't fire on first windup tick)
  stepBotAiBrain({
    brain,
    botPos: { x: 0, y: 0, z: 12 },
    botYaw: 0,
    botHp: 100,
    policy: 'flanker',
    targetPos: { x: 0, y: 0, z: -2 },
    targetStance: 'stand',
    safeZone: null,
    outsideZone: false,
    config: cfg,
    colliders: [],
    groundHeightFn: flatGround,
    waypoints: BERMUDA_BOT_PATROL_WAYPOINTS,
    dt: cfg.reactionTimeSec + 0.05,
    rng: () => 0.5,
  });
  assert.equal(brain.aiState, 'attack');

  // Complete attack windup pause, then next combat step fires
  stepBotAiBrain({
    brain,
    botPos: { x: 0, y: 0, z: 12 },
    botYaw: 0,
    botHp: 100,
    policy: 'flanker',
    targetPos: { x: 0, y: 0, z: -2 },
    targetStance: 'stand',
    safeZone: null,
    outsideZone: false,
    config: cfg,
    colliders: [],
    groundHeightFn: flatGround,
    waypoints: BERMUDA_BOT_PATROL_WAYPOINTS,
    dt: cfg.attackWindupSec + 0.05,
    rng: () => 0.5,
  });
  const stepAttackFire = stepBotAiBrain({
    brain,
    botPos: { x: 0, y: 0, z: 12 },
    botYaw: 0,
    botHp: 100,
    policy: 'flanker',
    targetPos: { x: 0, y: 0, z: -2 },
    targetStance: 'stand',
    safeZone: null,
    outsideZone: false,
    config: cfg,
    colliders: [],
    groundHeightFn: flatGround,
    waypoints: BERMUDA_BOT_PATROL_WAYPOINTS,
    dt: 0.05,
    rng: () => 0.5,
  });
  assert.equal(stepAttackFire.shouldFire, true);

  // 3. Taking heavy damage triggers cover-seeking behind nearby collider
  brain.recentDamageTaken = 32;
  const stepCover = stepBotAiBrain({
    brain,
    botPos: { x: 0, y: 0, z: 8 },
    botYaw: 0,
    botHp: 45,
    policy: 'flanker',
    targetPos: { x: 0, y: 0, z: -12 },
    targetStance: 'stand',
    safeZone: null,
    outsideZone: false,
    config: cfg,
    colliders: wallColliders,
    groundHeightFn: flatGround,
    waypoints: BERMUDA_BOT_PATROL_WAYPOINTS,
    dt: 0.1,
    rng: () => 0.5,
  });
  assert.equal(brain.aiState, 'take_cover');
  assert.equal(stepCover.shouldFire, false);
  const coverPos = findBotCoverPosition({
    botPos: { x: 0, z: 8 },
    threatPos: { x: 0, z: -12 },
    colliders: wallColliders,
    groundHeightFn: flatGround,
  });
  assert.ok(coverPos !== null);

  // 4. Unalerted bot with no LOS patrols waypoints
  const idleBrain: BotAiBrain = {
    ...brain,
    aiState: 'patrol',
    alerted: false,
    lastKnownTarget: null,
    memoryTimer: 0,
    coverTarget: null,
    recentDamageTaken: 0,
    patrolTarget: { x: 60, z: 60 },
  };
  const stepPatrol = stepBotAiBrain({
    brain: idleBrain,
    botPos: { x: 0, y: 0, z: 8 },
    botYaw: 0,
    botHp: 100,
    policy: 'zonerunner',
    targetPos: { x: 0, y: 0, z: -12 },
    targetStance: 'stand',
    safeZone: null,
    outsideZone: false,
    config: cfg,
    colliders: wallColliders,
    groundHeightFn: flatGround,
    waypoints: BERMUDA_BOT_PATROL_WAYPOINTS,
    dt: 0.1,
    rng: () => 0.5,
  });
  assert.equal(idleBrain.aiState, 'patrol');
  assert.ok(Math.hypot(stepPatrol.moveDirX, stepPatrol.moveDirZ) > 0.9);
  assert.equal(stepPatrol.shouldFire, false);
});

test('Bermuda expansion has all 8 distinct regions, connected road graph, enterable buildings with stairs/balconies, and valid loot spawns', () => {
  const expectedNames = [
    'Peak',
    'Katulistiwa',
    'Bimasakti',
    'Kota Tua',
    'Clock Tower',
    'Hangar',
    'Observatory',
    'Sentosa',
  ];
  assert.equal(BERMUDA_REGIONS.length, 8);
  for (const name of expectedNames) {
    const reg = BERMUDA_REGIONS.find((r) => r.name === name);
    assert.ok(reg, `Missing region ${name}`);
    assert.equal(getBermudaRegionAt(reg.x, reg.z).name, name);
    // Every region has buildings and loot spawns
    assert.ok(BERMUDA_BUILDINGS.some((b) => b.region === reg.id), `Missing buildings in ${name}`);
  }

  // BFS verify all 8 regions are connected via BERMUDA_ROADS
  const adj = new Map<string, string[]>();
  BERMUDA_REGIONS.forEach((r) => adj.set(r.id, []));
  BERMUDA_ROADS.forEach((rd) => {
    adj.get(rd.from)?.push(rd.to);
    adj.get(rd.to)?.push(rd.from);
  });
  const visited = new Set<string>([BERMUDA_REGIONS[0].id]);
  const queue: string[] = [BERMUDA_REGIONS[0].id];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nxt of adj.get(cur) || []) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  assert.equal(visited.size, 8, 'All 8 Bermuda regions must be connected by roads');

  // Enterable 2-story building collision verification: doorway entry, wall block, stair climb & balcony floor
  const manor = BERMUDA_BUILDINGS.find((b) => b.id === 'peak_manor')!;
  const baseGy = groundHeightAt(manor.x, manor.z);
  const manorCols = buildEnterableBuildingColliders(manor, baseGy);

  // Doorway on South face allows walking straight inside without collision
  const doorZ = manor.z + manor.d * 0.5 - 0.2;
  const doorWalk = resolveCircleColliderPush(manor.x, baseGy + 0.2, doorZ, 0.5, 1.78, manorCols);
  assert.equal(doorWalk.collided, false);

  // Solid North wall pushes player away
  const northWallZ = manor.z - manor.d * 0.5 + 0.2;
  const wallHit = resolveCircleColliderPush(manor.x, baseGy + 0.2, northWallZ, 0.5, 1.78, manorCols);
  assert.equal(wallHit.collided, true);

  // Climbing exterior stairs up onto South balcony (steps increment <= 0.85m step threshold)
  const stairColliders = manorCols.filter((c) => c.tag?.includes('_stair_'));
  assert.equal(stairColliders.length, 8);
  let simY = baseGy + 0.16;
  for (const sc of stairColliders) {
    const cx = (sc.minX + sc.maxX) * 0.5;
    const cz = (sc.minZ + sc.maxZ) * 0.5;
    const nextY = getWalkableFloorHeight(cx, cz, simY, manorCols, groundHeightAt);
    assert.ok(nextY >= simY, 'Each stair tread must step cleanly upward');
    simY = nextY;
  }
  const balconyY = getWalkableFloorHeight(manor.x, manor.z + manor.d * 0.5 + 1.1, simY, manorCols, groundHeightAt);
  assert.ok(balconyY > baseGy + manor.h1, 'Balcony height should sit cleanly at 2nd floor level');

  // Verify loot spawns exist across all 8 regions & Peak/Observatory sit at elevated ground
  assert.ok(BERMUDA_LOOT_DEFS.length >= 30);
  const peakBaseY = groundHeightAt(0, -96);
  const clockBaseY = groundHeightAt(4, -12);
  assert.ok(peakBaseY > clockBaseY + 8, 'Peak must sit significantly higher than Clock Tower');
});

test('Bermuda environment audit passes cleanly with zero floating buildings, water-road conflicts, or overlaps', () => {
  const report = auditBermudaEnvironment();
  assert.equal(
    report.passed,
    true,
    `Expected zero environment issues, got: ${report.issues.join(' | ')}`
  );
  assert.equal(report.checkedBridges, 4);
  assert.equal(report.checkedRoads, 12);
  assert.ok(report.checkedBuildings >= 20);
  assert.ok(report.checkedWaypoints >= 16);
});

test('river bridges support safe dry traversal while deep river and ocean water block wading', () => {
  assert.equal(BERMUDA_BRIDGES.length, 4);

  for (const br of BERMUDA_BRIDGES) {
    const brCols = buildBridgeColliders(br);
    const ch = getRiverChannelAtZ(br.z);
    // Bridge deck sits well above flowing river surface
    assert.ok(br.deckY >= ch.waterY + 1.0, `Bridge ${br.id} must clear river water`);

    // Standing at bridge midpoint is recognized as walkable deck and NOT blocked by water
    const deckFloor = getWalkableFloorHeight(br.x, br.z, br.deckY + 0.1, brCols, groundHeightAt);
    assert.ok(deckFloor >= br.deckY, `Bridge ${br.id} deck must provide walkable elevation`);
    const bridgeWalk = resolveWaterCollision(
      br.x - 1,
      br.z,
      br.x,
      deckFloor,
      br.z,
      0.85,
      brCols,
      groundHeightAt,
      waterHeightAt
    );
    assert.equal(bridgeWalk.inWater, false);
    assert.equal(bridgeWalk.blockedByDeepWater, false);
  }

  // Deep river channel away from bridges blocks stepping straight into deep bed (>0.85m)
  const testZ = -36;
  const ch = getRiverChannelAtZ(testZ);
  const bankX = ch.centerX - ch.halfWidth - 2.2;
  const deepRes = resolveWaterCollision(
    bankX,
    testZ,
    ch.centerX,
    groundHeightAt(ch.centerX, testZ),
    testZ,
    0.85,
    [],
    groundHeightAt,
    waterHeightAt
  );
  assert.equal(deepRes.blockedByDeepWater, true);

  // Sentosa southern beach falls smoothly beneath ocean level while inland Sentosa stays dry
  assert.equal(waterHeightAt(78, 92), null);
  assert.equal(waterHeightAt(78, 134), OCEAN_WATER_LEVEL);
  assert.ok(groundHeightAt(78, 134) < OCEAN_WATER_LEVEL - 0.8);

  // Peak mountain ridge north of town rises smoothly above town plateau
  assert.ok(groundHeightAt(-12, -128) > groundHeightAt(0, -96) + 2);
});

test('Lucky Royale redesign defines all 7 categories, 10+1 SPIN bonus, ticket priority, Lucky Meter pity & reset, and equip batching', () => {
  assert.equal(LUCKY_ROYALE_EVENTS.length, 7);
  const shadowEvent = LUCKY_ROYALE_EVENTS[0];
  assert.equal(shadowEvent.id, 'luck_royale');
  assert.equal(shadowEvent.eventTitle, 'SHADOW STRIKE');
  assert.equal(shadowEvent.bundleItemIds.length, 5);

  const baseProfile: PlayerProfile = {
    ...makeTestProfile(),
    ticketsEvent: 2,
    diamonds: 500,
    coins: 4500,
  };

  // 1 SPIN consumes 1 event ticket before diamonds
  const quote1 = getLuckySpinQuote(baseProfile, 'luck_royale', 1);
  assert.equal(quote1.canAfford, true);
  assert.equal(quote1.ticketsToUse, 1);
  assert.equal(quote1.currencyCost, 0);

  // Force non-grand-prize RNG (near end of pool, e.g. 0.9) so meter increments cleanly
  const spin1 = resolveLuckyRoyaleSpin(baseProfile, 'luck_royale', 1, () => 0.9);
  assert.equal(spin1.ok, true);
  assert.equal(spin1.results.length, 1);
  assert.equal(spin1.updated!.ticketsEvent, 1);
  assert.equal(spin1.updated!.diamonds, 500);
  assert.equal(spin1.newMeterValue, 1);
  assert.equal(spin1.totalSpinsInEvent, 1);

  // 10+1 SPIN awards 11 rewards while billing 10 spins (using remaining 1 ticket + 9 * 25 diamonds = 225)
  const spin11 = resolveLuckyRoyaleSpin(spin1.updated!, 'luck_royale', 11, () => 0.9);
  assert.equal(spin11.ok, true);
  assert.equal(spin11.results.length, 11);
  assert.equal(spin11.updated!.ticketsEvent, 0);
  assert.equal(spin11.updated!.diamonds, 500 - 225);
  assert.equal(spin11.totalSpinsInEvent, 12);
  // Duplicate items in 11-spin award coin refunds
  assert.ok(spin11.totalRefundCoins > 0);
  assert.ok(spin11.updated!.coins > 4500);

  // Lucky Meter at 99 triggers guaranteed Grand Prize on next spin and resets meter to 0
  const nearPity: PlayerProfile = {
    ...baseProfile,
    ticketsEvent: 0,
    diamonds: 300,
    luckyMeters: { luck_royale: shadowEvent.pityTarget - 1 },
    luckyTotalSpins: { luck_royale: 99 },
  };
  const pitySpin = resolveLuckyRoyaleSpin(nearPity, 'luck_royale', 1, () => 0.95);
  assert.equal(pitySpin.ok, true);
  assert.equal(pitySpin.results[0].triggeredPity, true);
  assert.equal(pitySpin.results[0].isGrandPrize, true);
  assert.equal(pitySpin.newMeterValue, 0);
  assert.equal(pitySpin.totalSpinsInEvent, 100);

  // Equipping won items updates equipped loadout and favorite toggle persists
  const equippedAfter = equipCatalogItemsBatch(pitySpin.updated!, [pitySpin.results[0].item]);
  assert.equal(equippedAfter.equipped.topId, pitySpin.results[0].item.id);
  const favAdded = toggleLuckyFavorite(equippedAfter, 'top_shadow_strike');
  assert.ok(favAdded.luckyFavorites?.includes('top_shadow_strike'));
  const favRemoved = toggleLuckyFavorite(favAdded, 'top_shadow_strike');
  assert.equal(favRemoved.luckyFavorites?.includes('top_shadow_strike'), false);

  // Countdown formatting
  assert.equal(formatEventCountdown((12 * 86400 + 23 * 3600) * 1000), '12hari 23j');
});

test('HUD presets, legacy layout merge, EP->HP regen, compass bearing, and consumable heals behave reliably', () => {
  // 1. All 4 HUD presets stay within Firestore hudLayout <= 30 keys limit and valid screen bounds
  const presetIds = ['default', 'two_finger', 'three_finger', 'four_finger'] as const;
  for (const pid of presetIds) {
    const layout = HUD_PRESETS[pid].layout;
    assert.ok(Object.keys(layout).length <= 30);
    assert.ok(layout.joystickPos.xPct >= 5 && layout.joystickPos.xPct <= 95);
    assert.ok(layout.joystickSize >= 0.8 && layout.joystickSize <= 1.4);
    assert.ok(layout.fireRight.xPct >= 5 && layout.fireRight.xPct <= 95);
    assert.ok(layout.grenade.xPct >= 5 && layout.medkit.xPct >= 5 && layout.inventory.xPct >= 5);
    assert.ok(layout.melee.xPct >= 5);
  }

  // 2. Legacy layout missing medkit/inventory/grenade/melee/enabled merges safely without undefined fields
  const legacyMerged = mergeHudLayout(
    {
      fireRight: { xPct: 80, yPct: 68, size: 1.2, opacity: 0.8 },
      prone: { xPct: 90, yPct: 84, size: 1.0, opacity: 0.9, enabled: false },
    },
    DEFAULT_HUD_LAYOUT
  );
  assert.equal(legacyMerged.fireRight.xPct, 80);
  assert.equal(legacyMerged.fireRight.enabled, true);
  assert.equal(legacyMerged.prone.enabled, false);
  assert.equal(legacyMerged.medkit.xPct, DEFAULT_HUD_LAYOUT.medkit.xPct);
  assert.equal(legacyMerged.inventory.xPct, DEFAULT_HUD_LAYOUT.inventory.xPct);
  assert.equal(legacyMerged.grenade.xPct, DEFAULT_HUD_LAYOUT.grenade.xPct);
  assert.equal(legacyMerged.melee.xPct, DEFAULT_HUD_LAYOUT.melee.xPct);
  assert.equal(legacyMerged.joystickPos.xPct, DEFAULT_HUD_LAYOUT.joystickPos.xPct);

  // 2b. Verify all 9 tactical HUD PNG icons exist as 256x256 RGBA transparent PNGs
  const iconUrls = Object.values(HUD_ICON_PATHS);
  assert.equal(iconUrls.length, 9);
  for (const relUrl of iconUrls) {
    const absPath = path.join(process.cwd(), 'public', relUrl.replace(/^\//, ''));
    assert.ok(fs.existsSync(absPath), `Missing HUD icon PNG: ${absPath}`);
    const buf = fs.readFileSync(absPath);
    assert.equal(buf.readUInt32BE(0), 0x89504e47, `Invalid PNG header in ${relUrl}`);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const colorType = buf[25];
    assert.equal(width, 256, `${relUrl} width must be 256`);
    assert.equal(height, 256, `${relUrl} height must be 256`);
    assert.equal(colorType, 6, `${relUrl} must be RGBA (colorType 6) with alpha transparency`);
  }

  // 2c. Verify responsive HUD layout solver prevents overlaps and off-screen clipping across 16:9, 18:9, 19.5:9, 20:9, and Portrait
  const viewports = [
    { name: '16:9 mobile', width: 640, height: 360 },
    { name: '18:9 mobile', width: 720, height: 360 },
    { name: '19.5:9 mobile', width: 844, height: 390 },
    { name: '20:9 mobile', width: 800, height: 360 },
    { name: 'Portrait mobile', width: 390, height: 844 },
    { name: 'Desktop 16:9', width: 1280, height: 720 },
  ];
  for (const vp of viewports) {
    const solved = resolveResponsiveHudLayout({
      hudLayout: DEFAULT_HUD_LAYOUT,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      visibleKeys: [...TACTICAL_NINE_KEYS],
    });
    for (let i = 0; i < TACTICAL_NINE_KEYS.length; i++) {
      const a = solved.buttons[TACTICAL_NINE_KEYS[i]];
      const ra = a.diameterPx * 0.5;
      assert.ok(a.cx - ra >= 0 && a.cx + ra <= vp.width, `${vp.name}: ${a.key} clipped horizontally`);
      assert.ok(a.cy - ra >= 0 && a.cy + ra <= vp.height, `${vp.name}: ${a.key} clipped vertically`);
      assert.ok(a.hitDiameterPx > a.diameterPx, `${vp.name}: ${a.key} touch area must exceed visual diameter`);
      for (let j = i + 1; j < TACTICAL_NINE_KEYS.length; j++) {
        const b = solved.buttons[TACTICAL_NINE_KEYS[j]];
        const rb = b.diameterPx * 0.5;
        const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
        assert.ok(dist >= ra + rb + 1, `${vp.name}: ${a.key} overlaps ${b.key} (${dist.toFixed(1)} < ${(ra + rb).toFixed(1)})`);
      }
    }
  }

  // 3. EP gradually heals missing HP inside safe zone, and pauses outside safe zone
  const epTickInside = stepEnergyPointsConversion({
    ep: 50,
    hp: 70,
    maxHp: 100,
    dt: 2.0,
    outsideZone: false,
  });
  assert.ok(epTickInside.hp > 70 && epTickInside.ep < 50);

  const epTickOutside = stepEnergyPointsConversion({
    ep: 50,
    hp: 70,
    maxHp: 100,
    dt: 2.0,
    outsideZone: true,
  });
  assert.equal(epTickOutside.hp, 70);
  assert.equal(epTickOutside.ep, 50);

  // 4. Consumable healing (Medkit & Bandage) reduces count and increases both HP & EP
  const med = applyConsumableHeal({
    kind: 'medkit',
    hp: 35,
    maxHp: 100,
    ep: 40,
    maxEp: 200,
    count: 2,
  });
  assert.equal(med.applied, true);
  assert.equal(med.count, 1);
  assert.equal(med.hp, 95);
  assert.equal(med.ep, 65);

  const band = applyConsumableHeal({
    kind: 'bandage',
    hp: 85,
    maxHp: 100,
    ep: 190,
    maxEp: 200,
    count: 3,
  });
  assert.equal(band.applied, true);
  assert.equal(band.count, 2);
  assert.equal(band.hp, 100);
  assert.equal(band.ep, 200);

  // 5. Zone distance & compass heading (yaw=0 -> North 0 deg, yaw=-PI/2 -> East 90 deg)
  const zone: SafeZoneState = {
    phase: 1,
    centerX: 0,
    centerZ: 0,
    currentRadius: 120,
    targetRadius: 80,
    nextCenterX: 100,
    nextCenterZ: 0,
    phaseTimeRemaining: 15,
    isShrinking: false,
    damagePerSecond: 2,
  };
  const navNorth = computeZoneDistanceAndHeading({
    playerX: -60,
    playerZ: 0,
    playerYaw: 0,
    zone,
  });
  assert.equal(navNorth.compassHeadingDeg, 0);
  assert.equal(navNorth.distanceToSafeEdgeMeters, 0);
  assert.equal(navNorth.distanceToNextZoneMeters, 80);

  const navEast = computeZoneDistanceAndHeading({
    playerX: 0,
    playerZ: 0,
    playerYaw: -Math.PI / 2,
    zone,
  });
  assert.ok(Math.abs(navEast.compassHeadingDeg - 90) < 0.01);
});

test('verifyFirebaseIdToken cryptographically validates RS256 tokens and rejects expired, wrong-audience, and tampered JWTs', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj))
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

  const signJwt = (header: Record<string, unknown>, payload: Record<string, unknown>) => {
    const h = b64url(header);
    const p = b64url(payload);
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${h}.${p}`);
    signer.end();
    const sig = signer
      .sign(privateKey)
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    return `${h}.${p}.${sig}`;
  };

  const projectId = 'gen-lang-client-0055092992';
  const nowSec = Math.floor(Date.now() / 1000);
  const certs = { test_kid_1: publicKey };

  // 1. Valid token succeeds
  const validJwt = signJwt(
    { alg: 'RS256', kid: 'test_kid_1' },
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_survivor_77',
      email: 'survivor@example.com',
      iat: nowSec - 10,
      exp: nowSec + 3600,
      auth_time: nowSec - 10,
      firebase: { sign_in_provider: 'google.com' },
    }
  );
  const verified = await verifyFirebaseIdToken(validJwt, projectId, certs);
  assert.equal(verified.uid, 'uid_survivor_77');
  assert.equal(verified.email, 'survivor@example.com');
  assert.equal(verified.provider, 'google.com');

  // 2. Expired token rejects
  const expiredJwt = signJwt(
    { alg: 'RS256', kid: 'test_kid_1' },
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_survivor_77',
      iat: nowSec - 7200,
      exp: nowSec - 60,
    }
  );
  await assert.rejects(() => verifyFirebaseIdToken(expiredJwt, projectId, certs), /kedaluwarsa/);

  // 3. Wrong audience rejects
  const wrongAudJwt = signJwt(
    { alg: 'RS256', kid: 'test_kid_1' },
    {
      aud: 'other-project-id',
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_survivor_77',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    }
  );
  await assert.rejects(() => verifyFirebaseIdToken(wrongAudJwt, projectId, certs), /Audience/);

  // 4. Tampered signature rejects
  const parts = validJwt.split('.');
  const tamperedJwt = `${parts[0]}.${parts[1]}.tampered_sig_abc123`;
  await assert.rejects(() => verifyFirebaseIdToken(tamperedJwt, projectId, certs), /Tanda tangan/);
});

test('mergeGuestCacheIntoFreshProfile preserves guest progression on upgrade and isolates non-guest caches', () => {
  const freshPermanent: PlayerProfile = {
    ...makeTestProfile(),
    uid: 'google_uid_999',
    isGuest: false,
    authProvider: 'google',
    nickname: 'GooglePro',
    level: 1,
    coins: 4500,
    diamonds: 350,
    rankPoints: 180,
    rankTier: 'Bronze',
  };

  const guestCache: PlayerProfile = {
    ...makeTestProfile(),
    uid: 'guest_local_123',
    isGuest: true,
    authProvider: 'guest',
    nickname: 'GuestRanger',
    level: 7,
    xp: 240,
    coins: 12800,
    diamonds: 920,
    rankPoints: 1620,
    rankTier: 'Platinum',
    totalMatches: 5,
    totalWins: 2,
    totalEliminations: 19,
    ownedItems: ['char_kael', 'top_vanguard', 'char_nyx', 'top_shadow_strike'],
    equipped: {
      ...makeTestProfile().equipped,
      characterId: 'char_nyx',
      topId: 'top_shadow_strike',
    },
  };

  const upgraded = mergeGuestCacheIntoFreshProfile(freshPermanent, guestCache);
  assert.equal(upgraded.uid, 'google_uid_999');
  assert.equal(upgraded.isGuest, false);
  assert.equal(upgraded.authProvider, 'google');
  assert.equal(upgraded.nickname, 'GooglePro');
  assert.equal(upgraded.level, 7);
  assert.equal(upgraded.coins, 12800);
  assert.equal(upgraded.diamonds, 920);
  assert.equal(upgraded.rankPoints, 1620);
  assert.equal(upgraded.rankTier, 'Platinum');
  assert.ok(upgraded.ownedItems.includes('char_nyx'));
  assert.ok(upgraded.ownedItems.includes('top_shadow_strike'));
  assert.equal(upgraded.equipped.characterId, 'char_nyx');

  // Non-guest previous session must never leak into a different permanent account
  const nonGuestOtherCache: PlayerProfile = { ...guestCache, isGuest: false, authProvider: 'facebook' };
  const isolated = mergeGuestCacheIntoFreshProfile(freshPermanent, nonGuestOtherCache);
  assert.equal(isolated.level, 1);
  assert.equal(isolated.coins, 4500);
  assert.equal(isolated.ownedItems.length, 2);
});

test('every catalog item, character, weapon, scope, currency, ticket, and loot has a valid matching PNG asset', () => {
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const publicDir = path.resolve(process.cwd(), 'public');
  const expectedAssetPaths = new Set<string>();

  for (const item of CATALOG_ITEMS) {
    assert.equal(item.image, getItemImagePath(item.id), `Catalog item ${item.id} image mismatch`);
    assert.ok(item.image.endsWith('.png'), `Catalog item ${item.id} must use .png`);
    expectedAssetPaths.add(item.image);
  }

  for (const charDef of CHARACTERS) {
    assert.equal(charDef.image, getItemImagePath(charDef.id), `Character ${charDef.id} image mismatch`);
    expectedAssetPaths.add(charDef.image);
  }

  for (const weapon of Object.values(WEAPONS)) {
    assert.equal(weapon.image, getItemImagePath(weapon.id), `Weapon ${weapon.id} image mismatch`);
    expectedAssetPaths.add(weapon.image);
  }

  for (const scope of Object.values(SCOPES)) {
    assert.equal(scope.image, getItemImagePath(scope.id), `Scope ${scope.id} image mismatch`);
    expectedAssetPaths.add(scope.image);
  }

  const auxiliaryIds = [
    'currency_coins',
    'currency_diamonds',
    'ticket_gold',
    'ticket_diamond',
    'ticket_event',
    'loot_medkit',
    'loot_bandage',
    'loot_ammo',
    'loot_armor',
    'loot_helmet',
    'loot_backpack',
    'loot_crate',
  ];
  for (const auxId of auxiliaryIds) {
    expectedAssetPaths.add(getItemImagePath(auxId));
  }

  for (const relWebPath of expectedAssetPaths) {
    const absPath = path.join(publicDir, relWebPath.replace(/^\//, ''));
    assert.ok(fs.existsSync(absPath), `Missing PNG file: ${absPath}`);
    const head = fs.readFileSync(absPath).subarray(0, 8);
    assert.ok(head.equals(pngSignature), `Invalid PNG signature in: ${absPath}`);
  }
});

test('island-contour sea boundary frees all land/headlands/beaches and keeps player & camera inside sea perimeter', () => {
  // Sample all 360 degrees around the island to verify boundary strictly exceeds shoreline by WORLD_SEA_BOUNDARY_OFFSET
  let maxCoastFound = 0;
  for (let deg = 0; deg < 360; deg += 5) {
    const rad = (deg * Math.PI) / 180;
    const ux = Math.cos(rad);
    const uz = Math.sin(rad);
    const coastR = getIslandCoastRadiusAt(ux * 170, uz * 170);
    if (coastR > maxCoastFound) maxCoastFound = coastR;
    const seaLimitAtCoast = getWorldSeaBoundaryRadiusAt(ux * 170, uz * 170);
    assert.ok(
      Math.abs(seaLimitAtCoast - (coastR + WORLD_SEA_BOUNDARY_OFFSET)) < 0.01,
      `Sea boundary (${seaLimitAtCoast.toFixed(2)}) must match coastline + offset (${(coastR + WORLD_SEA_BOUNDARY_OFFSET).toFixed(2)}) at ${deg}deg`
    );
    const seaLimit = getWorldSeaBoundaryRadiusAt(ux * 210, uz * 210);
    assert.ok(
      seaLimit >= coastR + 50,
      `Sea boundary (${seaLimit.toFixed(2)}) must sit far outside coastline (${coastR.toFixed(2)}) at ${deg}deg`
    );

    // Every headland beach edge (even past old 166m limit) must move freely without invisible wall clamping
    const beachR = coastR - 2;
    const pushBeach = resolveCircleColliderPush(
      ux * beachR,
      groundHeightAt(ux * beachR, uz * beachR),
      uz * beachR,
      0.55,
      1.78,
      [],
      getWorldSeaBoundaryRadiusAt
    );
    assert.equal(pushBeach.collided, false, `Beach at r=${beachR.toFixed(1)} (${deg}deg) must not hit an invisible land wall`);

    // Attempting to walk/drive far past the sea perimeter is clamped smoothly along the island-contour boundary
    const farOutR = seaLimit + 40;
    const pushSea = resolveCircleColliderPush(
      ux * farOutR,
      OCEAN_WATER_LEVEL,
      uz * farOutR,
      0.55,
      1.78,
      [],
      getWorldSeaBoundaryRadiusAt
    );
    assert.equal(pushSea.collided, true);
    const clampedDist = Math.hypot(pushSea.x, pushSea.z);
    const exactSeaLimit = getWorldSeaBoundaryRadiusAt(pushSea.x, pushSea.z);
    assert.ok(
      Math.abs(clampedDist - exactSeaLimit) < 0.25,
      `Sea boundary clamp expected ~${exactSeaLimit.toFixed(2)}, got ${clampedDist.toFixed(2)}`
    );
  }
  assert.ok(maxCoastFound > 175, 'Island headlands should extend past 175m and remain fully explorable');

  // Camera near sea boundary stays inside perimeter and above ocean water level
  const pivot = { x: 215, y: OCEAN_WATER_LEVEL + 0.6, z: 0 };
  const desiredOut = { x: 270, y: OCEAN_WATER_LEVEL - 1.2, z: 0 };
  const cam = resolveCameraObstruction(
    pivot,
    desiredOut,
    [],
    groundHeightAt,
    0.45,
    getWorldSeaBoundaryRadiusAt,
    OCEAN_WATER_LEVEL
  );
  const maxAllowedCamR = getWorldSeaBoundaryRadiusAt(cam.x, cam.z);
  assert.ok(Math.hypot(cam.x, cam.z) <= maxAllowedCamR, 'Camera must not pierce outside world sea boundary');
  assert.ok(cam.y >= OCEAN_WATER_LEVEL + 0.4, 'Camera must never dip underwater');

  // clampToWorldSeaBoundary leaves inland & coastal points untouched and clamps offshore excess smoothly
  const inland = clampToWorldSeaBoundary(4, -12, 0.5);
  assert.equal(inland.clamped, false);
  const offshore = clampToWorldSeaBoundary(0, 320, 1.0);
  assert.equal(offshore.clamped, true);
  assert.ok(offshore.z < 260 && offshore.z > 180);
});

test('Indonesia server lock, experience tier bot difficulty, bot loot scavenging, and obstacle jump logic work reliably', () => {
  // All legacy/arbitrary regions normalize strictly to Indonesia ('ID')
  assert.equal(normalizeServerRegion(undefined), 'ID');
  assert.equal(normalizeServerRegion('ASIA'), 'ID');
  assert.equal(normalizeServerRegion('EU'), 'ID');
  assert.equal(normalizeServerRegion('NA'), 'ID');
  assert.equal(normalizeServerRegion('SA'), 'ID');
  assert.equal(getMatchmakingQueueKey('Classic', 'Squad', 'ID'), 'Classic:Squad:ID');

  // Onboarding experience tier maps to initial bot difficulty
  assert.equal(normalizeExperienceLevel('beginner'), 'beginner');
  assert.equal(normalizeExperienceLevel('intermediate'), 'intermediate');
  assert.equal(normalizeExperienceLevel('advanced'), 'advanced');
  assert.equal(normalizeExperienceLevel('invalid'), 'beginner');
  assert.equal(getBotDifficultyForExperience('beginner'), 'Easy');
  assert.equal(getBotDifficultyForExperience('intermediate'), 'Normal');
  assert.equal(getBotDifficultyForExperience('advanced'), 'Hard');

  // Guest upgrade preserves onboarding completion & experience level
  const fresh: PlayerProfile = {
    ...makeTestProfile(),
    uid: 'google_id_player',
    onboardingCompleted: false,
    experienceLevel: 'beginner',
  };
  const guestDone: PlayerProfile = {
    ...makeTestProfile(),
    uid: 'guest_id_1',
    isGuest: true,
    authProvider: 'guest',
    onboardingCompleted: true,
    experienceLevel: 'intermediate',
  };
  const upgraded = mergeGuestCacheIntoFreshProfile(fresh, guestDone);
  assert.equal(upgraded.onboardingCompleted, true);
  assert.equal(upgraded.experienceLevel, 'intermediate');

  // Bot loot scavenging prefers higher-value weapon/crate over ammo at similar distance
  const bestLoot = findNearestBotLoot({
    botPos: { x: 0, z: 0 },
    lootItems: [
      { id: 'loot_ammo_1', x: 5, z: 0, kind: 'ammo' },
      { id: 'loot_wpn_1', x: 8, z: 0, kind: 'weapon' },
      { id: 'loot_far', x: 40, z: 0, kind: 'crate' },
    ],
    maxDistance: 20,
  });
  assert.ok(bestLoot);
  assert.equal(bestLoot.id, 'loot_wpn_1');

  // Bot obstacle jump detection triggers only for low obstacles directly ahead
  const lowCurb: ColliderBox[] = [
    { minX: -1, maxX: 1, minZ: -2.2, maxZ: -0.6, minY: 0, maxY: 0.9, walkable: true, tag: 'curb' },
  ];
  const tallWall: ColliderBox[] = [
    { minX: -2, maxX: 2, minZ: -2.2, maxZ: -0.6, minY: 0, maxY: 4.5, walkable: false, tag: 'wall' },
  ];
  assert.equal(
    shouldBotJumpObstacle({ botPos: { x: 0, y: 0, z: 0 }, moveDirX: 0, moveDirZ: -1, colliders: lowCurb }),
    true
  );
  assert.equal(
    shouldBotJumpObstacle({ botPos: { x: 0, y: 0, z: 0 }, moveDirX: 0, moveDirZ: -1, colliders: tallWall }),
    false
  );
  assert.equal(
    shouldBotJumpObstacle({ botPos: { x: 0, y: 0, z: 0 }, moveDirX: 1, moveDirZ: 0, colliders: lowCurb }),
    false
  );
});


