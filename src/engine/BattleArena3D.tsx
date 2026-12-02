import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { CHARACTERS, WEAPONS } from '../game/catalog';
import {
  BERMUDA_BOT_PATROL_WAYPOINTS,
  BERMUDA_REGIONS,
  OCEAN_WATER_LEVEL,
  clampToWorldSeaBoundary,
  getBermudaRegionAt,
  getWorldSeaBoundaryRadiusAt,
} from '../game/bermudaMap';
import {
  BotAiBrain,
  computeBotHitChance,
  computeBotShotDamage,
  getBotDifficultyConfig,
  pickNextPatrolPoint,
  shouldBotJumpObstacle,
  stepBotAiBrain,
} from '../game/botAi';
import {
  applyConsumableHeal,
  attachScopeToWeaponSlot,
  computeWeaponDamage,
  computeZoneDistanceAndHeading,
  detachScopeFromWeaponSlot,
  getBackpackCapacity,
  getEffectiveAdsZoom,
  getScopeSensitivityMultiplier,
  isOutsideSafeZone,
  isScopeCompatible,
  pickBestCompatibleScope,
  SAFE_ZONE_PHASES,
  stepEnergyPointsConversion,
  stepSafeZone,
} from '../game/rules';
import {
  ActiveWeaponSlot,
  CombatantSnapshot,
  ConnectionStatus,
  GameMode,
  LootItemWorld,
  MatchHudSnapshot,
  PartyMember,
  PlayerProfile,
  SafeZoneState,
  ScopeId,
} from '../game/types';
import {
  AdaptivePerformanceController,
  getGraphicsPresetConfig,
  isLowQualityPreset,
} from '../game/performance';
import { audioSys } from '../services/audioSystem';
import {
  CombatDamageEvent,
  CombatEliminatedEvent,
  CombatFiredEvent,
  multiplayer,
} from '../services/multiplayerClient';
import {
  ColliderBox,
  testBareboneHitbox,
  validateSafeDismountPosition,
  validateSpawnPosition,
} from './collision';
import {
  getWalkableFloorHeightSpatial,
  raycastCollidersAndGroundSpatial,
  resolveCameraObstructionSpatial,
  resolveCircleColliderPushSpatial,
  resolveWaterCollisionSpatial,
} from './spatialGrid';
import {
  afterDraw,
  applyRuntimeRendererSettings,
  createConfiguredRenderer,
  detectSoftwareWebGL,
  getEffectiveTextureSize,
} from './threeHelpers';
import { createDynamicSkyboxController } from './skyboxSystem';
import {
  CharacterRig,
  createBuggyMesh,
  createCharacterRig,
  createParachuteMesh,
  createTransportAircraftMesh,
  createWeaponMesh,
  disposeObject3D,
  updateCharacterPose,
} from './threeModels';
import { buildBattleIslandWorld, groundHeightAt, waterHeightAt } from './worldBuilder';

export interface ArenaControlBridge {
  moveX: number;
  moveY: number;
  aimDeltaX: number;
  aimDeltaY: number;
  firing: boolean;
  aiming: boolean;
  sprintHeld: boolean;
  jumpRequested: boolean;
  jumpFromPlaneRequested: boolean;
  deployParachuteRequested: boolean;
  crouchRequested: boolean;
  proneRequested: boolean;
  reloadRequested: boolean;
  interactRequested: boolean;
  switchSlotRequested: number | null;
  attachScopeRequested: ScopeId | null;
  detachScopeRequested: boolean;
  useMedkitRequested: boolean;
  useBandageRequested: boolean;
  throwGrenadeRequested: boolean;
  quickMeleeRequested?: boolean;
  mapMarker?: { x: number; z: number } | null;
}

export interface ServerMatchLiveState {
  aliveCount: number;
  totalCount: number;
  lastSnapshotTs: number;
  serverOffsetMs: number;
  localSnap: CombatantSnapshot | null;
}

export interface PendingCombatEvents {
  fired: CombatFiredEvent[];
  damage: CombatDamageEvent[];
  eliminated: CombatEliminatedEvent[];
}

interface BattleArena3DProps {
  profile: PlayerProfile;
  mode: GameMode;
  teamSize: 'Solo' | 'Duo' | 'Squad';
  matchSeed: number;
  flightPath: {
    startX: number;
    startZ: number;
    endX: number;
    endZ: number;
    altitude: number;
    durationSec: number;
  } | null;
  partyMembers: PartyMember[];
  localTeamId: string;
  paused: boolean;
  controlBridgeRef: React.MutableRefObject<ArenaControlBridge>;
  remoteCombatantsRef: React.MutableRefObject<Map<string, CombatantSnapshot>>;
  remoteHistoryRef: React.MutableRefObject<Map<string, CombatantSnapshot[]>>;
  serverSafeZoneRef: React.MutableRefObject<SafeZoneState | null>;
  serverMatchStateRef: React.MutableRefObject<ServerMatchLiveState | null>;
  connectionStatusRef: React.MutableRefObject<ConnectionStatus>;
  pendingCombatEventsRef: React.MutableRefObject<PendingCombatEvents>;
  takenLootIdsRef: React.MutableRefObject<Set<string>>;
  initialRejoinState?: {
    combatants: CombatantSnapshot[];
    matchElapsedSec: number;
    safeZone?: SafeZoneState;
  } | null;
  onHudUpdate: (snapshot: MatchHudSnapshot) => void;
  onMatchEnd: (result: {
    won: boolean;
    placement: number;
    totalPlayers: number;
    eliminations: number;
    damageDealt: number;
    survivalSeconds: number;
  }) => void;
}

interface BotActor {
  id: string;
  nickname: string;
  teamId: string;
  isFriendly: boolean;
  policy: 'flanker' | 'marksman' | 'zonerunner';
  rig: CharacterRig;
  x: number;
  y: number;
  vy: number;
  grounded: boolean;
  z: number;
  yaw: number;
  hp: number;
  maxHp: number;
  armor: number;
  helmet: number;
  stance: 'stand' | 'crouch' | 'downed' | 'eliminated';
  weaponId: string;
  kills: number;
  koTimer: number;
  respawnTimer: number;
  brain: BotAiBrain;
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _mat = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();

export const BattleArena3D: React.FC<BattleArena3DProps> = ({
  profile,
  mode,
  teamSize: _teamSize,
  matchSeed,
  flightPath,
  partyMembers: _partyMembers,
  localTeamId,
  paused,
  controlBridgeRef,
  remoteCombatantsRef,
  remoteHistoryRef,
  serverSafeZoneRef,
  serverMatchStateRef,
  connectionStatusRef,
  pendingCombatEventsRef,
  takenLootIdsRef,
  initialRejoinState,
  onHudUpdate,
  onMatchEnd,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const pausedRef = useRef(paused);
  const profileRef = useRef(profile);
  const hudCbRef = useRef(onHudUpdate);
  const endCbRef = useRef(onMatchEnd);

  pausedRef.current = paused;
  profileRef.current = profile;
  hudCbRef.current = onHudUpdate;
  endCbRef.current = onMatchEnd;

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareWebGL();
    const s = profileRef.current.settings;
    const presetCfg = getGraphicsPresetConfig(s.graphicsPreset);
    const lowQ = isLowQualityPreset(s);
    const adaptiveCtrl = new AdaptivePerformanceController(s);
    const renderer = createConfiguredRenderer(container, s, isSoftwareGl);

    const scene = new THREE.Scene();
    const fogNear = Math.max(85, s.renderDistance * 0.45);
    const fogFar = Math.max(290, s.renderDistance * 1.55);
    const fog = new THREE.Fog(0xd8d6c7, fogNear, fogFar);
    scene.fog = fog;

    const skyboxController = createDynamicSkyboxController(scene, renderer, isSoftwareGl, s);
    const scratchPlayerPos = new THREE.Vector3();

    const camera = new THREE.PerspectiveCamera(
      62,
      (container.clientWidth || window.innerWidth) / (container.clientHeight || window.innerHeight),
      0.15,
      Math.max(2800, s.renderDistance * 6)
    );

    // Warm Sun Key + Cool Hemisphere Fill
    const hemi = new THREE.HemisphereLight(0xa5cbf0, 0x3b3d38, 0.78);
    scene.add(hemi);

    const sunLight = new THREE.DirectionalLight(0xfff1d6, 1.85);
    sunLight.position.set(55, 85, 40);
    const baseShadowsWanted = !isSoftwareGl && !lowQ && s.shadowQuality !== 'Off';
    sunLight.castShadow = baseShadowsWanted;
    const shadowMapRes =
      s.shadowQuality === 'High' ? 2048 : s.shadowQuality === 'Medium' ? 1024 : 512;
    sunLight.shadow.mapSize.set(shadowMapRes, shadowMapRes);
    const sd = lowQ ? 45 : 70;
    sunLight.shadow.camera.left = -sd;
    sunLight.shadow.camera.right = sd;
    sunLight.shadow.camera.top = sd;
    sunLight.shadow.camera.bottom = -sd;
    sunLight.shadow.camera.near = 5;
    sunLight.shadow.camera.far = 210;
    sunLight.shadow.bias = -0.0005;
    scene.add(sunLight);
    scene.add(sunLight.target);

    // Build Bermuda Battle Royale Island scaled to Device / Graphics Preset
    const world = buildBattleIslandWorld(scene, renderer, matchSeed, {
      textureSize: getEffectiveTextureSize(s, isSoftwareGl),
      terrainSegs: presetCfg.terrainSegments,
      enableShadows: baseShadowsWanted,
      lowEndMode: lowQ,
      renderDistance: s.renderDistance,
    });
    const safeBuggySpawn = validateSpawnPosition(
      world.buggyPos.x,
      world.buggyPos.z,
      2.1,
      world.colliders,
      groundHeightAt,
      0.3
    );
    world.buggyPos.set(safeBuggySpawn.x, safeBuggySpawn.y, safeBuggySpawn.z);
    world.buggyGroup.position.copy(world.buggyPos);
    const buggyMesh = createBuggyMesh(profileRef.current.equipped.vehicleId);
    world.buggyGroup.add(buggyMesh);

    const activeFlight = flightPath || {
      startX: -140,
      startZ: 120,
      endX: 140,
      endZ: -120,
      altitude: 84,
      durationSec: 18,
    };

    const isOnlinePvp = mode !== 'Training Ground';
    const rejoinLocal = initialRejoinState?.combatants?.find(
      (c) => (c.uid ?? c.id) === profileRef.current.uid
    );
    const isDropMatch =
      isOnlinePvp && (!rejoinLocal?.dropPhase || rejoinLocal.dropPhase === 'aircraft');
    const aircraftRig = createTransportAircraftMesh();
    aircraftRig.group.visible = isDropMatch;
    aircraftRig.group.position.set(activeFlight.startX, activeFlight.altitude, activeFlight.startZ);
    const planeYaw = Math.atan2(
      activeFlight.endX - activeFlight.startX,
      activeFlight.endZ - activeFlight.startZ
    );
    aircraftRig.group.rotation.y = planeYaw;
    scene.add(aircraftRig.group);

    let dropPhase: 'aircraft' | 'skydiving' | 'parachute' | 'grounded' =
      rejoinLocal?.dropPhase || (isDropMatch ? 'aircraft' : 'grounded');
    let introElapsed = initialRejoinState?.matchElapsedSec || 0;
    let voicePlayed = Boolean(rejoinLocal && rejoinLocal.dropPhase !== 'aircraft');

    // Build Local Player Rig (Barebone Anatomical Skeleton)
    const playerRig = createCharacterRig(profileRef.current.equipped, false);
    const parachuteMesh = createParachuteMesh(profileRef.current.equipped.parachuteId);
    parachuteMesh.visible = dropPhase === 'parachute';
    playerRig.bodyPivot.add(parachuteMesh);

    const validatedGroundStart = validateSpawnPosition(
      rejoinLocal ? rejoinLocal.x : 0,
      rejoinLocal ? rejoinLocal.z : 14,
      0.75,
      world.colliders,
      groundHeightAt,
      0.25
    );
    const playerStart = rejoinLocal
      ? { x: rejoinLocal.x, z: rejoinLocal.z }
      : isDropMatch
      ? { x: activeFlight.startX, z: activeFlight.startZ }
      : { x: validatedGroundStart.x, z: validatedGroundStart.z };
    const playerState = {
      x: playerStart.x,
      y: rejoinLocal
        ? rejoinLocal.y
        : isDropMatch
        ? activeFlight.altitude - 1.5
        : validatedGroundStart.y,
      z: playerStart.z,
      vy: 0,
      yaw: rejoinLocal ? rejoinLocal.yaw : isDropMatch ? planeYaw + Math.PI : Math.PI,
      pitch: rejoinLocal?.pitch ?? 0.14,
      hp: rejoinLocal ? rejoinLocal.hp : 100,
      maxHp: 100,
      ep: mode === 'Training Ground' ? 200 : 120,
      maxEp: 200,
      armor: rejoinLocal ? rejoinLocal.armor : mode === 'Training Ground' ? 80 : 0,
      armorTier: mode === 'Training Ground' ? 2 : 0,
      helmet: rejoinLocal ? rejoinLocal.helmet : mode === 'Training Ground' ? 60 : 0,
      helmetTier: mode === 'Training Ground' ? 2 : 0,
      backpackTier: 1,
      medkits: 1,
      bandages: 3,
      throwables: 2,
      stamina: 100,
      stance: (rejoinLocal?.stance === 'crouch' || rejoinLocal?.stance === 'prone'
        ? rejoinLocal.stance
        : 'stand') as 'stand' | 'crouch' | 'prone' | 'downed' | 'driving',
      grounded: dropPhase === 'grounded',
      inVehicle: false,
      isSprinting: false,
      kills: rejoinLocal?.kills ?? 0,
      damageDealt: rejoinLocal?.damageDealt ?? 0,
      distancePhase: 0,
      stepTimer: 0,
      lastFireAt: 0,
      reloadingUntil: 0,
      reloadDurationMs: 1600,
      reviveTargetId: null as string | null,
      reviveProgress: 0,
      scopeInventory: (mode === 'Training Ground'
        ? ['scope_2x', 'scope_3x']
        : []) as ScopeId[],
      weapons: [
        {
          weaponId: mode === 'Training Ground' ? 'vx47' : 'p22',
          ammoInMag: mode === 'Training Ground' ? 30 : 15,
          reserveAmmo: mode === 'Training Ground' ? 150 : 60,
          scopeId: (mode === 'Training Ground' ? 'scope_1x' : 'none') as ScopeId,
        },
        {
          weaponId: mode === 'Training Ground' ? 'longbow9' : 'kestrel9',
          ammoInMag: mode === 'Training Ground' ? 5 : 36,
          reserveAmmo: mode === 'Training Ground' ? 30 : 72,
          scopeId: (mode === 'Training Ground' ? 'scope_4x' : 'none') as ScopeId,
        },
        { weaponId: 'carbon_blade', ammoInMag: 1, reserveAmmo: 0, scopeId: 'none' as ScopeId },
        { weaponId: 'pulse_frag', ammoInMag: 2, reserveAmmo: 2, scopeId: 'none' as ScopeId },
      ] as ActiveWeaponSlot[],
      activeSlotIndex: 0,
    };

    const EQUIP_DURATION = 0.36;
    let equipTimer = 0;
    let adsTransition = 0;

    let equippedWeaponMesh = createWeaponMesh(
      playerState.weapons[playerState.activeSlotIndex].weaponId,
      profileRef.current.equipped.weaponSkinId,
      playerState.weapons[playerState.activeSlotIndex].scopeId || 'none'
    );
    playerRig.weaponMount.add(equippedWeaponMesh);
    playerRig.root.position.set(playerState.x, playerState.y, playerState.z);
    playerRig.root.visible = dropPhase !== 'aircraft';
    scene.add(playerRig.root);

    const swapPlayerWeaponMesh = (weaponId: string, scopeId: ScopeId = 'none') => {
      playerRig.weaponMount.remove(equippedWeaponMesh);
      disposeObject3D(equippedWeaponMesh);
      equippedWeaponMesh = createWeaponMesh(weaponId, profileRef.current.equipped.weaponSkinId, scopeId);
      playerRig.weaponMount.add(equippedWeaponMesh);
      equipTimer = EQUIP_DURATION;
    };

    // Pooled Tracer / Impact Particles (InstancedMesh) scaled by device tier + adaptive performance
    const PARTICLE_POOL = presetCfg.maxParticlePool;
    const particleGeo = new THREE.BoxGeometry(0.14, 0.14, 0.14);
    const particleMat = new THREE.MeshBasicMaterial({ color: 0xfbbf24 });
    const particleInst = new THREE.InstancedMesh(particleGeo, particleMat, PARTICLE_POOL);
    particleInst.frustumCulled = false;
    scene.add(particleInst);

    const particles = Array.from({ length: PARTICLE_POOL }, () => ({
      active: false,
      x: 0,
      y: -50,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      life: 0,
      maxLife: 0.3,
      scale: 1,
    }));
    let particleCursor = 0;

    const spawnParticles = (x: number, y: number, z: number, count: number, speed: number, scale = 1) => {
      const densityScale = adaptiveCtrl.getEffectiveParticleScale(profileRef.current.settings.particleDensity);
      const scaledCount = Math.max(1, Math.round(count * densityScale));
      for (let i = 0; i < scaledCount; i++) {
        const p = particles[particleCursor];
        particleCursor = (particleCursor + 1) % PARTICLE_POOL;
        p.active = true;
        p.x = x;
        p.y = y;
        p.z = z;
        p.vx = (Math.random() - 0.5) * speed;
        p.vy = Math.random() * speed * 0.7;
        p.vz = (Math.random() - 0.5) * speed;
        p.life = 0.28 + Math.random() * 0.25;
        p.maxLife = p.life;
        p.scale = scale;
      }
    };

    // Active thrown grenades
    const grenades: {
      mesh: THREE.Mesh;
      x: number;
      y: number;
      z: number;
      vx: number;
      vy: number;
      vz: number;
      fuse: number;
    }[] = [];

    // Spawn [BOT] targets ONLY in Training Ground practice mode (0 bots in Classic/Ranked PvP)
    const bots: BotActor[] = [];
    const totalBots = mode === 'Training Ground' ? 8 : 0;
    const weaponPool = ['vx47', 'kestrel9', 'brimstone12', 'longbow9'];
    const policies: BotActor['policy'][] = ['flanker', 'marksman', 'zonerunner'];
    const botNames = [
      'Target_Alpha', 'Target_Bravo', 'Target_Charlie', 'Target_Delta',
      'Target_Echo', 'Target_Foxtrot', 'Target_Golf', 'Target_Hotel',
    ];

    for (let i = 0; i < totalBots; i++) {
      const ang = (i * 1.97) % (Math.PI * 2);
      const offsetDist = 24 + (i % 3) * 10;
      const rawBx = Math.cos(ang) * offsetDist;
      const rawBz = Math.sin(ang) * offsetDist;
      const safeBotPos = validateSpawnPosition(rawBx, rawBz, 0.7, world.colliders, groundHeightAt, 0.25);
      const bx = safeBotPos.x;
      const bz = safeBotPos.z;
      const by = safeBotPos.y;
      const charDef = CHARACTERS[i % CHARACTERS.length];
      const wId = weaponPool[i % weaponPool.length];

      const rig = createCharacterRig(
        {
          ...profileRef.current.equipped,
          characterId: charDef.id,
          topId: i % 2 === 0 ? 'top_crimson_warden' : 'top_vanguard',
        },
        false
      );
      rig.weaponMount.add(createWeaponMesh(wId, 'wskin_factory', i % 3 === 0 ? 'scope_2x' : 'none'));
      rig.root.position.set(bx, by, bz);
      scene.add(rig.root);

      const initialPatrol = pickNextPatrolPoint(
        BERMUDA_BOT_PATROL_WAYPOINTS,
        { x: bx, z: bz },
        ((i * 0.29 + 0.13) % 1)
      );

      bots.push({
        id: `bot_${i}`,
        nickname: `[BOT] ${botNames[i % botNames.length]}`,
        teamId: `bot_team_${i}`,
        isFriendly: false,
        policy: policies[i % policies.length],
        rig,
        x: bx,
        y: by,
        vy: 0,
        grounded: true,
        z: bz,
        yaw: ang + Math.PI,
        hp: 100,
        maxHp: 100,
        armor: i % 3 === 0 ? 45 : 20,
        helmet: i % 4 === 0 ? 35 : 0,
        stance: 'stand',
        weaponId: wId,
        kills: 0,
        koTimer: 0,
        respawnTimer: 0,
        brain: {
          aiState: 'patrol',
          patrolTarget: initialPatrol,
          patrolWaitTimer: 0.4 + (i % 3) * 0.4,
          relocateTimer: 10 + (i % 5) * 3,
          reactionTimer: 0,
          attackPauseTimer: 0.4,
          fireCooldown: 0.6 + (i % 4) * 0.3,
          alerted: false,
          lastKnownTarget: null,
          memoryTimer: 0,
          coverTarget: null,
          coverTimer: 0,
          recentDamageTaken: 0,
          strafeDir: i % 2 === 0 ? 1 : -1,
          strafeTimer: 1.5 + (i % 3) * 0.5,
        },
      });
    }

    // 3D Tactical Map Marker Beacon (when player pins a location on Bermuda Full Map)
    const markerGroup = new THREE.Group();
    markerGroup.visible = false;
    const markerBeam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18, 0.42, 46, 12, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0xf59e0b,
        transparent: true,
        opacity: 0.34,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    markerBeam.position.y = 23;
    const markerRing = new THREE.Mesh(
      new THREE.RingGeometry(0.9, 1.35, 24),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24, side: THREE.DoubleSide })
    );
    markerRing.rotation.x = -Math.PI / 2;
    markerRing.position.y = 0.28;
    markerGroup.add(markerBeam, markerRing);
    scene.add(markerGroup);

    // Remote human player rigs & interpolation state (synced via WebSocket)
    interface RemoteVisualActor {
      rig: CharacterRig;
      parachute: THREE.Group;
      weaponId: string;
      scopeId: ScopeId;
      koTimer: number;
      lastX: number;
      lastZ: number;
      distancePhase: number;
    }
    const remoteActors = new Map<string, RemoteVisualActor>();
    const interpolatedRemotes = new Map<string, CombatantSnapshot>();

    // Safe Zone state (overridden by server in Classic/Ranked)
    let safeZone: SafeZoneState = initialRejoinState?.safeZone
      ? { ...initialRejoinState.safeZone }
      : {
          phase: 1,
          centerX: 0,
          centerZ: 0,
          currentRadius: 190,
          targetRadius: SAFE_ZONE_PHASES[0].radius,
          nextCenterX: 12,
          nextCenterZ: -10,
          phaseTimeRemaining: SAFE_ZONE_PHASES[0].waitSec,
          isShrinking: false,
          damagePerSecond: SAFE_ZONE_PHASES[0].dps,
        };

    const killFeed: { id: string; killer: string; victim: string; weapon: string; ts: number }[] = [];
    const gunfirePings: { x: number; z: number; ts: number }[] = [];

    // Keyboard & Mouse Input
    const keys = new Set<string>();
    let mouseFiring = false;
    let mouseAiming = false;
    let mouseDragAim = false;
    let lastMouseX = 0;
    let lastMouseY = 0;
    let cameraTrauma = 0;

    const onKeyDown = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      keys.add(k);
      if (k === 'c') controlBridgeRef.current.crouchRequested = true;
      if (k === 'z') controlBridgeRef.current.proneRequested = true;
      if (k === 'r') controlBridgeRef.current.reloadRequested = true;
      if (k === 'f') controlBridgeRef.current.interactRequested = true;
      if (k === ' ') controlBridgeRef.current.jumpRequested = true;
      if (k === 'q') mouseAiming = !mouseAiming;
      if (k === '1') controlBridgeRef.current.switchSlotRequested = 0;
      if (k === '2') controlBridgeRef.current.switchSlotRequested = 1;
      if (k === '3') controlBridgeRef.current.switchSlotRequested = 2;
      if (k === '4') controlBridgeRef.current.switchSlotRequested = 3;
      if (k === 'g') controlBridgeRef.current.throwGrenadeRequested = true;
      if (k === 'h') controlBridgeRef.current.useMedkitRequested = true;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keys.delete(e.key.toLowerCase());
    };
    const onBlur = () => {
      keys.clear();
      mouseFiring = false;
      mouseAiming = false;
      mouseDragAim = false;
    };

    const canvas = renderer.domElement;
    const onMouseDown = (e: MouseEvent) => {
      audioSys.unlock();
      if (e.button === 0) {
        mouseFiring = true;
        mouseDragAim = true;
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
      } else if (e.button === 2) {
        mouseAiming = true;
      }
    };
    const getAimSensScale = () => {
      const aimingNow =
        dropPhase === 'grounded' &&
        (mouseAiming || controlBridgeRef.current.aiming) &&
        !playerState.inVehicle;
      const activeSlot = playerState.weapons[playerState.activeSlotIndex];
      return getScopeSensitivityMultiplier(activeSlot?.scopeId || 'none', aimingNow);
    };

    const onMouseMove = (e: MouseEvent) => {
      const sensScale = getAimSensScale();
      const baseSens =
        mouseAiming || controlBridgeRef.current.aiming
          ? profileRef.current.settings.aimSensitivity
          : profileRef.current.settings.cameraSensitivity;
      if (document.pointerLockElement === canvas) {
        const sens = 0.0024 * baseSens * sensScale;
        playerState.yaw -= e.movementX * sens;
        playerState.pitch = THREE.MathUtils.clamp(playerState.pitch + e.movementY * sens, -0.55, 0.72);
      } else if (mouseDragAim) {
        const dx = e.clientX - lastMouseX;
        const dy = e.clientY - lastMouseY;
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        const sens = 0.004 * baseSens * sensScale;
        playerState.yaw -= dx * sens;
        playerState.pitch = THREE.MathUtils.clamp(playerState.pitch + dy * sens, -0.55, 0.72);
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 0) {
        mouseFiring = false;
        mouseDragAim = false;
      } else if (e.button === 2) {
        mouseAiming = false;
      }
    };
    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    // Gyroscope support
    let lastBeta: number | null = null;
    let lastGamma: number | null = null;
    const onDeviceOrientation = (e: DeviceOrientationEvent) => {
      if (!profileRef.current.settings.gyroEnabled || pausedRef.current) return;
      if (e.beta === null || e.gamma === null) return;
      if (lastBeta !== null && lastGamma !== null) {
        const sensScale = getAimSensScale();
        const dYaw = (e.gamma - lastGamma) * 0.015 * profileRef.current.settings.aimSensitivity * sensScale;
        const dPitch = (e.beta - lastBeta) * 0.012 * profileRef.current.settings.aimSensitivity * sensScale;
        playerState.yaw -= dYaw;
        playerState.pitch = THREE.MathUtils.clamp(playerState.pitch + dPitch, -0.55, 0.72);
      }
      lastBeta = e.beta;
      lastGamma = e.gamma;
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    canvas.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    canvas.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('deviceorientation', onDeviceOrientation);

    const onResize = () => {
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener('resize', onResize);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    const initBackX = -Math.sin(planeYaw) * 24;
    const initBackZ = -Math.cos(planeYaw) * 24;
    const initSideX = Math.cos(planeYaw) * 11;
    const initSideZ = -Math.sin(planeYaw) * 11;
    const initGroundedCam = isDropMatch
      ? null
      : resolveCameraObstructionSpatial(
          { x: playerState.x, y: playerState.y + 1.55, z: playerState.z },
          {
            x: playerState.x + Math.sin(playerState.yaw) * 4.4,
            y: playerState.y + 2.35,
            z: playerState.z + Math.cos(playerState.yaw) * 4.4,
          },
          world.spatialGrid,
          groundHeightAt,
          0.45,
          getWorldSeaBoundaryRadiusAt,
          OCEAN_WATER_LEVEL
        );
    const camCurrentPos = new THREE.Vector3(
      isDropMatch ? activeFlight.startX + initBackX + initSideX : initGroundedCam!.x,
      isDropMatch ? activeFlight.altitude + 9.5 : initGroundedCam!.y,
      isDropMatch ? activeFlight.startZ + initBackZ + initSideZ : initGroundedCam!.z
    );
    const camCurrentLook = new THREE.Vector3(
      isDropMatch
        ? activeFlight.startX + Math.sin(planeYaw) * 4
        : playerState.x - Math.sin(playerState.yaw) * 14,
      isDropMatch ? activeFlight.altitude - 4 : playerState.y + 1.45,
      isDropMatch
        ? activeFlight.startZ + Math.cos(planeYaw) * 4
        : playerState.z - Math.cos(playerState.yaw) * 14
    );

    const performFire = (weaponSlot: ActiveWeaponSlot) => {
      const def = WEAPONS[weaponSlot.weaponId] || WEAPONS.vx47;
      const now = performance.now();
      if (now - playerState.lastFireAt < def.fireRateMs) return;
      if (playerState.reloadingUntil > now) return;

      if (def.category === 'Throwable') {
        if (playerState.throwables <= 0) return;
        playerState.lastFireAt = now;
        playerState.throwables -= 1;
        weaponSlot.ammoInMag = playerState.throwables;
        const gMesh = new THREE.Mesh(
          new THREE.SphereGeometry(0.14, 10, 10),
          new THREE.MeshStandardMaterial({ color: 0xf97316, emissive: 0xea580c, emissiveIntensity: 0.7 })
        );
        const dirX = -Math.sin(playerState.yaw);
        const dirZ = -Math.cos(playerState.yaw);
        gMesh.position.set(playerState.x + dirX * 0.7, playerState.y + 1.55, playerState.z + dirZ * 0.7);
        scene.add(gMesh);
        grenades.push({
          mesh: gMesh,
          x: gMesh.position.x,
          y: gMesh.position.y,
          z: gMesh.position.z,
          vx: dirX * 18,
          vy: 7.5 - playerState.pitch * 6,
          vz: dirZ * 18,
          fuse: 1.7,
        });
        audioSys.playUiClick(0.75);
        return;
      }

      if (def.category !== 'Melee') {
        if (weaponSlot.ammoInMag <= 0) {
          if (weaponSlot.reserveAmmo > 0) {
            playerState.reloadDurationMs = def.reloadTimeMs;
            playerState.reloadingUntil = now + def.reloadTimeMs;
            audioSys.playReload();
          }
          return;
        }
        weaponSlot.ammoInMag -= 1;
      }

      playerState.lastFireAt = now;
      cameraTrauma = Math.min(1, cameraTrauma + (def.category === 'Sniper' ? 0.55 : 0.22));
      audioSys.playGunshot(def.category, false);

      // Muzzle flash particles
      const fx = playerState.x - Math.sin(playerState.yaw) * 0.9;
      const fz = playerState.z - Math.cos(playerState.yaw) * 0.9;
      const eyeOffset =
        playerState.stance === 'prone' ? 0.42 : playerState.stance === 'crouch' ? 1.12 : 1.52;
      spawnParticles(fx, playerState.y + eyeOffset - 0.12, fz, 5, 6, 0.85);
      gunfirePings.push({ x: playerState.x, z: playerState.z, ts: Date.now() });
      if (gunfirePings.length > 10) gunfirePings.shift();

      // 3D Raycast occluded by Bermuda buildings/terrain + Anatomical Barebone hitboxes
      const pellets = def.pellets || 1;
      const cosPitch = Math.cos(playerState.pitch);
      const baseDirX = -Math.sin(playerState.yaw) * cosPitch;
      const baseDirZ = -Math.cos(playerState.yaw) * cosPitch;
      const baseDirY = -Math.sin(playerState.pitch);

      const isAdsNow = mouseAiming || controlBridgeRef.current.aiming;
      const activeScope = weaponSlot.scopeId || 'none';
      const scopeTightness =
        activeScope !== 'none' && isScopeCompatible(def.id, activeScope) ? 0.42 : 1.0;
      const spreadScale = isAdsNow ? 0.35 * scopeTightness : 1.0;

      const rayOrigin = {
        x: playerState.x,
        y: playerState.y + eyeOffset,
        z: playerState.z,
      };

      for (let p = 0; p < pellets; p++) {
        const spreadYaw = (Math.random() - 0.5) * def.spread * spreadScale;
        const spreadPitch = (Math.random() - 0.5) * def.spread * spreadScale * 0.6;
        const rx = baseDirX * Math.cos(spreadYaw) - baseDirZ * Math.sin(spreadYaw);
        const rz = baseDirX * Math.sin(spreadYaw) + baseDirZ * Math.cos(spreadYaw);
        const ry = baseDirY + spreadPitch;
        const rayDir = { x: rx, y: ry, z: rz };

        // 1. Clamp shot against solid Bermuda walls, containers, rocks, & terrain hills via SpatialGrid
        const worldRay = raycastCollidersAndGroundSpatial(
          rayOrigin,
          rayDir,
          def.range,
          world.spatialGrid,
          groundHeightAt,
          true
        );

        let bestBot: BotActor | null = null;
        let bestRemote: CombatantSnapshot | null = null;
        let bestDist = worldRay.distance;
        let isHeadshot = false;
        let bestHitPoint = worldRay.hitPoint;

        // 2a. Training Ground: test anatomical Barebone hitboxes on [BOT] practice targets
        for (const bot of bots) {
          if (bot.isFriendly || bot.stance === 'eliminated') continue;
          const hitRes = testBareboneHitbox(rayOrigin, rayDir, bestDist, bot);
          if (hitRes.hit && hitRes.distance < bestDist) {
            bestDist = hitRes.distance;
            bestBot = bot;
            isHeadshot = hitRes.isHeadshot;
          }
        }

        // 2b. Classic/Ranked Online PvP: test interpolated remote human combatants and send hitClaim for server validation
        if (isOnlinePvp) {
          for (const remote of interpolatedRemotes.values()) {
            if (
              remote.teamId === localTeamId ||
              remote.stance === 'eliminated' ||
              remote.alive === false ||
              remote.dropPhase === 'aircraft'
            ) {
              continue;
            }
            const hitRes = testBareboneHitbox(rayOrigin, rayDir, bestDist, {
              x: remote.x,
              y: remote.y,
              z: remote.z,
              stance: remote.stance === 'driving' ? 'crouch' : remote.stance,
            });
            if (hitRes.hit && hitRes.distance < bestDist) {
              bestDist = hitRes.distance;
              bestRemote = remote;
              bestBot = null;
              isHeadshot = hitRes.isHeadshot;
              bestHitPoint = {
                x: rayOrigin.x + rayDir.x * bestDist,
                y: rayOrigin.y + rayDir.y * bestDist,
                z: rayOrigin.z + rayDir.z * bestDist,
              };
            }
          }

          if (p === 0 || bestRemote) {
            const serverOffset = serverMatchStateRef.current?.serverOffsetMs ?? 0;
            multiplayer.sendCombatFire({
              weaponId: def.id,
              origin: rayOrigin,
              dir: rayDir,
              tracerEnd: bestHitPoint,
              ...(bestRemote
                ? {
                    hitClaim: {
                      targetUid: bestRemote.uid || bestRemote.id,
                      clientTime: Date.now() + serverOffset,
                      hitPoint: bestHitPoint,
                      isHeadshot,
                      distance: bestDist,
                    },
                  }
                : {}),
            });
          }
        }

        if (bestRemote) {
          spawnParticles(
            bestHitPoint.x,
            bestHitPoint.y,
            bestHitPoint.z,
            isHeadshot ? 10 : 7,
            6,
            isHeadshot ? 1.2 : 0.95
          );
          audioSys.playHitMarker(isHeadshot);
        } else if (bestBot) {
          const dmg = computeWeaponDamage({
            weaponId: def.id,
            distance: bestDist,
            isHeadshot,
            targetArmor: bestBot.armor,
            targetHelmet: bestBot.helmet,
          });
          bestBot.hp = Math.max(0, bestBot.hp - dmg.hpDamage);
          bestBot.armor = Math.max(0, bestBot.armor - dmg.armorDamage);
          bestBot.helmet = Math.max(0, bestBot.helmet - dmg.helmetDamage);
          bestBot.brain.recentDamageTaken += dmg.hpDamage;
          playerState.damageDealt += dmg.hpDamage;

          spawnParticles(
            bestBot.x,
            bestBot.y + (isHeadshot ? 1.66 : 1.15),
            bestBot.z,
            isHeadshot ? 12 : 8,
            7,
            isHeadshot ? 1.25 : 1.0
          );
          audioSys.playHitMarker(bestBot.hp <= 0 || isHeadshot);

          if (bestBot.hp <= 0 && bestBot.stance !== 'eliminated') {
            bestBot.stance = 'eliminated';
            bestBot.koTimer = 0.45;
            bestBot.respawnTimer = mode === 'Training Ground' ? 3.5 : 9999;
            playerState.kills += 1;
            killFeed.unshift({
              id: `kf_${Date.now()}_${Math.random()}`,
              killer: profileRef.current.nickname,
              victim: bestBot.nickname,
              weapon: isHeadshot ? `${def.name} HS` : def.name,
              ts: Date.now(),
            });
            if (killFeed.length > 5) killFeed.pop();
          }
        } else if (worldRay.hit) {
          spawnParticles(
            worldRay.hitPoint.x,
            worldRay.hitPoint.y,
            worldRay.hitPoint.z,
            4,
            5,
            0.55
          );
        }
      }
    };

    const clock = new THREE.Clock();
    let frameId = 0;
    let disposed = false;
    let matchEnded = false;
    let matchElapsed = initialRejoinState?.matchElapsedSec || 0;
    let lastHudEmit = -1000;
    let lastNetEmit = 0;
    let frameCounter = 0;
    let lastSettingsRef = profileRef.current.settings;
    let activeTimeLabel = 'Berawan';
    const totalCombatantsCount = Math.max(
      1 + bots.length,
      serverMatchStateRef.current?.totalCount || 1 + bots.length + remoteCombatantsRef.current.size
    );
    const botNearColliders: ColliderBox[] = [];

    const onVisibilityChange = () => {
      if (document.hidden) {
        clock.stop();
      } else {
        clock.start();
        clock.getDelta();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const tick = () => {
      if (disposed) return;

      if (document.hidden) {
        frameId = window.setTimeout(tick, 250);
        return;
      }

      const frameStartMs = performance.now();
      const curSettings = profileRef.current.settings;
      if (curSettings !== lastSettingsRef) {
        lastSettingsRef = curSettings;
        adaptiveCtrl.updateSettings(curSettings);
        applyRuntimeRendererSettings(
          renderer,
          curSettings,
          adaptiveCtrl.getEffectiveResolutionScale(),
          isSoftwareGl,
          adaptiveCtrl.shouldDisableShadows()
        );
        sunLight.castShadow =
          !isSoftwareGl &&
          !isLowQualityPreset(curSettings) &&
          curSettings.shadowQuality !== 'Off' &&
          !adaptiveCtrl.shouldDisableShadows();
      }

      if (!isSoftwareGl && !adaptiveCtrl.shouldRenderFrame(frameStartMs)) {
        frameId = requestAnimationFrame(tick);
        return;
      }

      const dt = Math.min(clock.getDelta(), isSoftwareGl ? 0.2 : 0.06);
      const elapsed = clock.getElapsedTime();
      frameCounter += 1;

      if (!pausedRef.current && !matchEnded) {
        matchElapsed += dt;

        fog.near = Math.max(70, curSettings.renderDistance * 0.45);
        fog.far = Math.max(220, curSettings.renderDistance * 1.55);
        scratchPlayerPos.set(playerState.x, playerState.y, playerState.z);
        const skyState = skyboxController.update({
          matchElapsed,
          dt,
          cameraPos: camera.position,
          playerPos: scratchPlayerPos,
          sunLight,
          hemiLight: hemi,
          fog,
          oceanOuterMat: world.oceanOuterMat,
          oceanUniforms: world.oceanUniforms,
          settings: curSettings,
        });
        activeTimeLabel = skyState.timeLabel;

        // Animate Ocean Waves, River Current & Harbor Boats
        world.oceanUniforms.uTime.value = elapsed;
        world.riverUniforms.uTime.value = elapsed;
        for (let bi = 0; bi < world.boats.length; bi++) {
          const b = world.boats[bi];
          b.group.position.y = b.baseY + Math.sin(elapsed * 1.65 + b.phase) * 0.08;
          b.group.rotation.z = Math.sin(elapsed * 1.2 + b.phase) * 0.025;
        }

        // Apply touch aim deltas scaled by ADS & equipped Scope zoom
        const bridge = controlBridgeRef.current;
        if (bridge.aimDeltaX !== 0 || bridge.aimDeltaY !== 0) {
          const sensScale = getAimSensScale();
          const baseSens =
            mouseAiming || bridge.aiming
              ? profileRef.current.settings.aimSensitivity
              : profileRef.current.settings.cameraSensitivity;
          const sens = 0.0055 * baseSens * sensScale;
          playerState.yaw -= bridge.aimDeltaX * sens;
          playerState.pitch = THREE.MathUtils.clamp(playerState.pitch + bridge.aimDeltaY * sens, -0.55, 0.72);
          bridge.aimDeltaX = 0;
          bridge.aimDeltaY = 0;
        }

        if (equipTimer > 0) {
          equipTimer = Math.max(0, equipTimer - dt);
        }

        // One-shot action requests
        if (bridge.jumpRequested) {
          bridge.jumpRequested = false;
          if (playerState.grounded && !playerState.inVehicle) {
            playerState.vy = 7.4;
            playerState.grounded = false;
            playerState.stance = 'stand';
          }
        }
        if (bridge.crouchRequested) {
          bridge.crouchRequested = false;
          if (!playerState.inVehicle) {
            playerState.stance = playerState.stance === 'crouch' ? 'stand' : 'crouch';
          }
        }
        if (bridge.proneRequested) {
          bridge.proneRequested = false;
          if (!playerState.inVehicle) {
            playerState.stance = playerState.stance === 'prone' ? 'stand' : 'prone';
          }
        }
        if (bridge.switchSlotRequested !== null) {
          const idx = bridge.switchSlotRequested;
          bridge.switchSlotRequested = null;
          if (idx >= 0 && idx < playerState.weapons.length && idx !== playerState.activeSlotIndex) {
            playerState.activeSlotIndex = idx;
            playerState.reloadingUntil = 0;
            const nextSlot = playerState.weapons[idx];
            swapPlayerWeaponMesh(nextSlot.weaponId, nextSlot.scopeId || 'none');
            audioSys.playUiClick(1.1);
          }
        }
        if (bridge.attachScopeRequested) {
          const targetScope = bridge.attachScopeRequested;
          bridge.attachScopeRequested = null;
          const res = attachScopeToWeaponSlot(
            playerState.weapons,
            playerState.activeSlotIndex,
            playerState.scopeInventory,
            targetScope
          );
          if (res.ok) {
            playerState.weapons = res.weapons;
            playerState.scopeInventory = res.scopeInventory;
            const activeSlot = playerState.weapons[playerState.activeSlotIndex];
            swapPlayerWeaponMesh(activeSlot.weaponId, activeSlot.scopeId || 'none');
            audioSys.playUiClick(1.28);
          }
        }
        if (bridge.detachScopeRequested) {
          bridge.detachScopeRequested = false;
          const res = detachScopeFromWeaponSlot(
            playerState.weapons,
            playerState.activeSlotIndex,
            playerState.scopeInventory
          );
          if (res.ok) {
            playerState.weapons = res.weapons;
            playerState.scopeInventory = res.scopeInventory;
            const activeSlot = playerState.weapons[playerState.activeSlotIndex];
            swapPlayerWeaponMesh(activeSlot.weaponId, 'none');
            audioSys.playUiClick(0.95);
          }
        }
        if (bridge.reloadRequested) {
          bridge.reloadRequested = false;
          const slot = playerState.weapons[playerState.activeSlotIndex];
          const def = WEAPONS[slot.weaponId];
          if (def && def.magazineSize > 1 && slot.ammoInMag < def.magazineSize && slot.reserveAmmo > 0 && playerState.reloadingUntil <= performance.now()) {
            playerState.reloadDurationMs = def.reloadTimeMs;
            playerState.reloadingUntil = performance.now() + def.reloadTimeMs;
            audioSys.playReload();
          }
        }
        if (bridge.useMedkitRequested) {
          bridge.useMedkitRequested = false;
          const heal = applyConsumableHeal({
            kind: 'medkit',
            hp: playerState.hp,
            maxHp: playerState.maxHp,
            ep: playerState.ep,
            maxEp: playerState.maxEp,
            count: playerState.medkits,
          });
          if (heal.applied) {
            playerState.hp = heal.hp;
            playerState.ep = heal.ep;
            playerState.medkits = heal.count;
            if (isOnlinePvp) multiplayer.sendCombatHeal('medkit');
            audioSys.playUiClick(1.3);
          }
        }
        if (bridge.useBandageRequested) {
          bridge.useBandageRequested = false;
          const heal = applyConsumableHeal({
            kind: 'bandage',
            hp: playerState.hp,
            maxHp: playerState.maxHp,
            ep: playerState.ep,
            maxEp: playerState.maxEp,
            count: playerState.bandages,
          });
          if (heal.applied) {
            playerState.hp = heal.hp;
            playerState.ep = heal.ep;
            playerState.bandages = heal.count;
            if (isOnlinePvp) multiplayer.sendCombatHeal('bandage');
            audioSys.playUiClick(1.2);
          }
        }
        if (bridge.throwGrenadeRequested) {
          bridge.throwGrenadeRequested = false;
          if (dropPhase === 'grounded' && !playerState.inVehicle && playerState.throwables > 0) {
            if (playerState.activeSlotIndex !== 3) {
              playerState.activeSlotIndex = 3;
              playerState.reloadingUntil = 0;
              swapPlayerWeaponMesh(playerState.weapons[3].weaponId, 'none');
            }
            performFire(playerState.weapons[3]);
          }
        }
        if (bridge.quickMeleeRequested) {
          bridge.quickMeleeRequested = false;
          if (dropPhase === 'grounded' && !playerState.inVehicle) {
            if (playerState.activeSlotIndex !== 2) {
              playerState.activeSlotIndex = 2;
              playerState.reloadingUntil = 0;
              swapPlayerWeaponMesh(playerState.weapons[2].weaponId, 'none');
              audioSys.playUiClick(1.15);
            } else {
              performFire(playerState.weapons[2]);
            }
          }
        }

        // Complete reload
        if (playerState.reloadingUntil > 0 && performance.now() >= playerState.reloadingUntil) {
          playerState.reloadingUntil = 0;
          const slot = playerState.weapons[playerState.activeSlotIndex];
          const def = WEAPONS[slot.weaponId];
          if (def) {
            const needed = def.magazineSize - slot.ammoInMag;
            const take = Math.min(needed, slot.reserveAmmo);
            slot.ammoInMag += take;
            slot.reserveAmmo -= take;
          }
        }

        const nowPerf = performance.now();
        const reloadProgress =
          playerState.reloadingUntil > nowPerf
            ? THREE.MathUtils.clamp(
                1 - (playerState.reloadingUntil - nowPerf) / Math.max(1, playerState.reloadDurationMs),
                0,
                1
              )
            : 0;
        const equipProgress = 1 - equipTimer / EQUIP_DURATION;

        // Play "WELCOME TO WAR!" announcer once when Match Intro Cinematic starts
        if (isDropMatch && !voicePlayed) {
          voicePlayed = true;
          audioSys.playWelcomeToWarVoice();
        }

        // Update Transport Aircraft Flyover
        if (aircraftRig.group.visible) {
          introElapsed += dt;
          const flightT = Math.min(1, introElapsed / activeFlight.durationSec);
          const px = THREE.MathUtils.lerp(activeFlight.startX, activeFlight.endX, flightT);
          const pz = THREE.MathUtils.lerp(activeFlight.startZ, activeFlight.endZ, flightT);
          aircraftRig.group.position.set(px, activeFlight.altitude, pz);
          aircraftRig.propellers.forEach((p) => {
            p.rotation.z += dt * 28;
          });
          if (flightT >= 1) {
            aircraftRig.group.visible = false;
            if (dropPhase === 'aircraft') {
              dropPhase = 'skydiving';
              playerState.x = px;
              playerState.z = pz;
              playerState.y = activeFlight.altitude - 2;
              playerState.vy = -8;
              playerRig.root.visible = true;
            }
          }
        }

        // Compute horizontal movement vector from WASD + Virtual Joystick
        let inputX = bridge.moveX;
        let inputY = bridge.moveY; // forward is +1
        if (keys.has('w') || keys.has('arrowup')) inputY += 1;
        if (keys.has('s') || keys.has('arrowdown')) inputY -= 1;
        if (keys.has('a') || keys.has('arrowleft')) inputX -= 1;
        if (keys.has('d') || keys.has('arrowright')) inputX += 1;
        const mag = Math.hypot(inputX, inputY);
        if (mag > 1) {
          inputX /= mag;
          inputY /= mag;
        }

        const isSprinting =
          (keys.has('shift') ||
            bridge.sprintHeld ||
            (profileRef.current.settings.autoSprint && mag > 0.85)) &&
          playerState.stance === 'stand' &&
          !mouseAiming &&
          !bridge.aiming;
        playerState.isSprinting = isSprinting;

        // Handle Drop State Machine (Aircraft -> Skydiving -> Parachute -> Grounded)
        const introCountdownSec = Math.max(0, Math.ceil(2.5 - introElapsed));
        if (dropPhase === 'aircraft') {
          playerState.x = aircraftRig.group.position.x;
          playerState.y = aircraftRig.group.position.y - 1.5;
          playerState.z = aircraftRig.group.position.z;
          playerRig.root.visible = false;

          const canJumpNow = introElapsed >= 0.5;
          if (
            canJumpNow &&
            (bridge.jumpFromPlaneRequested || bridge.jumpRequested)
          ) {
            bridge.jumpFromPlaneRequested = false;
            bridge.jumpRequested = false;
            dropPhase = 'skydiving';
            playerState.x = aircraftRig.group.position.x - Math.sin(planeYaw) * 5;
            playerState.z = aircraftRig.group.position.z - Math.cos(planeYaw) * 5;
            playerState.y = aircraftRig.group.position.y - 6.5;
            playerState.vy = -14;
            playerState.yaw = planeYaw + Math.PI;
            playerRig.root.visible = true;
            audioSys.playUiClick(1.25);
          } else {
            bridge.jumpFromPlaneRequested = false;
            bridge.jumpRequested = false;
          }
        } else if (dropPhase === 'skydiving' || dropPhase === 'parachute') {
          playerRig.root.visible = true;
          const floorY = getWalkableFloorHeightSpatial(
            playerState.x,
            playerState.z,
            playerState.y,
            world.spatialGrid,
            groundHeightAt
          );
          const altAboveGround = playerState.y - floorY;

          if (
            dropPhase === 'skydiving' &&
            (bridge.deployParachuteRequested ||
              bridge.jumpRequested ||
              altAboveGround <= 26)
          ) {
            bridge.deployParachuteRequested = false;
            bridge.jumpRequested = false;
            dropPhase = 'parachute';
            parachuteMesh.visible = true;
            audioSys.playParachuteDeploy();
          } else {
            bridge.deployParachuteRequested = false;
            bridge.jumpRequested = false;
          }

          const glideSpeed = dropPhase === 'parachute' ? 13.5 : 16.5;
          const sinY = Math.sin(playerState.yaw);
          const cosY = Math.cos(playerState.yaw);
          const moveInputY = dropPhase === 'parachute' ? Math.max(0.35, inputY) : inputY;
          const nx = playerState.x + (-sinY * moveInputY + cosY * inputX) * glideSpeed * dt;
          const nz = playerState.z + (-cosY * moveInputY - sinY * inputX) * glideSpeed * dt;
          const seaBounded = clampToWorldSeaBoundary(nx, nz, 1.0);
          playerState.x = seaBounded.x;
          playerState.z = seaBounded.z;

          const targetVy = dropPhase === 'parachute' ? -10.5 : -24.0;
          playerState.vy = THREE.MathUtils.lerp(playerState.vy, targetVy, dt * 3.5);
          playerState.y += playerState.vy * dt;

          const landWater = waterHeightAt(playerState.x, playerState.z);
          const landingFloor =
            landWater !== null ? Math.max(floorY, landWater - 0.95) : floorY;
          if (playerState.y <= landingFloor) {
            const safeLand = resolveCircleColliderPushSpatial(
              playerState.x,
              landingFloor,
              playerState.z,
              0.65,
              1.78,
              world.spatialGrid,
              getWorldSeaBoundaryRadiusAt
            );
            playerState.x = safeLand.x;
            playerState.z = safeLand.z;
            const postWater = waterHeightAt(safeLand.x, safeLand.z);
            const postGround = getWalkableFloorHeightSpatial(
              safeLand.x,
              safeLand.z,
              landingFloor,
              world.spatialGrid,
              groundHeightAt
            );
            playerState.y = postWater !== null ? Math.max(postGround, postWater - 0.95) : postGround;
            playerState.vy = 0;
            playerState.grounded = true;
            dropPhase = 'grounded';
            parachuteMesh.visible = false;
            audioSys.playFootstep(true);
          }

          playerRig.root.position.set(playerState.x, playerState.y, playerState.z);
          playerRig.root.rotation.y = playerState.yaw + Math.PI;
          updateCharacterPose(playerRig, {
            mode: 'jump',
            time: elapsed,
            dt,
            distancePhase: elapsed * 3,
          });
        } else if (playerState.inVehicle) {
          // Tactical Buggy driving with multi-pass collision & bridge support
          const throttle = inputY;
          const steer = -inputX;
          world.buggyYaw += steer * throttle * 2.1 * dt;
          const driveSpeed = throttle * 18.5;
          const nx = world.buggyPos.x - Math.sin(world.buggyYaw) * driveSpeed * dt;
          const nz = world.buggyPos.z - Math.cos(world.buggyYaw) * driveSpeed * dt;
          const prevBx = world.buggyPos.x;
          const prevBz = world.buggyPos.z;
          const pushed = resolveCircleColliderPushSpatial(
            nx,
            world.buggyPos.y,
            nz,
            1.85,
            1.6,
            world.spatialGrid,
            getWorldSeaBoundaryRadiusAt
          );
          const buggyCandidateFloor = getWalkableFloorHeightSpatial(
            pushed.x,
            pushed.z,
            world.buggyPos.y,
            world.spatialGrid,
            groundHeightAt
          );
          const buggyWater = resolveWaterCollisionSpatial(
            prevBx,
            prevBz,
            pushed.x,
            Math.max(world.buggyPos.y, buggyCandidateFloor),
            pushed.z,
            0.65,
            world.spatialGrid,
            groundHeightAt,
            waterHeightAt
          );
          const clampedBuggy = clampToWorldSeaBoundary(buggyWater.x, buggyWater.z, 1.85);
          world.buggyPos.x = clampedBuggy.x;
          world.buggyPos.z = clampedBuggy.z;
          world.buggyPos.y = getWalkableFloorHeightSpatial(
            world.buggyPos.x,
            world.buggyPos.z,
            world.buggyPos.y,
            world.spatialGrid,
            groundHeightAt
          );
          world.buggyGroup.position.copy(world.buggyPos);
          world.buggyGroup.rotation.y = world.buggyYaw;

          playerState.x = world.buggyPos.x;
          playerState.y = world.buggyPos.y + 0.5;
          playerState.z = world.buggyPos.z;
          playerState.yaw = world.buggyYaw;
          playerRig.root.visible = false;
        } else {
          playerRig.root.visible = true;
          const baseSpeed =
            playerState.stance === 'prone'
              ? 2.8
              : playerState.stance === 'crouch'
              ? 4.4
              : isSprinting
              ? 9.6
              : 6.2;

          const sinY = Math.sin(playerState.yaw);
          const cosY = Math.cos(playerState.yaw);
          const worldMoveX = (-sinY * inputY + cosY * inputX) * baseSpeed * dt;
          const worldMoveZ = (-cosY * inputY - sinY * inputX) * baseSpeed * dt;
          const bodyHeight =
            playerState.stance === 'prone' ? 0.55 : playerState.stance === 'crouch' ? 1.25 : 1.78;

          const prevPx = playerState.x;
          const prevPz = playerState.z;
          const pushed = resolveCircleColliderPushSpatial(
            playerState.x + worldMoveX,
            playerState.y,
            playerState.z + worldMoveZ,
            0.55,
            bodyHeight,
            world.spatialGrid,
            getWorldSeaBoundaryRadiusAt
          );
          const candidateFloor = getWalkableFloorHeightSpatial(
            pushed.x,
            pushed.z,
            playerState.y,
            world.spatialGrid,
            groundHeightAt
          );
          // Allow free exploration across all beaches and coastal sea up to the outer island-following sea perimeter
          const waterCheck = resolveWaterCollisionSpatial(
            prevPx,
            prevPz,
            pushed.x,
            Math.max(playerState.y, candidateFloor),
            pushed.z,
            10.0,
            world.spatialGrid,
            groundHeightAt,
            waterHeightAt
          );

          const seaClamped = clampToWorldSeaBoundary(waterCheck.x, waterCheck.z, 0.55);
          if (waterCheck.inWater && playerState.grounded) {
            const wadeScale = waterCheck.waterDepth > 0.95 ? 0.72 : 0.82;
            playerState.x = prevPx + (seaClamped.x - prevPx) * wadeScale;
            playerState.z = prevPz + (seaClamped.z - prevPz) * wadeScale;
            if (Math.hypot(playerState.x - prevPx, playerState.z - prevPz) > 0.03 && Math.random() < 0.25) {
              const wy = waterHeightAt(playerState.x, playerState.z);
              if (wy !== null) spawnParticles(playerState.x, wy + 0.08, playerState.z, 2, 2.4, 0.45);
            }
          } else {
            playerState.x = seaClamped.x;
            playerState.z = seaClamped.z;
          }
          const movedDist = Math.hypot(playerState.x - prevPx, playerState.z - prevPz);
          playerState.distancePhase += movedDist * 2.6;

          if (movedDist > 0.02 && playerState.grounded) {
            playerState.stepTimer -= dt;
            if (playerState.stepTimer <= 0) {
              audioSys.playFootstep(isSprinting);
              playerState.stepTimer = isSprinting ? 0.32 : 0.48;
            }
          }

          // Vertical physics (supports Riverside Bridge deck, building roofs, and buoyant ocean swimming)
          const walkFloor = getWalkableFloorHeightSpatial(
            playerState.x,
            playerState.z,
            playerState.y,
            world.spatialGrid,
            groundHeightAt
          );
          const waterSurf = waterHeightAt(playerState.x, playerState.z);
          const swimFloor = waterSurf !== null ? waterSurf - 0.95 : -Infinity;
          const floorY = Math.max(walkFloor, swimFloor);
          playerState.vy -= 18.5 * dt;
          playerState.y += playerState.vy * dt;
          if (playerState.y <= floorY) {
            playerState.y = floorY;
            playerState.vy = 0;
            playerState.grounded = true;
          }

          playerRig.root.position.set(playerState.x, playerState.y, playerState.z);
          playerRig.root.rotation.y = playerState.yaw + Math.PI;
          const poseMode = !playerState.grounded
            ? 'jump'
            : playerState.stance === 'prone'
            ? 'prone'
            : playerState.stance === 'crouch'
            ? 'crouch'
            : movedDist > 0.01
            ? isSprinting
              ? 'run'
              : 'walk'
            : 'lobbyIdle';
          updateCharacterPose(playerRig, {
            mode: poseMode,
            time: elapsed,
            dt,
            distancePhase: playerState.distancePhase,
            aiming: mouseAiming || bridge.aiming,
            equipProgress,
            reloadProgress,
          });
        }

        // Nearby Loot Detection + Distance Culling
        let nearbyLoot: LootItemWorld | null = null;
        let bestLootDist = 3.2;
        const maxLootDrawDist = Math.max(70, curSettings.renderDistance * 0.55);
        for (const item of world.lootItems) {
          const m = world.lootMeshes.get(item.id);
          if (takenLootIdsRef.current.has(item.id)) {
            if (m && m.visible) m.visible = false;
            continue;
          }
          const d = Math.hypot(item.x - playerState.x, item.z - playerState.z);
          if (d < bestLootDist) {
            bestLootDist = d;
            nearbyLoot = item;
          }
          if (m) {
            const visibleNow = d <= maxLootDrawDist || item.kind === 'crate';
            if (m.visible !== visibleNow) m.visible = visibleNow;
            if (visibleNow && d < 42) m.rotation.y += dt * 1.4;
          }
        }

        // Distance Culling for Building Interiors & Distant Structures
        if (frameCounter % 3 === 0) {
          const distScale = curSettings.renderDistance / 220;
          for (let ci = 0; ci < world.cullGroups.length; ci++) {
            const entry = world.cullGroups[ci];
            const distToPlayer = Math.hypot(entry.x - playerState.x, entry.z - playerState.z);
            entry.obj.visible = distToPlayer <= entry.maxDist * distScale;
          }
        }

        const nearVehicle = Math.hypot(world.buggyPos.x - playerState.x, world.buggyPos.z - playerState.z) < 4.2;

        let nearbyRevive: BotActor | null = null;
        for (const bot of bots) {
          if (bot.isFriendly && bot.stance === 'downed') {
            if (Math.hypot(bot.x - playerState.x, bot.z - playerState.z) < 3.4) {
              nearbyRevive = bot;
              break;
            }
          }
        }

        // Handle Interact (Loot / Vehicle / Revive)
        if (bridge.interactRequested) {
          bridge.interactRequested = false;
          if (playerState.inVehicle) {
            const safeExit = validateSafeDismountPosition(
              world.buggyPos.x,
              world.buggyPos.z,
              world.buggyYaw,
              world.colliders,
              groundHeightAt
            );
            const dismountClamped = clampToWorldSeaBoundary(safeExit.x, safeExit.z, 0.55);
            const dismountWater = waterHeightAt(dismountClamped.x, dismountClamped.z);
            playerState.inVehicle = false;
            playerState.stance = 'stand';
            playerState.x = dismountClamped.x;
            playerState.y = Math.max(
              safeExit.y,
              dismountWater !== null ? dismountWater - 0.95 : -Infinity
            );
            playerState.z = dismountClamped.z;
          } else if (nearbyRevive) {
            nearbyRevive.stance = 'stand';
            nearbyRevive.hp = 65;
            audioSys.playUiClick(1.4);
          } else if (nearbyLoot) {
            takenLootIdsRef.current.add(nearbyLoot.id);
            const mesh = world.lootMeshes.get(nearbyLoot.id);
            if (mesh) mesh.visible = false;
            multiplayer.sendLootPickup(nearbyLoot.id);
            audioSys.playUiClick(1.25);

            const cap = getBackpackCapacity(playerState.backpackTier);
            if (nearbyLoot.kind === 'weapon' && nearbyLoot.weaponId) {
              const wDef = WEAPONS[nearbyLoot.weaponId];
              const slotIdx = wDef.category === 'Sniper' || wDef.category === 'SMG' ? 1 : 0;
              const prevScope = playerState.weapons[slotIdx]?.scopeId || 'none';
              let carriedScope: ScopeId = 'none';
              if (prevScope !== 'none') {
                if (isScopeCompatible(wDef.id, prevScope)) {
                  carriedScope = prevScope;
                } else {
                  playerState.scopeInventory.push(prevScope);
                }
              } else {
                const bestAvail = pickBestCompatibleScope(wDef.id, playerState.scopeInventory);
                if (bestAvail) {
                  const idxInBag = playerState.scopeInventory.indexOf(bestAvail);
                  if (idxInBag !== -1) playerState.scopeInventory.splice(idxInBag, 1);
                  carriedScope = bestAvail;
                }
              }
              playerState.weapons[slotIdx] = {
                weaponId: wDef.id,
                ammoInMag: wDef.magazineSize,
                reserveAmmo: wDef.magazineSize * 3,
                scopeId: carriedScope,
              };
              playerState.activeSlotIndex = slotIdx;
              swapPlayerWeaponMesh(wDef.id, carriedScope);
            } else if (nearbyLoot.kind === 'scope' && nearbyLoot.scopeId) {
              const activeSlot = playerState.weapons[playerState.activeSlotIndex];
              if (
                activeSlot &&
                (!activeSlot.scopeId || activeSlot.scopeId === 'none') &&
                isScopeCompatible(activeSlot.weaponId, nearbyLoot.scopeId)
              ) {
                activeSlot.scopeId = nearbyLoot.scopeId;
                swapPlayerWeaponMesh(activeSlot.weaponId, nearbyLoot.scopeId);
              } else {
                playerState.scopeInventory.push(nearbyLoot.scopeId);
              }
            } else if (nearbyLoot.kind === 'armor') {
              playerState.armorTier = Math.max(playerState.armorTier, nearbyLoot.tier || 2);
              playerState.armor = playerState.armorTier * 40;
              if (isOnlinePvp) multiplayer.sendCombatArmor(playerState.armor, playerState.helmet);
            } else if (nearbyLoot.kind === 'helmet') {
              playerState.helmetTier = Math.max(playerState.helmetTier, nearbyLoot.tier || 2);
              playerState.helmet = playerState.helmetTier * 35;
              if (isOnlinePvp) multiplayer.sendCombatArmor(playerState.armor, playerState.helmet);
            } else if (nearbyLoot.kind === 'medkit') {
              playerState.medkits = Math.min(cap.maxMedkits, playerState.medkits + (nearbyLoot.amount || 1));
              playerState.ep = Math.min(playerState.maxEp, playerState.ep + 20);
            } else if (nearbyLoot.kind === 'backpack') {
              playerState.backpackTier = Math.max(playerState.backpackTier, nearbyLoot.tier || 2);
            } else if (nearbyLoot.kind === 'throwable') {
              playerState.throwables = Math.min(cap.maxThrowables, playerState.throwables + (nearbyLoot.amount || 1));
              playerState.weapons[3].ammoInMag = playerState.throwables;
            } else if (nearbyLoot.kind === 'ammo') {
              playerState.weapons[0].reserveAmmo += nearbyLoot.amount || 45;
              playerState.weapons[1].reserveAmmo += nearbyLoot.amount || 45;
            } else if (nearbyLoot.kind === 'crate') {
              playerState.armorTier = 3;
              playerState.armor = 120;
              playerState.helmetTier = 3;
              playerState.helmet = 105;
              if (isOnlinePvp) multiplayer.sendCombatArmor(playerState.armor, playerState.helmet);
              playerState.ep = Math.min(playerState.maxEp, playerState.ep + 80);
              playerState.medkits = Math.min(cap.maxMedkits, playerState.medkits + 2);
              const existingScope = playerState.weapons[0]?.scopeId || 'none';
              const crateScope: ScopeId = existingScope !== 'none' ? existingScope : 'scope_4x';
              playerState.weapons[0] = {
                weaponId: 'vx47',
                ammoInMag: 30,
                reserveAmmo: 150,
                scopeId: crateScope,
              };
              if (!playerState.scopeInventory.includes('scope_3x')) {
                playerState.scopeInventory.push('scope_3x');
              }
              playerState.activeSlotIndex = 0;
              swapPlayerWeaponMesh('vx47', crateScope);
            }
          } else if (nearVehicle) {
            playerState.inVehicle = true;
            playerState.stance = 'driving';
            audioSys.playUiClick(0.9);
          }
        }

        // Fire active weapon only when grounded
        if (dropPhase === 'grounded' && (mouseFiring || bridge.firing) && !playerState.inVehicle) {
          performFire(playerState.weapons[playerState.activeSlotIndex]);
        }

        // Step Grenades
        for (let i = grenades.length - 1; i >= 0; i--) {
          const g = grenades[i];
          g.vy -= 18 * dt;
          g.x += g.vx * dt;
          g.y += g.vy * dt;
          g.z += g.vz * dt;
          const gy = groundHeightAt(g.x, g.z);
          if (g.y < gy + 0.14) {
            g.y = gy + 0.14;
            g.vy = Math.abs(g.vy) * 0.35;
            g.vx *= 0.65;
            g.vz *= 0.65;
          }
          g.mesh.position.set(g.x, g.y, g.z);
          g.fuse -= dt;
          if (g.fuse <= 0) {
            scene.remove(g.mesh);
            grenades.splice(i, 1);
            spawnParticles(g.x, g.y + 0.5, g.z, 22, 16, 2.2);
            audioSys.playExplosion();
            cameraTrauma = Math.min(1, cameraTrauma + 0.65);

            if (isOnlinePvp) {
              multiplayer.sendCombatGrenade(g.x, g.y, g.z);
            } else {
              for (const bot of bots) {
                if (bot.isFriendly || bot.stance === 'eliminated') continue;
                const d = Math.hypot(bot.x - g.x, bot.z - g.z);
                if (d < 11) {
                  const dmg = Math.round(95 * (1 - d / 11));
                  bot.hp = Math.max(0, bot.hp - dmg);
                  bot.brain.recentDamageTaken += dmg;
                  playerState.damageDealt += dmg;
                  if (bot.hp <= 0) {
                    bot.stance = 'eliminated';
                    bot.koTimer = 0.45;
                    bot.respawnTimer = 3.5;
                    playerState.kills += 1;
                    killFeed.unshift({
                      id: `kf_${Date.now()}_${Math.random()}`,
                      killer: profileRef.current.nickname,
                      victim: bot.nickname,
                      weapon: 'Pulse Frag',
                      ts: Date.now(),
                    });
                  }
                }
              }
            }
          }
        }

        // Step Safe Zone: authoritative from server in Classic/Ranked PvP, disabled in Training Ground
        if (isOnlinePvp) {
          if (serverSafeZoneRef.current) {
            safeZone = { ...serverSafeZoneRef.current };
          } else {
            safeZone = stepSafeZone(safeZone, dt, { dx: 0, dz: 0 });
          }
          world.safeZoneRing.position.set(safeZone.centerX, 0.4, safeZone.centerZ);
          world.safeZoneRing.scale.set(safeZone.currentRadius, safeZone.currentRadius, 1);
        }
        // Keep 3D boundary walls & rings hidden so land, roads, buildings, and beaches remain unobstructed
        world.safeZoneRing.visible = false;
        world.safeZoneWall.visible = false;

        const outsideNow = mode !== 'Training Ground' && isOutsideSafeZone(playerState.x, playerState.z, safeZone);
        if (dropPhase === 'grounded') {
          const epStep = stepEnergyPointsConversion({
            ep: playerState.ep,
            hp: playerState.hp,
            maxHp: playerState.maxHp,
            dt,
            outsideZone: outsideNow,
          });
          playerState.ep = epStep.ep;
          playerState.hp = epStep.hp;
        }

        // Update 3D Map Marker Beacon
        const activeMarker = controlBridgeRef.current.mapMarker;
        if (activeMarker) {
          markerGroup.visible = true;
          markerGroup.position.set(activeMarker.x, groundHeightAt(activeMarker.x, activeMarker.z), activeMarker.z);
          markerRing.rotation.z = elapsed * 1.5;
        } else {
          markerGroup.visible = false;
        }

        // Update Training Ground [BOT] Practice Targets (0 local bots spawned in Classic/Ranked PvP)
        const botDifficulty = profileRef.current.settings.botDifficulty || 'Normal';
        const botConfig = getBotDifficultyConfig(botDifficulty);
        const activeLootCandidates =
          bots.length > 0
            ? world.lootItems.filter((l) => !takenLootIdsRef.current.has(l.id))
            : [];
        let aliveEnemies = 0;
        for (const bot of bots) {
          if (bot.stance === 'eliminated') {
            if (bot.koTimer > 0) {
              bot.koTimer -= dt;
              bot.rig.root.rotation.x = THREE.MathUtils.lerp(bot.rig.root.rotation.x, Math.PI / 2, dt * 10);
            } else {
              bot.rig.root.visible = false;
            }
            if (mode === 'Training Ground') {
              bot.respawnTimer -= dt;
              if (bot.respawnTimer <= 0) {
                const safeRespawn = validateSpawnPosition(bot.x, bot.z, 0.7, world.colliders, groundHeightAt, 0.25);
                bot.x = safeRespawn.x;
                bot.y = safeRespawn.y;
                bot.vy = 0;
                bot.grounded = true;
                bot.z = safeRespawn.z;
                bot.hp = 100;
                bot.armor = 25;
                bot.helmet = 0;
                bot.stance = 'stand';
                bot.brain.alerted = false;
                bot.brain.recentDamageTaken = 0;
                bot.rig.root.visible = true;
                bot.rig.root.rotation.x = 0;
              }
            }
            continue;
          }

          if (!bot.isFriendly) aliveEnemies++;

          world.spatialGrid.queryCircle(bot.x, bot.z, 22, botNearColliders);
          const aiStep = stepBotAiBrain({
            brain: bot.brain,
            botPos: { x: bot.x, y: bot.y, z: bot.z },
            botYaw: bot.yaw,
            botHp: bot.hp,
            policy: bot.policy,
            targetPos: { x: playerState.x, y: playerState.y, z: playerState.z },
            targetStance: playerState.stance === 'driving' ? 'crouch' : playerState.stance,
            safeZone: null,
            outsideZone: false,
            config: botConfig,
            colliders: botNearColliders,
            groundHeightFn: groundHeightAt,
            waypoints: BERMUDA_BOT_PATROL_WAYPOINTS,
            lootItems: activeLootCandidates,
            needLoot: bot.armor < 30 || bot.hp < 85,
            dt,
          });

          if (aiStep.desiredYaw !== null) {
            const yawDiff = Math.atan2(
              Math.sin(aiStep.desiredYaw - bot.yaw),
              Math.cos(aiStep.desiredYaw - bot.yaw)
            );
            bot.yaw += yawDiff * Math.min(1, dt * 9);
          }

          const dMag = Math.hypot(aiStep.moveDirX, aiStep.moveDirZ);
          if (dMag > 0.05 && aiStep.moveSpeed > 0.1) {
            if (
              bot.grounded &&
              shouldBotJumpObstacle({
                botPos: { x: bot.x, y: bot.y, z: bot.z },
                moveDirX: aiStep.moveDirX,
                moveDirZ: aiStep.moveDirZ,
                colliders: botNearColliders,
              })
            ) {
              bot.vy = 6.8;
              bot.grounded = false;
            }
            const nx = bot.x + (aiStep.moveDirX / dMag) * aiStep.moveSpeed * dt;
            const nz = bot.z + (aiStep.moveDirZ / dMag) * aiStep.moveSpeed * dt;
            const pushed = resolveCircleColliderPushSpatial(
              nx,
              bot.y,
              nz,
              0.55,
              1.75,
              world.spatialGrid,
              getWorldSeaBoundaryRadiusAt
            );
            const botNextFloor = getWalkableFloorHeightSpatial(pushed.x, pushed.z, bot.y, world.spatialGrid, groundHeightAt);
            const botWater = resolveWaterCollisionSpatial(
              bot.x,
              bot.z,
              pushed.x,
              Math.max(bot.y, botNextFloor),
              pushed.z,
              0.7,
              world.spatialGrid,
              groundHeightAt,
              waterHeightAt
            );
            bot.x = botWater.x;
            bot.z = botWater.z;
          }

          bot.vy -= 18.5 * dt;
          bot.y += bot.vy * dt;
          const botFloor = getWalkableFloorHeightSpatial(bot.x, bot.z, bot.y, world.spatialGrid, groundHeightAt);
          if (bot.y <= botFloor) {
            bot.y = botFloor;
            bot.vy = 0;
            bot.grounded = true;
          }

          if (aiStep.shouldFire && dropPhase === 'grounded' && playerState.hp > 0) {
            const wDef = WEAPONS[bot.weaponId] || WEAPONS.vx47;
            audioSys.playGunshot(wDef.category, true);
            spawnParticles(bot.x - Math.sin(bot.yaw) * 0.7, bot.y + 1.4, bot.z - Math.cos(bot.yaw) * 0.7, 3, 5, 0.6);
            const distToPlayer = Math.hypot(playerState.x - bot.x, playerState.z - bot.z);
            const hitChance = computeBotHitChance(
              botDifficulty,
              distToPlayer,
              playerState.stance === 'driving' ? 'crouch' : playerState.stance
            );
            if (Math.random() < hitChance) {
              const dmg = computeBotShotDamage({
                difficulty: botDifficulty,
                distance: distToPlayer,
                targetArmor: playerState.armor,
              });
              playerState.armor = Math.max(0, playerState.armor - dmg.armorDamage);
              playerState.hp = Math.max(0, playerState.hp - dmg.hpDamage);
              cameraTrauma = Math.min(1, cameraTrauma + 0.22);
              if (playerState.hp <= 0) {
                playerState.hp = 100;
                playerState.ep = Math.max(playerState.ep, 35);
                killFeed.unshift({
                  id: `kf_tr_${Date.now()}_${Math.random()}`,
                  killer: bot.nickname,
                  victim: `${profileRef.current.nickname} (Respawn)`,
                  weapon: wDef.name,
                  ts: Date.now(),
                });
                if (killFeed.length > 5) killFeed.pop();
              }
            }
          }

          const botDistToPlayer = Math.hypot(bot.x - playerState.x, bot.z - playerState.z);
          const botRenderLimit = Math.max(95, curSettings.renderDistance * 0.9);
          bot.rig.root.visible = botDistToPlayer <= botRenderLimit;
          if (bot.rig.root.visible) {
            bot.rig.root.position.set(bot.x, bot.y, bot.z);
            bot.rig.root.rotation.y = bot.yaw + Math.PI;
            if (botDistToPlayer <= 45 || frameCounter % 2 === 0) {
              updateCharacterPose(bot.rig, {
                mode: !bot.grounded ? 'jump' : dMag > 0.05 ? 'run' : 'lobbyIdle',
                time: elapsed + Number(bot.id.slice(4)) * 0.5,
                dt,
                aiming: bot.brain.aiState === 'attack',
              });
            }
          }
        }
        void BERMUDA_REGIONS;

        // Drain server-authoritative combat events (remote gunfire, damage, eliminations)
        if (isOnlinePvp) {
          const evQueue = pendingCombatEventsRef.current;
          while (evQueue.fired.length > 0) {
            const ev = evQueue.fired.shift()!;
            if (ev.shooterUid === profileRef.current.uid) continue;
            const wDef = WEAPONS[ev.weaponId] || WEAPONS.vx47;
            audioSys.playGunshot(wDef.category, true);
            if (ev.origin) {
              spawnParticles(ev.origin.x, ev.origin.y, ev.origin.z, 3, 4, 0.7);
              gunfirePings.push({ x: ev.origin.x, z: ev.origin.z, ts: Date.now() });
              if (gunfirePings.length > 10) gunfirePings.shift();
            }
            if (ev.tracerEnd) {
              spawnParticles(ev.tracerEnd.x, ev.tracerEnd.y, ev.tracerEnd.z, 4, 5, 0.55);
            }
          }
          while (evQueue.damage.length > 0) {
            const ev = evQueue.damage.shift()!;
            if (ev.targetUid === profileRef.current.uid) {
              playerState.hp = ev.remainingHp;
              playerState.armor = ev.remainingArmor;
              playerState.helmet = ev.remainingHelmet;
              cameraTrauma = Math.min(1, cameraTrauma + (ev.isHeadshot ? 0.42 : 0.24));
            } else if (ev.attackerUid === profileRef.current.uid) {
              audioSys.playHitMarker(ev.isHeadshot || ev.remainingHp <= 0);
            }
          }
          while (evQueue.eliminated.length > 0) {
            const ev = evQueue.eliminated.shift()!;
            const wName = ev.weaponId === 'safe_zone' ? 'Safe Zone' : WEAPONS[ev.weaponId]?.name || ev.weaponId;
            killFeed.unshift({
              id: `kf_${Date.now()}_${Math.random()}`,
              killer: ev.killerNickname,
              victim: ev.victimNickname,
              weapon: ev.isHeadshot ? `${wName} HS` : wName,
              ts: Date.now(),
            });
            if (killFeed.length > 5) killFeed.pop();
            if (ev.victimUid === profileRef.current.uid) {
              playerState.hp = 0;
              playerState.stance = 'downed';
            } else {
              const actor = remoteActors.get(ev.victimUid);
              if (actor) {
                actor.koTimer = 0.5;
              }
            }
          }

          // Reconcile local authoritative stats & gentle anti-drift from latest server snapshot
          const srvLocal = serverMatchStateRef.current?.localSnap;
          if (srvLocal) {
            playerState.hp = srvLocal.hp;
            playerState.armor = srvLocal.armor;
            playerState.helmet = srvLocal.helmet;
            playerState.kills = srvLocal.kills;
            if (typeof srvLocal.damageDealt === 'number') {
              playerState.damageDealt = srvLocal.damageDealt;
            }
            if (dropPhase === 'grounded' && !playerState.inVehicle && srvLocal.alive !== false) {
              const drift = Math.hypot(srvLocal.x - playerState.x, srvLocal.z - playerState.z);
              if (drift > 6.5) {
                playerState.x = srvLocal.x;
                playerState.z = srvLocal.z;
                playerState.y = srvLocal.y;
              } else if (drift > 2.0) {
                playerState.x = THREE.MathUtils.lerp(playerState.x, srvLocal.x, 0.16);
                playerState.z = THREE.MathUtils.lerp(playerState.z, srvLocal.z, 0.16);
              }
            }
          }
        }

        // Sync & interpolate remote combatants (human + server AI bots) with distance-sorted Android rig cap
        interpolatedRemotes.clear();
        const serverOffsetMs = serverMatchStateRef.current?.serverOffsetMs ?? 0;
        const renderServerTime = Date.now() + serverOffsetMs - 90;
        const maxVisibleRemotes = isLowQualityPreset(curSettings) ? 12 : 20;
        const maxRemoteDraw = Math.max(140, curSettings.renderDistance * 1.15);
        const visibleCandidateRigs: {
          uid: string;
          renderSnap: CombatantSnapshot;
          dist: number;
          isEliminated: boolean;
          inAircraft: boolean;
        }[] = [];

        for (const [uid, latestSnap] of remoteCombatantsRef.current.entries()) {
          if (uid === profileRef.current.uid) continue;

          const history = remoteHistoryRef.current.get(uid);
          let renderSnap = latestSnap;

          if (history && history.length >= 2) {
            let older = history[0];
            let newer = history[history.length - 1];
            let foundPair = false;
            for (let hi = history.length - 2; hi >= 0; hi--) {
              const a = history[hi];
              const b = history[hi + 1];
              const ta = a.serverTime ?? 0;
              const tb = b.serverTime ?? 0;
              if (ta <= renderServerTime && renderServerTime <= tb) {
                older = a;
                newer = b;
                foundPair = true;
                break;
              }
            }
            if (foundPair) {
              const ta = older.serverTime ?? 0;
              const tb = newer.serverTime ?? ta + 50;
              const alpha = tb > ta ? THREE.MathUtils.clamp((renderServerTime - ta) / (tb - ta), 0, 1) : 1;
              const yawDelta = Math.atan2(
                Math.sin(newer.yaw - older.yaw),
                Math.cos(newer.yaw - older.yaw)
              );
              renderSnap = {
                ...newer,
                x: THREE.MathUtils.lerp(older.x, newer.x, alpha),
                y: THREE.MathUtils.lerp(older.y, newer.y, alpha),
                z: THREE.MathUtils.lerp(older.z, newer.z, alpha),
                yaw: older.yaw + yawDelta * alpha,
              };
            } else {
              const tail = history[history.length - 1];
              const tailTs = tail.serverTime ?? 0;
              const extraSec = THREE.MathUtils.clamp((renderServerTime - tailTs) / 1000, 0, 0.12);
              renderSnap = {
                ...tail,
                x: tail.x + (tail.vx ?? 0) * extraSec,
                z: tail.z + (tail.vz ?? 0) * extraSec,
              };
            }
          }

          interpolatedRemotes.set(uid, renderSnap);
          const dist = Math.hypot(renderSnap.x - playerState.x, renderSnap.z - playerState.z);
          const isEliminated = renderSnap.alive === false || renderSnap.stance === 'eliminated';
          const inAircraft = renderSnap.dropPhase === 'aircraft';
          visibleCandidateRigs.push({ uid, renderSnap, dist, isEliminated, inAircraft });
        }

        visibleCandidateRigs.sort((a, b) => a.dist - b.dist);
        let activeVisibleRigCount = 0;

        for (const item of visibleCandidateRigs) {
          const { uid, renderSnap, dist: remoteDist, isEliminated, inAircraft } = item;
          let actor = remoteActors.get(uid);

          if (isEliminated) {
            if (actor) {
              if (actor.koTimer > 0 && actor.rig.root.visible) {
                actor.koTimer -= dt;
                actor.rig.root.rotation.x = THREE.MathUtils.lerp(
                  actor.rig.root.rotation.x,
                  Math.PI / 2,
                  dt * 10
                );
              } else {
                actor.rig.root.visible = false;
              }
              actor.parachute.visible = false;
            }
            continue;
          }

          const withinBudget =
            !inAircraft &&
            remoteDist <= maxRemoteDraw &&
            activeVisibleRigCount < maxVisibleRemotes;

          if (!withinBudget) {
            if (actor) {
              actor.rig.root.visible = false;
              actor.parachute.visible = false;
            }
            continue;
          }
          activeVisibleRigCount += 1;

          const desiredWeapon = renderSnap.weaponId || 'vx47';
          const desiredScope: ScopeId = renderSnap.scopeId || 'none';
          const isFriendlyRemote = renderSnap.teamId === localTeamId;
          if (!actor) {
            const rig = createCharacterRig(
              renderSnap.equipped || {
                ...profileRef.current.equipped,
                characterId: renderSnap.characterId || 'char_nyx',
              },
              isFriendlyRemote
            );
            rig.weaponMount.add(createWeaponMesh(desiredWeapon, 'wskin_factory', desiredScope));
            const parachute = createParachuteMesh(
              renderSnap.equipped?.parachuteId || profileRef.current.equipped.parachuteId
            );
            parachute.visible = false;
            rig.bodyPivot.add(parachute);
            scene.add(rig.root);
            actor = {
              rig,
              parachute,
              weaponId: desiredWeapon,
              scopeId: desiredScope,
              koTimer: 0,
              lastX: renderSnap.x,
              lastZ: renderSnap.z,
              distancePhase: 0,
            };
            remoteActors.set(uid, actor);
          } else if (actor.weaponId !== desiredWeapon || actor.scopeId !== desiredScope) {
            while (actor.rig.weaponMount.children.length > 0) {
              const old = actor.rig.weaponMount.children[0];
              actor.rig.weaponMount.remove(old);
              disposeObject3D(old);
            }
            actor.rig.weaponMount.add(createWeaponMesh(desiredWeapon, 'wskin_factory', desiredScope));
            actor.weaponId = desiredWeapon;
            actor.scopeId = desiredScope;
          }

          actor.rig.root.rotation.x = 0;
          actor.rig.root.visible = true;
          actor.parachute.visible = renderSnap.dropPhase === 'parachute';

          const stepMove = Math.hypot(renderSnap.x - actor.lastX, renderSnap.z - actor.lastZ);
          actor.lastX = renderSnap.x;
          actor.lastZ = renderSnap.z;
          actor.distancePhase += stepMove * 2.5;

          actor.rig.root.position.set(renderSnap.x, renderSnap.y, renderSnap.z);
          actor.rig.root.rotation.y = renderSnap.yaw + Math.PI;

          if (remoteDist <= 42 || frameCounter % 2 === 0) {
            const poseMode =
              renderSnap.dropPhase === 'skydiving' ||
              renderSnap.dropPhase === 'parachute' ||
              renderSnap.animState === 'jump'
                ? 'jump'
                : renderSnap.stance === 'downed'
                ? 'downed'
                : renderSnap.stance === 'prone'
                ? 'prone'
                : renderSnap.stance === 'crouch'
                ? 'crouch'
                : renderSnap.animState === 'run' || stepMove > 6.5 * dt
                ? 'run'
                : renderSnap.animState === 'walk' || stepMove > 0.4 * dt
                ? 'walk'
                : 'lobbyIdle';

            updateCharacterPose(actor.rig, {
              mode: poseMode,
              time: elapsed,
              dt,
              distancePhase: actor.distancePhase,
              aiming: renderSnap.shooting,
            });
          }
        }

        // Update pooled particles
        for (let i = 0; i < PARTICLE_POOL; i++) {
          const p = particles[i];
          if (p.active) {
            p.life -= dt;
            if (p.life <= 0) {
              p.active = false;
              p.y = -50;
            } else {
              p.x += p.vx * dt;
              p.y += p.vy * dt;
              p.z += p.vz * dt;
              p.vy -= 9 * dt;
            }
          }
          _v1.set(p.x, p.y, p.z);
          const sScale = p.active ? p.scale * (p.life / p.maxLife) : 0.001;
          _scale.set(sScale, sScale, sScale);
          _mat.compose(_v1, _quat, _scale);
          particleInst.setMatrixAt(i, _mat);
        }
        particleInst.instanceMatrix.needsUpdate = true;

        // Third-Person / Aircraft Cinematic / Scope ADS Camera with spring-arm wall obstruction
        const isAds = dropPhase === 'grounded' && (mouseAiming || bridge.aiming) && !playerState.inVehicle;
        const activeWeaponSlot = playerState.weapons[playerState.activeSlotIndex];
        const activeScopeId: ScopeId = activeWeaponSlot?.scopeId || 'none';
        const effectiveZoom = getEffectiveAdsZoom(activeWeaponSlot.weaponId, activeScopeId);
        const aimSensScale = getScopeSensitivityMultiplier(activeScopeId, isAds);

        adsTransition = THREE.MathUtils.damp(adsTransition, isAds ? 1 : 0, 14, dt);

        const targetFov =
          dropPhase === 'aircraft'
            ? 68
            : dropPhase === 'skydiving'
            ? 74
            : playerState.inVehicle
            ? 70
            : THREE.MathUtils.lerp(62, 62 / effectiveZoom, adsTransition);
        if (Math.abs(camera.fov - targetFov) > 0.08) {
          camera.fov = THREE.MathUtils.damp(camera.fov, targetFov, 14, dt);
          camera.updateProjectionMatrix();
        }

        const dampFactor = 1 - Math.exp(-16 * dt);
        if (dropPhase === 'aircraft') {
          const backX = -Math.sin(planeYaw) * 24;
          const backZ = -Math.cos(planeYaw) * 24;
          const sideX = Math.cos(planeYaw) * 11;
          const sideZ = -Math.sin(planeYaw) * 11;
          camCurrentPos.lerp(
            _v1.set(
              aircraftRig.group.position.x + backX + sideX,
              aircraftRig.group.position.y + 9.5,
              aircraftRig.group.position.z + backZ + sideZ
            ),
            dampFactor
          );
          camCurrentLook.lerp(
            _v2.set(
              aircraftRig.group.position.x + Math.sin(planeYaw) * 4,
              aircraftRig.group.position.y - 4.0,
              aircraftRig.group.position.z + Math.cos(planeYaw) * 4
            ),
            dampFactor
          );
        } else {
          const scopeCamTighten =
            activeScopeId === 'scope_4x' || activeScopeId === 'scope_3x'
              ? 1.55
              : activeScopeId === 'scope_2x'
              ? 1.95
              : 2.4;
          const camDist =
            dropPhase === 'skydiving' || dropPhase === 'parachute'
              ? 6.6
              : playerState.inVehicle
              ? 7.4
              : THREE.MathUtils.lerp(4.8, scopeCamTighten, adsTransition);
          const camHeight =
            dropPhase === 'skydiving' || dropPhase === 'parachute'
              ? 3.4
              : playerState.inVehicle
              ? 2.6
              : playerState.stance === 'crouch'
              ? 1.45
              : playerState.stance === 'prone'
              ? 0.95
              : 1.92;
          const shoulderOffset = THREE.MathUtils.lerp(0.55, 0.42, adsTransition);

          const rawCamX =
            playerState.x +
            Math.sin(playerState.yaw) * camDist +
            Math.cos(playerState.yaw) * shoulderOffset;
          const rawCamZ =
            playerState.z +
            Math.cos(playerState.yaw) * camDist -
            Math.sin(playerState.yaw) * shoulderOffset;
          const rawCamY = playerState.y + camHeight + playerState.pitch * 2.2;

          const pivotY =
            playerState.y +
            (playerState.stance === 'prone'
              ? 0.55
              : playerState.stance === 'crouch'
              ? 1.15
              : 1.55);

          let safeCam: { x: number; y: number; z: number };
          if (dropPhase === 'grounded') {
            safeCam = resolveCameraObstructionSpatial(
              { x: playerState.x, y: pivotY, z: playerState.z },
              { x: rawCamX, y: rawCamY, z: rawCamZ },
              world.spatialGrid,
              groundHeightAt,
              0.45,
              getWorldSeaBoundaryRadiusAt,
              OCEAN_WATER_LEVEL
            );
          } else {
            const boundedCam = clampToWorldSeaBoundary(rawCamX, rawCamZ, 0.45);
            safeCam = {
              x: boundedCam.x,
              y: Math.max(
                groundHeightAt(boundedCam.x, boundedCam.z) + 0.6,
                OCEAN_WATER_LEVEL + 0.6,
                rawCamY
              ),
              z: boundedCam.z,
            };
          }

          camCurrentPos.lerp(_v1.set(safeCam.x, safeCam.y, safeCam.z), dampFactor);

          const lookX = playerState.x - Math.sin(playerState.yaw) * 14;
          const lookZ = playerState.z - Math.cos(playerState.yaw) * 14;
          const lookY =
            dropPhase === 'skydiving'
              ? playerState.y - 6
              : playerState.y + 1.45 - playerState.pitch * 6;
          camCurrentLook.lerp(_v2.set(lookX, lookY, lookZ), dampFactor);
        }

        camera.position.copy(camCurrentPos);
        camera.lookAt(camCurrentLook);

        if (cameraTrauma > 0.01) {
          const shake = cameraTrauma * cameraTrauma * 0.04;
          camera.rotation.z += (Math.random() - 0.5) * shake;
          camera.rotation.x += (Math.random() - 0.5) * shake;
          cameraTrauma = Math.max(0, cameraTrauma - dt * 2.8);
        }

        void endCbRef;

        // Throttled Authoritative Multiplayer Input Sync (~20Hz)
        const nowMs = performance.now();
        if (nowMs - lastNetEmit > 48) {
          lastNetEmit = nowMs;
          const curSpeed =
            dropPhase === 'aircraft'
              ? 0
              : playerState.inVehicle
              ? 18.5
              : playerState.stance === 'prone'
              ? 2.8
              : playerState.stance === 'crouch'
              ? 4.4
              : isSprinting
              ? 9.6
              : 6.2;
          const sinY = Math.sin(playerState.yaw);
          const cosY = Math.cos(playerState.yaw);
          const curVx = (-sinY * inputY + cosY * inputX) * curSpeed;
          const curVz = (-cosY * inputY - sinY * inputX) * curSpeed;
          const localAnim =
            dropPhase === 'skydiving' || dropPhase === 'parachute' || !playerState.grounded
              ? 'jump'
              : playerState.stance === 'downed'
              ? 'downed'
              : playerState.stance === 'prone'
              ? 'prone'
              : playerState.stance === 'crouch'
              ? 'crouch'
              : mag > 0.05
              ? isSprinting
                ? 'run'
                : 'walk'
              : 'idle';

          multiplayer.sendMatchInput({
            x: Number(playerState.x.toFixed(2)),
            y: Number(playerState.y.toFixed(2)),
            z: Number(playerState.z.toFixed(2)),
            vx: Number(curVx.toFixed(2)),
            vz: Number(curVz.toFixed(2)),
            yaw: Number(playerState.yaw.toFixed(3)),
            pitch: Number(playerState.pitch.toFixed(3)),
            stance: playerState.stance,
            animState: localAnim,
            dropPhase,
            weaponId: playerState.weapons[playerState.activeSlotIndex].weaponId,
            scopeId: activeScopeId,
            shooting: mouseFiring || bridge.firing,
          });
        }

        // Throttled React HUD Snapshot (~10Hz)
        if (nowMs - lastHudEmit > 95) {
          lastHudEmit = nowMs;
          const timeLabel = activeTimeLabel;
          const floorNow = getWalkableFloorHeightSpatial(
            playerState.x,
            playerState.z,
            playerState.y,
            world.spatialGrid,
            groundHeightAt
          );
          const altMeters = Math.max(0, Math.round(playerState.y - floorNow));
          const zoneNav = computeZoneDistanceAndHeading({
            playerX: playerState.x,
            playerZ: playerState.z,
            playerYaw: playerState.yaw,
            zone: safeZone,
          });
          const liveTeammates = Array.from(interpolatedRemotes.values()).filter(
            (r) => r.teamId === localTeamId
          );
          const remoteAliveCount =
            Array.from(interpolatedRemotes.values()).filter(
              (r) => r.alive !== false && r.stance !== 'eliminated'
            ).length + (playerState.hp > 0 ? 1 : 0);
          const srvAliveCount = isOnlinePvp
            ? serverMatchStateRef.current?.aliveCount ?? remoteAliveCount
            : aliveEnemies + (playerState.hp > 0 ? 1 : 0);
          const srvTotalCount = isOnlinePvp
            ? serverMatchStateRef.current?.totalCount ?? Math.max(totalCombatantsCount, remoteCombatantsRef.current.size + 1)
            : 1 + bots.length;

          hudCbRef.current({
            aliveCount: srvAliveCount,
            totalCount: srvTotalCount,
            kills: playerState.kills,
            damageDealt: playerState.damageDealt,
            hp: Math.round(playerState.hp),
            maxHp: playerState.maxHp,
            ep: Math.round(playerState.ep),
            maxEp: playerState.maxEp,
            armor: Math.round(playerState.armor),
            armorTier: playerState.armorTier,
            helmet: Math.round(playerState.helmet),
            helmetTier: playerState.helmetTier,
            backpackTier: playerState.backpackTier,
            medkits: playerState.medkits,
            bandages: playerState.bandages,
            throwables: playerState.throwables,
            stamina: Math.round(playerState.stamina),
            stance: playerState.stance,
            reviveProgress: playerState.reviveProgress,
            weapons: playerState.weapons.map((w) => ({ ...w })),
            activeSlotIndex: playerState.activeSlotIndex,
            activeScopeId,
            scopeInventory: [...playerState.scopeInventory],
            adsTransition: Number(adsTransition.toFixed(2)),
            effectiveZoom,
            aimSensitivityScale: aimSensScale,
            isReloading: playerState.reloadingUntil > nowMs,
            reloadProgress: Number(reloadProgress.toFixed(2)),
            isEquipping: equipTimer > 0.01,
            isAiming: isAds,
            isSprinting: playerState.isSprinting,
            dropPhase,
            introCountdownSec,
            introSubtitle:
              isDropMatch && dropPhase === 'aircraft' && introElapsed < 5.0
                ? 'WELCOME TO WAR!'
                : '',
            altitudeMeters: altMeters,
            canJumpFromPlane: dropPhase === 'aircraft' && introElapsed >= 0.5,
            canDeployParachute: dropPhase === 'skydiving' && altMeters > 26,
            flightPath: isDropMatch ? activeFlight : null,
            nearbyLoot,
            nearbyReviveTarget: nearbyRevive ? { id: nearbyRevive.id, nickname: nearbyRevive.nickname } : null,
            nearbyVehicle: nearVehicle,
            inVehicle: playerState.inVehicle,
            safeZone: { ...safeZone },
            outsideZone: outsideNow,
            nextZoneDistanceMeters: zoneNav.distanceToNextZoneMeters,
            compassHeadingDeg: zoneNav.compassHeadingDeg,
            timeOfDayLabel: timeLabel,
            pingMs: multiplayer.getPingMs(),
            killFeed: [...killFeed],
            playerPos: { x: playerState.x, z: playerState.z, yaw: playerState.yaw },
            currentRegionName: getBermudaRegionAt(playerState.x, playerState.z).name,
            teammates: liveTeammates.map((r, idx) => ({
              id: r.uid || r.id,
              index: idx + 2,
              nickname: r.nickname,
              x: r.x,
              z: r.z,
              hp: Math.round(r.hp),
              maxHp: r.maxHp,
              stance: r.stance,
              distanceMeters: Math.round(Math.hypot(r.x - playerState.x, r.z - playerState.z)),
              voiceActive: false,
            })),
            gunfirePings: [...gunfirePings],
            supplyDrops: world.lootItems.filter((l) => l.kind === 'crate' && !takenLootIdsRef.current.has(l.id)).map((l) => ({ id: l.id, x: l.x, z: l.z })),
            matchElapsedSec: Math.round(matchElapsed),
            connectionStatus: connectionStatusRef.current,
            isOnlinePvp,
          });
        }
      }

      renderer.render(scene, camera);

      const frameDurationMs = performance.now() - frameStartMs;
      if (!isSoftwareGl && adaptiveCtrl.recordFrame(Math.max(dt * 1000, frameDurationMs))) {
        applyRuntimeRendererSettings(
          renderer,
          curSettings,
          adaptiveCtrl.getEffectiveResolutionScale(),
          isSoftwareGl,
          adaptiveCtrl.shouldDisableShadows()
        );
        sunLight.castShadow =
          !isSoftwareGl &&
          !isLowQualityPreset(curSettings) &&
          curSettings.shadowQuality !== 'Off' &&
          !adaptiveCtrl.shouldDisableShadows();
      }

      if (isSoftwareGl) {
        afterDraw(renderer, tick, (id) => {
          frameId = id;
        });
      } else {
        frameId = requestAnimationFrame(tick);
      }
    };

    if (isSoftwareGl) {
      renderer.render(scene, camera);
      afterDraw(renderer, tick, (id) => {
        frameId = id;
      });
    } else {
      frameId = requestAnimationFrame(tick);
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      canvas.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      canvas.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('deviceorientation', onDeviceOrientation);
      window.removeEventListener('resize', onResize);
      disposeObject3D(scene);
      world.texturesToDispose.forEach((t) => t.dispose());
      world.materialsToDispose.forEach((m) => m.dispose());
      skyboxController.dispose();
      renderer.dispose();
    };
  }, [matchSeed, mode]);

  return (
    <div
      ref={mountRef}
      data-testid="battle-3d-canvas"
      className="fixed inset-0 w-full h-full cursor-crosshair"
    />
  );
};
