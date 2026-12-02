import crypto from 'crypto';
import type { WebSocket, WebSocketServer } from 'ws';
import { BOT_AI_NAMES, BOT_LOADOUT_PRESETS, WEAPONS } from '../src/game/catalog.ts';
import {
  BERMUDA_BOT_PATROL_WAYPOINTS,
  BERMUDA_LOOT_DEFS,
  clampToWorldSeaBoundary,
  groundHeightAt,
} from '../src/game/bermudaMap.ts';
import {
  computeBotHitChance,
  computeBotShotDamage,
  findNearestBotLoot,
  getBotDifficultyConfig,
  pickNextPatrolPoint,
} from '../src/game/botAi.ts';
import {
  INDONESIA_SERVER_ID,
  arePartiesMatchmakingCompatible,
  computeAuthoritativeMatchRewards,
  computeWeaponDamage,
  getBotDifficultyForExperience,
  getMatchmakingQueueKey,
  getRankTierForPoints,
  getTeamSizeMaxMembers,
  isOutsideSafeZone,
  normalizeExperienceLevel,
  normalizeGameMode,
  normalizeServerRegion,
  stepSafeZone,
} from '../src/game/rules.ts';
import type {
  AuthoritativeMatchResult,
  BotDifficulty,
  CombatantSnapshot,
  DropPhase,
  EquippedLoadout,
  ExperienceLevel,
  FlightPath,
  GameMode,
  MatchmakingStatusPayload,
  PreMatchLobbyState,
  PreMatchPlayerEntry,
  RankTier,
  SafeZoneState,
  ServerRegion,
  TeamSize,
} from '../src/game/types.ts';
import { verifyFirebaseIdToken } from './authVerify.ts';

export interface ServerProfileRecord {
  uid: string;
  playerCode: string;
  nickname: string;
  level: number;
  rankTier: RankTier;
  rankPoints: number;
  characterId: string;
  equipped?: EquippedLoadout;
  totalMatches: number;
  totalWins: number;
  totalEliminations: number;
  seasonNumber: number;
  verifiedAuth: boolean;
  updatedAt: number;
}

export interface PlayerSession {
  uid: string;
  playerCode: string;
  nickname: string;
  level: number;
  characterId: string;
  equipped?: EquippedLoadout;
  rankPoints: number;
  rankTier: RankTier;
  region: ServerRegion;
  experienceLevel: ExperienceLevel;
  botDifficulty: BotDifficulty;
  status: 'online' | 'in_lobby' | 'in_match';
  partyId: string | null;
  preMatchRoomId: string | null;
  matchId: string | null;
  pingMs: number;
  lastHeartbeat: number;
  verifiedAuth: boolean;
  ws: WebSocket;
}

export interface PartyMemberData {
  uid: string;
  playerCode: string;
  nickname: string;
  level: number;
  rankTier: RankTier;
  rankPoints: number;
  characterId: string;
  equipped?: EquippedLoadout;
  ready: boolean;
  isLeader: boolean;
  voiceActive: boolean;
  pingMs: number;
}

export interface PartyRoom {
  partyId: string;
  leaderUid: string;
  mode: GameMode;
  teamSize: TeamSize;
  region: ServerRegion;
  status: 'open' | 'matchmaking' | 'in_match';
  members: Map<string, PartyMemberData>;
}

interface QueueEntry {
  partyId: string;
  queueKey: string;
  mode: GameMode;
  teamSize: TeamSize;
  region: ServerRegion;
  botDifficulty: BotDifficulty;
  avgLevel: number;
  avgRankPoints: number;
  avgPingMs: number;
  queuedAt: number;
  timeoutAt: number;
}

interface PreMatchRoom {
  roomId: string;
  mode: GameMode;
  teamSize: TeamSize;
  region: ServerRegion;
  queueKey: string;
  maxPlayers: number;
  minPlayersToStart: number;
  countdownSec: number;
  status: 'gathering' | 'countdown' | 'launching';
  botDifficulty: BotDifficulty;
  botsEnabled: boolean;
  rankedRuleNotice?: string;
  partyIds: Set<string>;
  players: Map<string, PreMatchPlayerEntry>;
  createdAt: number;
}

interface PositionHistorySample {
  ts: number;
  x: number;
  y: number;
  z: number;
  stance: CombatantSnapshot['stance'];
}

interface ServerBotBrain {
  jumpAtSec: number;
  jumped: boolean;
  targetX: number;
  targetZ: number;
  waitTimer: number;
  fireCooldown: number;
  thinkTimer: number;
  strafeDir: number;
  jumpYOffset: number;
  jumpVelY: number;
  jumpCooldown: number;
}

interface MatchCombatant {
  uid: string;
  playerCode: string;
  nickname: string;
  level: number;
  rankTier: RankTier;
  isBot: boolean;
  botDifficulty?: BotDifficulty;
  botBrain?: ServerBotBrain;
  characterId: string;
  equipped?: EquippedLoadout;
  teamId: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  yaw: number;
  pitch: number;
  hp: number;
  maxHp: number;
  armor: number;
  armorTier: number;
  helmet: number;
  helmetTier: number;
  stance: CombatantSnapshot['stance'];
  animState: string;
  dropPhase: DropPhase;
  weaponId: string;
  scopeId: string;
  kills: number;
  damageDealt: number;
  alive: boolean;
  connected: boolean;
  disconnectedAt: number | null;
  lastProcessedSeq: number;
  lastInputAt: number;
  lastFireAt: number;
  eliminatedAt: number | null;
  placement: number | null;
  pingMs: number;
  shooting: boolean;
  positionHistory: PositionHistorySample[];
}

interface MatchRoom {
  matchId: string;
  mode: GameMode;
  teamSize: TeamSize;
  region: ServerRegion;
  queueKey: string;
  seed: number;
  flightPath: FlightPath;
  safeZone: SafeZoneState;
  createdAt: number;
  startedAt: number;
  lastTickAt: number;
  ended: boolean;
  combatants: Map<string, MatchCombatant>;
  takenLootIds: Set<string>;
  validatedUids: Set<string>;
  resultsByUid: Map<string, AuthoritativeMatchResult>;
}

export interface ServerLeaderboardRecord {
  uid: string;
  playerCode: string;
  nickname: string;
  level: number;
  rankTier: RankTier;
  rankPoints: number;
  totalWins: number;
  totalEliminations: number;
  characterId: string;
  seasonNumber: number;
  updatedAt: number;
}

export interface WorldChatMsg {
  id: string;
  senderUid: string;
  senderNickname: string;
  rankTier: RankTier;
  text: string;
  ts: number;
}

export interface MultiplayerEngineOptions {
  firebaseProjectId?: string;
  minPlayersToStart?: number;
  maxRoomPlayers?: number;
  matchmakingTimeoutMs?: number;
  preMatchCountdownSec?: number;
  preMatchAllReadySec?: number;
  tickRateHz?: number;
  reconnectGraceMs?: number;
  heartbeatTimeoutMs?: number;
  hmacSecret?: string;
  enableBotAutoFill?: boolean;
  botFillDelayMs?: number;
  botFillTargetPlayers?: number;
}

const RANKED_BOT_RULE_NOTICE =
  'Aturan Ranked Indonesia: Slot kosong diisi AI Bot adaptif agar matchmaking cepat tanpa menunggu lama. Komposisi Pemain Manusia vs AI Bot ditampilkan transparan sebelum terjun.';

function isBotUid(uid: string): boolean {
  return uid.startsWith('bot_');
}

function sendJson(ws: WebSocket, type: string, payload: unknown) {
  if (ws.readyState === 1 /* WebSocket.OPEN */) {
    ws.send(JSON.stringify({ type, payload }));
  }
}

function generateBermudaFlightPath(seed: number): FlightPath {
  const angle = ((seed % 360) * Math.PI) / 180;
  const dist = 165;
  const startX = Math.cos(angle) * dist;
  const startZ = Math.sin(angle) * dist;
  return {
    startX: Number(startX.toFixed(1)),
    startZ: Number(startZ.toFixed(1)),
    endX: Number((-startX).toFixed(1)),
    endZ: Number((-startZ).toFixed(1)),
    altitude: 88,
    durationSec: 18,
  };
}

function createInitialSafeZone(seed: number): SafeZoneState {
  const ox = ((seed % 37) - 18) * 1.4;
  const oz = (((Math.floor(seed / 7)) % 37) - 18) * 1.4;
  return {
    phase: 1,
    centerX: 0,
    centerZ: 0,
    currentRadius: 210,
    targetRadius: 145,
    nextCenterX: Number(ox.toFixed(1)),
    nextCenterZ: Number(oz.toFixed(1)),
    phaseTimeRemaining: 22,
    isShrinking: false,
    damagePerSecond: 2,
  };
}

export function createMultiplayerEngine(options: MultiplayerEngineOptions = {}) {
  const firebaseProjectId = options.firebaseProjectId || 'gen-lang-client-0055092992';
  const minPlayersToStart = Math.max(2, options.minPlayersToStart ?? 2);
  const maxRoomPlayers = Math.max(2, Math.min(50, options.maxRoomPlayers ?? 50));
  const enableBotAutoFill = options.enableBotAutoFill ?? true;
  const botFillDelayMs = Math.max(300, options.botFillDelayMs ?? 2400);
  const botFillTargetPlayers = Math.max(
    2,
    Math.min(maxRoomPlayers, options.botFillTargetPlayers ?? maxRoomPlayers)
  );
  const matchmakingTimeoutMs = Math.max(1500, options.matchmakingTimeoutMs ?? 45_000);
  const preMatchCountdownSec = Math.max(1, options.preMatchCountdownSec ?? 8);
  const preMatchAllReadySec = Math.max(1, options.preMatchAllReadySec ?? 2);
  const tickRateHz = Math.max(10, Math.min(30, options.tickRateHz ?? 20));
  const reconnectGraceMs = Math.max(1500, options.reconnectGraceMs ?? 25_000);
  const heartbeatTimeoutMs = Math.max(5000, options.heartbeatTimeoutMs ?? 20_000);
  const hmacSecret =
    options.hmacSecret ||
    process.env.MATCH_SIGNING_SECRET ||
    crypto.randomBytes(24).toString('hex');

  const sessions = new Map<string, PlayerSession>();
  const serverProfiles = new Map<string, ServerProfileRecord>();
  const parties = new Map<string, PartyRoom>();
  const matchmakingQueues = new Map<string, QueueEntry[]>();
  const preMatchRooms = new Map<string, PreMatchRoom>();
  const matches = new Map<string, MatchRoom>();
  const serverLeaderboard = new Map<string, ServerLeaderboardRecord>();
  const validatedMatchCache = new Map<string, Map<string, AuthoritativeMatchResult>>();
  const disconnectTimers = new Map<string, NodeJS.Timeout>();

  const worldChatHistory: WorldChatMsg[] = [
    {
      id: 'w_boot_1',
      senderUid: 'system_sakura',
      senderNickname: 'Sakura HQ',
      rankTier: 'Master',
      text: 'SERVER: INDONESIA 🇮🇩 (ID-JKT-01) aktif! Pilih mode Classic, Ranked, atau Training dan bertarung di Pulau Bermuda.',
      ts: Date.now() - 60_000,
    },
  ];

  function signMatchResult(result: Omit<AuthoritativeMatchResult, 'validationSignature'>): string {
    const payload = `${result.matchId}|${result.uid}|${result.mode}|${result.placement}|${result.eliminations}|${result.damageDealt}|${result.survivalSeconds}|${result.xpEarned}|${result.coinsEarned}|${result.rankDelta}`;
    return crypto.createHmac('sha256', hmacSecret).update(payload).digest('hex').slice(0, 32);
  }

  function serializeParty(party: PartyRoom) {
    return {
      partyId: party.partyId,
      leaderUid: party.leaderUid,
      mode: party.mode,
      teamSize: party.teamSize,
      status: party.status,
      members: Array.from(party.members.values()).map((m) => ({
        uid: m.uid,
        nickname: m.nickname,
        level: m.level,
        characterId: m.characterId,
        ready: m.ready,
        isLeader: m.isLeader,
        voiceActive: m.voiceActive,
        pingMs: m.pingMs,
      })),
    };
  }

  function broadcastParty(party: PartyRoom) {
    const data = serializeParty(party);
    for (const member of party.members.values()) {
      const sess = sessions.get(member.uid);
      if (sess) {
        sendJson(sess.ws, 'party:state', data);
      }
    }
  }

  function broadcastPresence() {
    const onlineList = Array.from(sessions.values()).map((s) => ({
      uid: s.uid,
      nickname: s.nickname,
      level: s.level,
      characterId: s.characterId,
      status: s.status,
      pingMs: s.pingMs,
    }));
    for (const s of sessions.values()) {
      sendJson(s.ws, 'presence:update', onlineList);
    }
  }

  function serializeCombatant(c: MatchCombatant, viewerUid?: string): CombatantSnapshot {
    return {
      id: c.uid,
      uid: c.uid,
      playerCode: c.playerCode,
      nickname: c.nickname,
      level: c.level,
      rankTier: c.rankTier,
      isLocal: viewerUid ? c.uid === viewerUid : false,
      isBot: c.isBot,
      botDifficulty: c.botDifficulty,
      teamId: c.teamId,
      characterId: c.characterId,
      equipped: c.equipped,
      x: Number(c.x.toFixed(3)),
      y: Number(c.y.toFixed(3)),
      z: Number(c.z.toFixed(3)),
      vx: Number(c.vx.toFixed(2)),
      vz: Number(c.vz.toFixed(2)),
      yaw: Number(c.yaw.toFixed(4)),
      pitch: Number(c.pitch.toFixed(4)),
      hp: Math.round(c.hp),
      maxHp: c.maxHp,
      armor: Math.round(c.armor),
      helmet: Math.round(c.helmet),
      stance: c.stance,
      animState: c.animState,
      dropPhase: c.dropPhase,
      weaponId: c.weaponId,
      scopeId: (c.scopeId || 'none') as CombatantSnapshot['scopeId'],
      kills: c.kills,
      damageDealt: Math.round(c.damageDealt),
      alive: c.alive,
      connected: c.connected,
      lastProcessedSeq: c.lastProcessedSeq,
      serverTime: Date.now(),
      placement: c.placement ?? undefined,
      pingMs: c.pingMs,
      shooting: c.shooting,
    };
  }

  function sendQueueStatusToParty(party: PartyRoom, statusPayload: MatchmakingStatusPayload) {
    for (const member of party.members.values()) {
      const sess = sessions.get(member.uid);
      if (sess) {
        sendJson(sess.ws, 'matchmaking:status', statusPayload);
      }
    }
  }

  function getPreMatchCounts(room: PreMatchRoom) {
    let humanCount = 0;
    let botCount = 0;
    for (const p of room.players.values()) {
      if (p.isBot || isBotUid(p.uid)) botCount += 1;
      else humanCount += 1;
    }
    return { humanCount, botCount };
  }

  function broadcastPreMatchState(room: PreMatchRoom) {
    const { humanCount, botCount } = getPreMatchCounts(room);
    const payload: PreMatchLobbyState = {
      roomId: room.roomId,
      mode: room.mode,
      teamSize: room.teamSize,
      region: INDONESIA_SERVER_ID,
      maxPlayers: room.maxPlayers,
      countdownSec: Math.max(0, Math.ceil(room.countdownSec)),
      status: room.status,
      players: Array.from(room.players.values()),
      humanCount,
      botCount,
      botsEnabled: botCount > 0 || room.botsEnabled,
      rankedRuleNotice:
        room.mode === 'Ranked' && botCount > 0 ? room.rankedRuleNotice || RANKED_BOT_RULE_NOTICE : undefined,
    };
    for (const p of room.players.values()) {
      if (p.isBot || isBotUid(p.uid)) continue;
      const sess = sessions.get(p.uid);
      if (sess) {
        sendJson(sess.ws, 'prematch:state', payload);
      }
    }
  }

  function removeFromQueue(partyId: string) {
    for (const [qKey, list] of matchmakingQueues.entries()) {
      const filtered = list.filter((e) => e.partyId !== partyId);
      if (filtered.length !== list.length) {
        if (filtered.length === 0) matchmakingQueues.delete(qKey);
        else matchmakingQueues.set(qKey, filtered);
      }
    }
  }

  function ensurePartyForUser(sess: PlayerSession): PartyRoom {
    if (sess.partyId && parties.has(sess.partyId)) {
      return parties.get(sess.partyId)!;
    }
    const partyId = `PTY-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const party: PartyRoom = {
      partyId,
      leaderUid: sess.uid,
      mode: 'Classic',
      teamSize: 'Squad',
      region: sess.region,
      status: 'open',
      members: new Map([
        [
          sess.uid,
          {
            uid: sess.uid,
            playerCode: sess.playerCode,
            nickname: sess.nickname,
            level: sess.level,
            rankTier: sess.rankTier,
            rankPoints: sess.rankPoints,
            characterId: sess.characterId,
            equipped: sess.equipped,
            ready: true,
            isLeader: true,
            voiceActive: false,
            pingMs: sess.pingMs,
          },
        ],
      ]),
    };
    parties.set(partyId, party);
    sess.partyId = partyId;
    return party;
  }

  function removeFromParty(uid: string) {
    const sess = sessions.get(uid);
    if (!sess || !sess.partyId) return;
    const party = parties.get(sess.partyId);
    sess.partyId = null;
    if (!party) return;

    party.members.delete(uid);
    if (party.members.size === 0) {
      removeFromQueue(party.partyId);
      parties.delete(party.partyId);
      return;
    }
    if (party.leaderUid === uid) {
      const nextLeader = Array.from(party.members.values())[0];
      if (nextLeader) {
        party.leaderUid = nextLeader.uid;
        nextLeader.isLeader = true;
      }
    }
    broadcastParty(party);
  }

  function leavePreMatchRoom(uid: string) {
    const sess = sessions.get(uid);
    if (!sess || !sess.preMatchRoomId) return;
    const room = preMatchRooms.get(sess.preMatchRoomId);
    sess.preMatchRoomId = null;
    if (!room) return;

    room.players.delete(uid);
    if (sess.partyId) {
      const p = parties.get(sess.partyId);
      if (p) {
        p.status = 'open';
        broadcastParty(p);
      }
    }

    const { humanCount } = getPreMatchCounts(room);
    if (humanCount === 0 || (!room.botsEnabled && room.players.size < room.minPlayersToStart)) {
      // Disband pre-match room or revert remaining players to lobby/queue notice
      for (const remaining of room.players.values()) {
        if (remaining.isBot || isBotUid(remaining.uid)) continue;
        const rs = sessions.get(remaining.uid);
        if (rs) {
          rs.preMatchRoomId = null;
          if (rs.partyId) {
            const rp = parties.get(rs.partyId);
            if (rp) {
              rp.status = 'open';
              broadcastParty(rp);
            }
          }
          sendJson(rs.ws, 'prematch:cancelled', {
            roomId: room.roomId,
            reason: 'Pemain lain meninggalkan lobby pre-match.',
          });
        }
      }
      preMatchRooms.delete(room.roomId);
      return;
    }

    broadcastPreMatchState(room);
  }

  function createBotEquipped(presetIndex: number): EquippedLoadout {
    const preset = BOT_LOADOUT_PRESETS[presetIndex % BOT_LOADOUT_PRESETS.length];
    return {
      characterId: preset.characterId,
      topId: preset.topId,
      pantsId: preset.pantsId,
      shoesId: preset.shoesId,
      hatId: preset.hatId,
      weaponSkinId: 'wskin_factory',
      emoteId: 'emote_salute',
      backpackId: preset.backpackId,
      parachuteId: preset.parachuteId,
      vehicleId: 'veh_sandrunner',
    };
  }

  function evictBotsFromPreMatch(preRoom: PreMatchRoom, slotsNeeded: number): number {
    if (slotsNeeded <= 0) return 0;
    let evicted = 0;
    for (const [uid, entry] of Array.from(preRoom.players.entries())) {
      if (evicted >= slotsNeeded) break;
      if (entry.isBot || isBotUid(uid)) {
        preRoom.players.delete(uid);
        evicted += 1;
      }
    }
    return evicted;
  }

  function fillPreMatchWithBots(preRoom: PreMatchRoom, targetPlayers: number): number {
    const cap = Math.min(preRoom.maxPlayers, Math.max(2, targetPlayers));
    let added = 0;
    let botSeq = 1;
    while (preRoom.players.size < cap && botSeq <= 120) {
      const botUid = `bot_${preRoom.roomId.toLowerCase().replace(/[^a-z0-9]/g, '')}_${botSeq}`;
      if (!preRoom.players.has(botUid)) {
        const idx = botSeq - 1;
        const name = BOT_AI_NAMES[idx % BOT_AI_NAMES.length];
        const preset = BOT_LOADOUT_PRESETS[idx % BOT_LOADOUT_PRESETS.length];
        const teamSlot =
          preRoom.teamSize === 'Solo'
            ? `bot_team_${botSeq}`
            : preRoom.teamSize === 'Duo'
            ? `bot_team_${Math.floor(idx / 2) + 1}`
            : `bot_team_${Math.floor(idx / 4) + 1}`;
        const botLevel = Math.max(2, Math.min(35, 4 + ((idx * 3) % 24)));
        const botRp = preRoom.mode === 'Ranked' ? 400 + ((idx * 115) % 1400) : 250 + ((idx * 90) % 900);
        preRoom.players.set(botUid, {
          uid: botUid,
          playerCode: `AI-${String(botSeq).padStart(3, '0')}`,
          nickname: name,
          level: botLevel,
          rankTier: getRankTierForPoints(botRp),
          characterId: preset.characterId,
          equipped: createBotEquipped(idx),
          teamId: teamSlot,
          ready: true,
          pingMs: 12 + (idx % 18),
          isBot: true,
          botDifficulty: preRoom.botDifficulty,
        });
        added += 1;
      }
      botSeq += 1;
    }
    if (added > 0) {
      preRoom.botsEnabled = true;
      if (preRoom.mode === 'Ranked') {
        preRoom.rankedRuleNotice = RANKED_BOT_RULE_NOTICE;
      }
    }
    return added;
  }

  function createMatchRoomFromParties(params: {
    activeParties: PartyRoom[];
    mode: GameMode;
    teamSize: TeamSize;
    region: ServerRegion;
    queueKey: string;
    isTraining?: boolean;
    botEntries?: PreMatchPlayerEntry[];
  }) {
    const { activeParties, mode, teamSize, region, queueKey, isTraining, botEntries = [] } = params;
    const matchId = isTraining
      ? `TRN-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`
      : `M-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const seed = Math.floor(Math.random() * 100000);
    const flightPath = generateBermudaFlightPath(seed);
    const safeZone = createInitialSafeZone(seed);

    const matchRoom: MatchRoom = {
      matchId,
      mode,
      teamSize,
      region: INDONESIA_SERVER_ID,
      queueKey,
      seed,
      flightPath,
      safeZone,
      createdAt: Date.now(),
      startedAt: Date.now(),
      lastTickAt: Date.now(),
      ended: false,
      combatants: new Map(),
      takenLootIds: new Set(),
      validatedUids: new Set(),
      resultsByUid: new Map(),
    };

    const totalHumanCount = activeParties.reduce((sum, p) => sum + p.members.size, 0);
    let idx = 0;
    for (const p of activeParties) {
      for (const m of p.members.values()) {
        const angle = (idx / Math.max(1, totalHumanCount)) * Math.PI * 2;
        const spawnX = isTraining ? 8 : Math.cos(angle) * 24;
        const spawnZ = isTraining ? 28 : Math.sin(angle) * 24;
        const initialDrop: DropPhase = isTraining ? 'grounded' : 'aircraft';
        matchRoom.combatants.set(m.uid, {
          uid: m.uid,
          playerCode: m.playerCode,
          nickname: m.nickname,
          level: m.level,
          rankTier: m.rankTier,
          isBot: false,
          characterId: m.characterId,
          equipped: m.equipped,
          teamId: p.partyId,
          x: Number(spawnX.toFixed(2)),
          y: isTraining ? 0 : flightPath.altitude,
          z: Number(spawnZ.toFixed(2)),
          vx: 0,
          vz: 0,
          yaw: 0,
          pitch: 0,
          hp: 100,
          maxHp: 100,
          armor: 0,
          armorTier: 0,
          helmet: 0,
          helmetTier: 0,
          stance: 'stand',
          animState: 'idle',
          dropPhase: initialDrop,
          weaponId: isTraining ? 'vx47' : 'p22',
          scopeId: 'none',
          kills: 0,
          damageDealt: 0,
          alive: true,
          connected: true,
          disconnectedAt: null,
          lastProcessedSeq: 0,
          lastInputAt: Date.now(),
          lastFireAt: 0,
          eliminatedAt: null,
          placement: null,
          pingMs: m.pingMs,
          shooting: false,
          positionHistory: [
            {
              ts: Date.now(),
              x: Number(spawnX.toFixed(2)),
              y: isTraining ? 0 : flightPath.altitude,
              z: Number(spawnZ.toFixed(2)),
              stance: 'stand',
            },
          ],
        });
        const ms = sessions.get(m.uid);
        if (ms) {
          ms.matchId = matchId;
          ms.preMatchRoomId = null;
          ms.status = 'in_match';
        }
        idx++;
      }
    }

    // Spawn AI bots into active Battle Royale room if present (never in serverLeaderboard)
    botEntries.forEach((bot, bIdx) => {
      const wp = BERMUDA_BOT_PATROL_WAYPOINTS[(bIdx + seed) % BERMUDA_BOT_PATROL_WAYPOINTS.length];
      const jumpAtSec = 1.2 + ((bIdx * 0.45) % Math.max(4, flightPath.durationSec - 4));
      const jumpT = Math.max(0.08, Math.min(0.9, jumpAtSec / Math.max(1, flightPath.durationSec)));
      const startX = flightPath.startX + (flightPath.endX - flightPath.startX) * jumpT;
      const startZ = flightPath.startZ + (flightPath.endZ - flightPath.startZ) * jumpT;
      const preset = BOT_LOADOUT_PRESETS[bIdx % BOT_LOADOUT_PRESETS.length];
      matchRoom.combatants.set(bot.uid, {
        uid: bot.uid,
        playerCode: bot.playerCode,
        nickname: bot.nickname,
        level: bot.level,
        rankTier: bot.rankTier,
        isBot: true,
        botDifficulty: bot.botDifficulty || 'Easy',
        botBrain: {
          jumpAtSec,
          jumped: false,
          targetX: wp.x + (((bIdx % 5) - 2) * 8),
          targetZ: wp.z + ((((bIdx * 3) % 5) - 2) * 8),
          waitTimer: 0,
          fireCooldown: 0.6 + (bIdx % 4) * 0.25,
          thinkTimer: (bIdx % 4) * 0.05,
          strafeDir: bIdx % 2 === 0 ? 1 : -1,
          jumpYOffset: 0,
          jumpVelY: 0,
          jumpCooldown: 1 + (bIdx % 3),
        },
        characterId: bot.characterId || preset.characterId,
        equipped: bot.equipped || createBotEquipped(bIdx),
        teamId: bot.teamId,
        x: Number(startX.toFixed(2)),
        y: flightPath.altitude,
        z: Number(startZ.toFixed(2)),
        vx: 0,
        vz: 0,
        yaw: 0,
        pitch: 0,
        hp: 100,
        maxHp: 100,
        armor: 0,
        armorTier: 0,
        helmet: 0,
        helmetTier: 0,
        stance: 'stand',
        animState: 'idle',
        dropPhase: 'aircraft',
        weaponId: preset.weaponId,
        scopeId: 'none',
        kills: 0,
        damageDealt: 0,
        alive: true,
        connected: true,
        disconnectedAt: null,
        lastProcessedSeq: 0,
        lastInputAt: Date.now(),
        lastFireAt: 0,
        eliminatedAt: null,
        placement: null,
        pingMs: bot.pingMs,
        shooting: false,
        positionHistory: [
          {
            ts: Date.now(),
            x: Number(startX.toFixed(2)),
            y: flightPath.altitude,
            z: Number(startZ.toFixed(2)),
            stance: 'stand',
          },
        ],
      });
    });

    matches.set(matchId, matchRoom);
    const allCombatants = Array.from(matchRoom.combatants.values()).map((c) => serializeCombatant(c));

    for (const p of activeParties) {
      for (const m of p.members.values()) {
        const ms = sessions.get(m.uid);
        if (ms) {
          sendJson(ms.ws, 'match:assigned', {
            matchId,
            mode,
            teamSize,
            region: INDONESIA_SERVER_ID,
            queueKey,
            seed,
            flightPath,
            safeZone,
            partyId: p.partyId,
            combatants: allCombatants,
          });
        }
      }
      p.status = 'in_match';
      broadcastParty(p);
    }

    broadcastPresence();
    return matchRoom;
  }

  function launchPreMatchToMatch(preRoom: PreMatchRoom) {
    preRoom.status = 'launching';
    broadcastPreMatchState(preRoom);

    const activeParties: PartyRoom[] = [];
    for (const pid of preRoom.partyIds) {
      const p = parties.get(pid);
      if (p && p.members.size > 0) {
        activeParties.push(p);
      }
    }
    const botEntries = Array.from(preRoom.players.values()).filter(
      (p) => p.isBot || isBotUid(p.uid)
    );
    preMatchRooms.delete(preRoom.roomId);

    if (activeParties.length === 0) return;

    createMatchRoomFromParties({
      activeParties,
      mode: preRoom.mode,
      teamSize: preRoom.teamSize,
      region: INDONESIA_SERVER_ID,
      queueKey: preRoom.queueKey,
      isTraining: false,
      botEntries,
    });
  }

  function addPartyToPreMatchRoom(preRoom: PreMatchRoom, party: PartyRoom) {
    preRoom.partyIds.add(party.partyId);
    for (const m of party.members.values()) {
      preRoom.players.set(m.uid, {
        uid: m.uid,
        playerCode: m.playerCode,
        nickname: m.nickname,
        level: m.level,
        rankTier: m.rankTier,
        characterId: m.characterId,
        equipped: m.equipped,
        teamId: party.partyId,
        ready: false,
        pingMs: m.pingMs,
        isBot: false,
      });
      const sess = sessions.get(m.uid);
      if (sess) {
        sess.preMatchRoomId = preRoom.roomId;
      }
    }
    const { humanCount, botCount } = getPreMatchCounts(preRoom);
    sendQueueStatusToParty(party, {
      status: 'MATCH_FOUND',
      mode: preRoom.mode,
      teamSize: preRoom.teamSize,
      region: INDONESIA_SERVER_ID,
      queuedPlayers: preRoom.players.size,
      minPlayersNeeded: preRoom.minPlayersToStart,
      maxPlayers: preRoom.maxPlayers,
      elapsedSec: 0,
      timeoutSec: Math.round(matchmakingTimeoutMs / 1000),
      phaseLabel: 'Match Found',
      humanCount,
      botCount,
      targetPlayers: preRoom.maxPlayers,
      botsEnabled: botCount > 0 || preRoom.botsEnabled,
      rankedRuleNotice:
        preRoom.mode === 'Ranked' && botCount > 0 ? preRoom.rankedRuleNotice || RANKED_BOT_RULE_NOTICE : undefined,
    });
  }

  function processMatchmakingQueues() {
    const now = Date.now();

    for (const [qKey, entries] of Array.from(matchmakingQueues.entries())) {
      const validEntries: QueueEntry[] = [];
      for (const entry of entries) {
        const party = parties.get(entry.partyId);
        if (!party || party.status !== 'matchmaking' || party.members.size === 0) {
          continue;
        }
        if (now >= entry.timeoutAt) {
          party.status = 'open';
          broadcastParty(party);
          sendQueueStatusToParty(party, {
            status: 'TIMEOUT',
            mode: entry.mode,
            teamSize: entry.teamSize,
            region: INDONESIA_SERVER_ID,
            queuedPlayers: entries.reduce((acc, e) => acc + (parties.get(e.partyId)?.members.size || 0), 0),
            minPlayersNeeded: minPlayersToStart,
            maxPlayers: maxRoomPlayers,
            elapsedSec: Math.round((now - entry.queuedAt) / 1000),
            timeoutSec: Math.round(matchmakingTimeoutMs / 1000),
            reason: 'Belum cukup pemain online di Server Indonesia saat ini. Silakan coba lagi.',
          });
          continue;
        }
        validEntries.push(entry);
      }

      if (validEntries.length === 0) {
        matchmakingQueues.delete(qKey);
        continue;
      }
      matchmakingQueues.set(qKey, validEntries);

      // 1. Try attaching queued parties into an existing compatible PreMatchRoom (evicting AI bots if needed)
      const remainingEntries: QueueEntry[] = [];
      for (const entry of validEntries) {
        const party = parties.get(entry.partyId);
        if (!party) continue;
        const waitSeconds = Math.max(0, (now - entry.queuedAt) / 1000);
        let joinedExisting = false;
        for (const preRoom of preMatchRooms.values()) {
          if (preRoom.queueKey !== qKey || preRoom.status === 'launching') continue;
          const { humanCount, botCount } = getPreMatchCounts(preRoom);
          if (humanCount + party.members.size > preRoom.maxPlayers) continue;
          const overflow = preRoom.players.size + party.members.size - preRoom.maxPlayers;
          if (overflow > botCount) continue;

          const firstHuman = Array.from(preRoom.players.values()).find((p) => !p.isBot && !isBotUid(p.uid));
          const firstProfile = firstHuman ? serverProfiles.get(firstHuman.uid) : undefined;
          const compatible =
            !firstHuman ||
            arePartiesMatchmakingCompatible({
              levelA: entry.avgLevel,
              levelB: firstHuman.level,
              rankPointsA: entry.avgRankPoints,
              rankPointsB: firstProfile?.rankPoints ?? 180,
              pingA: entry.avgPingMs,
              pingB: firstHuman.pingMs,
              waitSeconds,
            });
          if (compatible) {
            if (overflow > 0) {
              evictBotsFromPreMatch(preRoom, overflow);
            }
            addPartyToPreMatchRoom(preRoom, party);
            broadcastPreMatchState(preRoom);
            joinedExisting = true;
            break;
          }
        }
        if (!joinedExisting) {
          remainingEntries.push(entry);
        }
      }

      // 2. Match compatible opposing parties from queue into a new PreMatchRoom
      const consumed = new Set<string>();
      for (let i = 0; i < remainingEntries.length; i++) {
        const anchor = remainingEntries[i];
        if (consumed.has(anchor.partyId)) continue;
        const anchorParty = parties.get(anchor.partyId);
        if (!anchorParty) continue;

        const group: QueueEntry[] = [anchor];
        let totalHumans = anchorParty.members.size;

        for (let j = i + 1; j < remainingEntries.length; j++) {
          const cand = remainingEntries[j];
          if (consumed.has(cand.partyId)) continue;
          const candParty = parties.get(cand.partyId);
          if (!candParty) continue;
          if (totalHumans + candParty.members.size > maxRoomPlayers) continue;

          const waitSec = Math.max(
            (now - anchor.queuedAt) / 1000,
            (now - cand.queuedAt) / 1000
          );
          if (
            arePartiesMatchmakingCompatible({
              levelA: anchor.avgLevel,
              levelB: cand.avgLevel,
              rankPointsA: anchor.avgRankPoints,
              rankPointsB: cand.avgRankPoints,
              pingA: anchor.avgPingMs,
              pingB: cand.avgPingMs,
              waitSeconds: waitSec,
            })
          ) {
            group.push(cand);
            totalHumans += candParty.members.size;
          }
        }

        const anchorElapsedMs = now - anchor.queuedAt;
        const shouldAutoFillBots = enableBotAutoFill && anchorElapsedMs >= botFillDelayMs;

        if ((group.length >= 2 && totalHumans >= minPlayersToStart) || shouldAutoFillBots) {
          const roomId = `PM-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
          const preRoom: PreMatchRoom = {
            roomId,
            mode: anchor.mode,
            teamSize: anchor.teamSize,
            region: INDONESIA_SERVER_ID,
            queueKey: qKey,
            maxPlayers: maxRoomPlayers,
            minPlayersToStart,
            countdownSec: preMatchCountdownSec,
            status: 'countdown',
            botDifficulty: anchor.botDifficulty,
            botsEnabled: false,
            partyIds: new Set(),
            players: new Map(),
            createdAt: now,
          };
          for (const g of group) {
            consumed.add(g.partyId);
            const gp = parties.get(g.partyId);
            if (gp) {
              preRoom.partyIds.add(gp.partyId);
              for (const m of gp.members.values()) {
                preRoom.players.set(m.uid, {
                  uid: m.uid,
                  playerCode: m.playerCode,
                  nickname: m.nickname,
                  level: m.level,
                  rankTier: m.rankTier,
                  characterId: m.characterId,
                  equipped: m.equipped,
                  teamId: gp.partyId,
                  ready: false,
                  pingMs: m.pingMs,
                  isBot: false,
                });
                const sess = sessions.get(m.uid);
                if (sess) sess.preMatchRoomId = preRoom.roomId;
              }
            }
          }
          if (shouldAutoFillBots && preRoom.players.size < botFillTargetPlayers) {
            fillPreMatchWithBots(preRoom, botFillTargetPlayers);
          }
          preMatchRooms.set(roomId, preRoom);
          const { humanCount, botCount } = getPreMatchCounts(preRoom);
          for (const g of group) {
            const gp = parties.get(g.partyId);
            if (gp) {
              sendQueueStatusToParty(gp, {
                status: 'MATCH_FOUND',
                mode: preRoom.mode,
                teamSize: preRoom.teamSize,
                region: INDONESIA_SERVER_ID,
                queuedPlayers: preRoom.players.size,
                minPlayersNeeded: preRoom.minPlayersToStart,
                maxPlayers: preRoom.maxPlayers,
                elapsedSec: Math.round(anchorElapsedMs / 1000),
                timeoutSec: Math.round(matchmakingTimeoutMs / 1000),
                phaseLabel: 'Match Found',
                humanCount,
                botCount,
                targetPlayers: preRoom.maxPlayers,
                botsEnabled: botCount > 0,
                rankedRuleNotice:
                  preRoom.mode === 'Ranked' && botCount > 0 ? RANKED_BOT_RULE_NOTICE : undefined,
              });
            }
          }
          broadcastPreMatchState(preRoom);
        }
      }

      const leftover = remainingEntries.filter((e) => !consumed.has(e.partyId));
      if (leftover.length === 0) {
        matchmakingQueues.delete(qKey);
      } else {
        matchmakingQueues.set(qKey, leftover);
        const queuedPlayersCount = leftover.reduce(
          (sum, e) => sum + (parties.get(e.partyId)?.members.size || 0),
          0
        );
        for (const e of leftover) {
          const p = parties.get(e.partyId);
          if (p) {
            const elapsedMs = now - e.queuedAt;
            const statusCode: MatchmakingStatusPayload['status'] = !enableBotAutoFill
              ? 'WAITING_FOR_PLAYERS'
              : elapsedMs >= botFillDelayMs * 0.68
              ? 'CONNECTING'
              : elapsedMs >= botFillDelayMs * 0.34
              ? 'FINDING_MATCH'
              : 'SEARCHING_FOR_PLAYERS';
            const phaseLabel =
              statusCode === 'CONNECTING'
                ? 'Connecting'
                : statusCode === 'FINDING_MATCH'
                ? 'Finding Match'
                : statusCode === 'WAITING_FOR_PLAYERS'
                ? 'Waiting Players'
                : 'Searching Player';
            sendQueueStatusToParty(p, {
              status: statusCode,
              mode: e.mode,
              teamSize: e.teamSize,
              region: INDONESIA_SERVER_ID,
              queuedPlayers: queuedPlayersCount,
              minPlayersNeeded: minPlayersToStart,
              maxPlayers: enableBotAutoFill ? botFillTargetPlayers : maxRoomPlayers,
              elapsedSec: Math.round(elapsedMs / 1000),
              timeoutSec: Math.round(matchmakingTimeoutMs / 1000),
              phaseLabel,
              humanCount: queuedPlayersCount,
              botCount: 0,
              targetPlayers: enableBotAutoFill ? botFillTargetPlayers : maxRoomPlayers,
              botsEnabled: enableBotAutoFill,
              rankedRuleNotice:
                e.mode === 'Ranked' && enableBotAutoFill ? RANKED_BOT_RULE_NOTICE : undefined,
            });
          }
        }
      }
    }
  }

  function stepPreMatchCountdowns(dtSec: number) {
    const now = Date.now();
    for (const preRoom of Array.from(preMatchRooms.values())) {
      if (preRoom.status === 'launching') continue;
      if (enableBotAutoFill && !preRoom.botsEnabled && now - preRoom.createdAt >= botFillDelayMs && preRoom.players.size < botFillTargetPlayers) {
        const added = fillPreMatchWithBots(preRoom, botFillTargetPlayers);
        if (added > 0) {
          broadcastPreMatchState(preRoom);
        }
      }
      if (!preRoom.botsEnabled && preRoom.players.size < preRoom.minPlayersToStart) continue;

      const allReady = Array.from(preRoom.players.values()).every((p) => p.ready || p.isBot);
      if (allReady && preRoom.countdownSec > preMatchAllReadySec) {
        preRoom.countdownSec = preMatchAllReadySec;
      }

      const prevCeil = Math.ceil(preRoom.countdownSec);
      preRoom.countdownSec = Math.max(0, preRoom.countdownSec - dtSec);
      const nextCeil = Math.ceil(preRoom.countdownSec);

      if (preRoom.countdownSec <= 0) {
        launchPreMatchToMatch(preRoom);
      } else if (nextCeil !== prevCeil) {
        broadcastPreMatchState(preRoom);
      }
    }
  }

  function recordHumanLeaderboardAndProfile(
    room: MatchRoom,
    c: MatchCombatant,
    rewards: { rankDelta: number },
    placement: number,
    now: number
  ) {
    if (c.isBot || isBotUid(c.uid) || room.mode === 'Training Ground') return;
    const prof = serverProfiles.get(c.uid);
    const prevLb = serverLeaderboard.get(c.uid);
    const currentRp = prof?.rankPoints ?? prevLb?.rankPoints ?? 180;
    const nextRp = Math.max(0, currentRp + rewards.rankDelta);
    const nextTier = getRankTierForPoints(nextRp);
    const totalWins = (prevLb?.totalWins ?? prof?.totalWins ?? 0) + (placement === 1 ? 1 : 0);
    const totalElims = (prevLb?.totalEliminations ?? prof?.totalEliminations ?? 0) + c.kills;
    if (prof) {
      prof.rankPoints = nextRp;
      prof.rankTier = nextTier;
      prof.totalMatches += 1;
      prof.totalWins = totalWins;
      prof.totalEliminations = totalElims;
      prof.updatedAt = now;
    }
    serverLeaderboard.set(c.uid, {
      uid: c.uid,
      playerCode: c.playerCode,
      nickname: c.nickname,
      level: c.level,
      rankTier: nextTier,
      rankPoints: nextRp,
      totalWins,
      totalEliminations: totalElims,
      characterId: c.characterId,
      seasonNumber: prof?.seasonNumber ?? 1,
      updatedAt: now,
    });
  }

  function finalizeMatch(room: MatchRoom) {
    if (room.ended) return;
    room.ended = true;

    const allCombatants = Array.from(room.combatants.values());
    const totalPlayers = Math.max(2, allCombatants.length);
    const now = Date.now();

    // Assign final placement to survivors & ordered eliminated combatants
    const survivors = allCombatants.filter((c) => c.alive);
    const eliminated = allCombatants
      .filter((c) => !c.alive)
      .sort((a, b) => (b.eliminatedAt ?? 0) - (a.eliminatedAt ?? 0));

    let nextRank = 1;
    for (const s of survivors) {
      s.placement = nextRank;
    }
    nextRank = survivors.length + 1;
    for (const e of eliminated) {
      if (!e.placement) {
        e.placement = nextRank++;
      }
    }

    const scoreboard = allCombatants
      .map((c) => ({
        uid: c.uid,
        playerCode: c.playerCode,
        nickname: c.nickname,
        placement: c.placement ?? totalPlayers,
        eliminations: c.kills,
        damageDealt: Math.round(c.damageDealt),
        alive: c.alive,
      }))
      .sort((a, b) => a.placement - b.placement || b.eliminations - a.eliminations);

    const existingCache = validatedMatchCache.get(room.matchId) || new Map<string, AuthoritativeMatchResult>();
    const matchResultsMap = new Map<string, AuthoritativeMatchResult>(existingCache);

    for (const c of allCombatants) {
      if (c.isBot || isBotUid(c.uid)) continue;
      if (room.resultsByUid.has(c.uid)) continue;

      const placement = c.placement ?? totalPlayers;
      const survivalSeconds = Math.max(
        1,
        Math.round(((c.eliminatedAt ?? now) - room.startedAt) / 1000)
      );
      const rewards = computeAuthoritativeMatchRewards({
        mode: room.mode,
        teamSize: room.teamSize,
        placement,
        totalPlayers,
        eliminations: c.kills,
        damageDealt: Math.round(c.damageDealt),
        survivalSeconds,
      });

      const unsignedResult: Omit<AuthoritativeMatchResult, 'validationSignature'> = {
        matchId: room.matchId,
        uid: c.uid,
        mode: room.mode,
        teamSize: room.teamSize,
        region: INDONESIA_SERVER_ID,
        won: placement === 1,
        placement,
        totalPlayers,
        eliminations: c.kills,
        damageDealt: Math.round(c.damageDealt),
        survivalSeconds,
        xpEarned: rewards.xpEarned,
        coinsEarned: rewards.coinsEarned,
        rankDelta: rewards.rankDelta,
        seasonXpEarned: rewards.seasonXpEarned,
        validated: true,
        scoreboard,
      };
      const fullResult: AuthoritativeMatchResult = {
        ...unsignedResult,
        validationSignature: signMatchResult(unsignedResult),
      };

      room.resultsByUid.set(c.uid, fullResult);
      matchResultsMap.set(c.uid, fullResult);
      recordHumanLeaderboardAndProfile(room, c, rewards, placement, now);

      const sess = sessions.get(c.uid);
      if (sess) {
        sess.matchId = null;
        sess.status = 'in_lobby';
        if (sess.partyId) {
          const party = parties.get(sess.partyId);
          if (party) {
            party.status = 'open';
            broadcastParty(party);
          }
        }
        sendJson(sess.ws, 'match:ended', fullResult);
      }
    }

    validatedMatchCache.set(room.matchId, matchResultsMap);
    broadcastPresence();

    // Clean up live match room shortly after match end while preserving validatedMatchCache
    setTimeout(() => {
      matches.delete(room.matchId);
    }, 10_000);
  }

  function eliminateCombatant(params: {
    room: MatchRoom;
    victim: MatchCombatant;
    killer: MatchCombatant | null;
    weaponId: string;
    isHeadshot: boolean;
  }) {
    const { room, victim, killer, weaponId, isHeadshot } = params;
    if (!victim.alive || room.ended) return;

    victim.alive = false;
    victim.hp = 0;
    victim.stance = 'eliminated';
    victim.shooting = false;
    victim.eliminatedAt = Date.now();

    const aliveBeforeZero = Array.from(room.combatants.values()).filter((c) => c.alive);
    victim.placement = aliveBeforeZero.length + 1;

    if (killer && killer.uid !== victim.uid && killer.teamId !== victim.teamId) {
      killer.kills += 1;
    }

    const aliveCount = aliveBeforeZero.length;
    for (const c of room.combatants.values()) {
      if (c.isBot || isBotUid(c.uid)) continue;
      const os = sessions.get(c.uid);
      if (os) {
        sendJson(os.ws, 'combat:eliminated', {
          victimUid: victim.uid,
          victimNickname: victim.nickname,
          killerUid: killer?.uid || 'zone',
          killerNickname: killer?.nickname || 'Safe Zone',
          weaponId,
          isHeadshot,
          placement: victim.placement,
          aliveCount,
        });
      }
    }

    if (room.mode !== 'Training Ground') {
      const hasBots = Array.from(room.combatants.values()).some((c) => c.isBot || isBotUid(c.uid));
      const aliveTeams = new Set(aliveBeforeZero.map((c) => c.teamId));
      const aliveHumans = aliveBeforeZero.filter((c) => !c.isBot && !isBotUid(c.uid));

      // In bot-filled matches, immediately deliver individual Match Result to an eliminated human
      // when their squad has no living members left so they don't wait for remaining bots.
      if (hasBots && !victim.isBot && !isBotUid(victim.uid)) {
        const victimTeamAlive = aliveBeforeZero.some((c) => c.teamId === victim.teamId);
        if (!victimTeamAlive && !room.resultsByUid.has(victim.uid) && aliveTeams.size > 1) {
          const allCombatants = Array.from(room.combatants.values());
          const totalPlayers = Math.max(2, allCombatants.length);
          const now = Date.now();
          const survivalSeconds = Math.max(1, Math.round((now - room.startedAt) / 1000));
          const placement = victim.placement ?? totalPlayers;
          const rewards = computeAuthoritativeMatchRewards({
            mode: room.mode,
            teamSize: room.teamSize,
            placement,
            totalPlayers,
            eliminations: victim.kills,
            damageDealt: Math.round(victim.damageDealt),
            survivalSeconds,
          });
          const scoreboard = allCombatants
            .map((c) => ({
              uid: c.uid,
              playerCode: c.playerCode,
              nickname: c.nickname,
              placement: c.placement ?? totalPlayers,
              eliminations: c.kills,
              damageDealt: Math.round(c.damageDealt),
              alive: c.alive,
            }))
            .sort((a, b) => a.placement - b.placement || b.eliminations - a.eliminations);
          const unsignedResult: Omit<AuthoritativeMatchResult, 'validationSignature'> = {
            matchId: room.matchId,
            uid: victim.uid,
            mode: room.mode,
            teamSize: room.teamSize,
            region: INDONESIA_SERVER_ID,
            won: false,
            placement,
            totalPlayers,
            eliminations: victim.kills,
            damageDealt: Math.round(victim.damageDealt),
            survivalSeconds,
            xpEarned: rewards.xpEarned,
            coinsEarned: rewards.coinsEarned,
            rankDelta: rewards.rankDelta,
            seasonXpEarned: rewards.seasonXpEarned,
            validated: true,
            scoreboard,
          };
          const fullResult: AuthoritativeMatchResult = {
            ...unsignedResult,
            validationSignature: signMatchResult(unsignedResult),
          };
          room.resultsByUid.set(victim.uid, fullResult);
          const existingCache = validatedMatchCache.get(room.matchId) || new Map<string, AuthoritativeMatchResult>();
          existingCache.set(victim.uid, fullResult);
          validatedMatchCache.set(room.matchId, existingCache);
          recordHumanLeaderboardAndProfile(room, victim, rewards, placement, now);

          const vs = sessions.get(victim.uid);
          if (vs) {
            vs.matchId = null;
            vs.status = 'in_lobby';
            if (vs.partyId) {
              const vp = parties.get(vs.partyId);
              if (vp) {
                vp.status = 'open';
                broadcastParty(vp);
              }
            }
            sendJson(vs.ws, 'match:ended', fullResult);
          }
        }
      }

      if ((aliveTeams.size <= 1 && room.combatants.size >= 2) || (hasBots && aliveHumans.length === 0)) {
        finalizeMatch(room);
      }
    }
  }

  function stepServerBots(room: MatchRoom, dt: number, elapsedSec: number, now: number) {
    const allAlive = Array.from(room.combatants.values()).filter((c) => c.alive);
    const availableLoot: Array<{ id: string; x: number; z: number; kind: string; weaponId?: string; tier?: number }> = [];
    for (let i = 0; i < BERMUDA_LOOT_DEFS.length; i++) {
      const lid = `loot_${i}`;
      if (!room.takenLootIds.has(lid)) {
        const def = BERMUDA_LOOT_DEFS[i];
        availableLoot.push({ id: lid, x: def.x, z: def.z, kind: def.kind, weaponId: def.weaponId, tier: def.tier });
      }
    }

    for (const bot of allAlive) {
      if (!bot.isBot || !bot.botBrain) continue;
      const brain = bot.botBrain;
      const cfg = getBotDifficultyConfig(bot.botDifficulty || 'Easy');

      // 1. Aircraft -> Skydiving -> Parachute -> Grounded progression
      if (bot.dropPhase === 'aircraft') {
        if (elapsedSec < brain.jumpAtSec) {
          const flightT = Math.min(1, elapsedSec / Math.max(1, room.flightPath.durationSec));
          bot.x = room.flightPath.startX + (room.flightPath.endX - room.flightPath.startX) * flightT;
          bot.z = room.flightPath.startZ + (room.flightPath.endZ - room.flightPath.startZ) * flightT;
          bot.y = room.flightPath.altitude;
          continue;
        }
        bot.dropPhase = 'skydiving';
        brain.jumped = true;
      }

      if (bot.dropPhase === 'skydiving' || bot.dropPhase === 'parachute') {
        const fallSpeed = bot.dropPhase === 'skydiving' ? 15.5 : 7.8;
        const glideSpeed = bot.dropPhase === 'skydiving' ? 12 : 9.5;
        const dx = brain.targetX - bot.x;
        const dz = brain.targetZ - bot.z;
        const d = Math.hypot(dx, dz) || 1;
        if (d > 2) {
          const nextPos = clampToWorldSeaBoundary(
            bot.x + (dx / d) * glideSpeed * dt,
            bot.z + (dz / d) * glideSpeed * dt,
            6
          );
          bot.x = nextPos.x;
          bot.z = nextPos.z;
          bot.yaw = Math.atan2(-dx, -dz);
        }
        bot.y -= fallSpeed * dt;
        const groundY = Math.max(0, groundHeightAt(bot.x, bot.z));
        if (bot.dropPhase === 'skydiving' && bot.y <= groundY + 28) {
          bot.dropPhase = 'parachute';
        }
        if (bot.y <= groundY + 0.15) {
          bot.y = groundY;
          bot.dropPhase = 'grounded';
        }
        bot.animState = bot.dropPhase;
        continue;
      }

      // 2. Grounded AI: Safe Zone rotation, loot scavenging, exploration, combat & jump arc
      brain.fireCooldown = Math.max(0, brain.fireCooldown - dt);
      brain.thinkTimer -= dt;
      brain.jumpCooldown = Math.max(0, brain.jumpCooldown - dt);
      bot.shooting = false;

      if (brain.jumpYOffset > 0 || brain.jumpVelY !== 0) {
        brain.jumpYOffset += brain.jumpVelY * dt;
        brain.jumpVelY -= 20 * dt;
        if (brain.jumpYOffset <= 0) {
          brain.jumpYOffset = 0;
          brain.jumpVelY = 0;
        }
      }

      // Locate nearest grounded hostile within detection range
      let nearestTarget: MatchCombatant | null = null;
      let nearestDist = cfg.detectionRange;
      for (const other of allAlive) {
        if (other.uid === bot.uid || other.teamId === bot.teamId || other.dropPhase !== 'grounded') continue;
        const dist = Math.hypot(other.x - bot.x, other.z - bot.z);
        if (dist < nearestDist) {
          nearestDist = dist;
          nearestTarget = other;
        }
      }

      let moveDirX = 0;
      let moveDirZ = 0;
      let moveSpeed = cfg.moveSpeed * 0.85;
      const outside = isOutsideSafeZone(bot.x, bot.z, room.safeZone);

      if (outside) {
        const zdx = room.safeZone.centerX - bot.x;
        const zdz = room.safeZone.centerZ - bot.z;
        const zd = Math.hypot(zdx, zdz) || 1;
        moveDirX = zdx / zd;
        moveDirZ = zdz / zd;
        moveSpeed = cfg.moveSpeed * 1.25;
        bot.yaw = Math.atan2(-zdx, -zdz);
      } else if (nearestTarget && nearestDist <= cfg.detectionRange) {
        const tdx = nearestTarget.x - bot.x;
        const tdz = nearestTarget.z - bot.z;
        const td = Math.max(0.1, nearestDist);
        bot.yaw = Math.atan2(-tdx, -tdz);

        if (td > 22) {
          moveDirX = tdx / td;
          moveDirZ = tdz / td;
        } else if (td < 9) {
          moveDirX = -tdx / td;
          moveDirZ = -tdz / td;
        } else {
          moveDirX = (-tdz / td) * brain.strafeDir;
          moveDirZ = (tdx / td) * brain.strafeDir;
        }

        if (brain.fireCooldown <= 0) {
          brain.fireCooldown = cfg.fireIntervalSec * (0.85 + Math.random() * 0.35);
          bot.shooting = true;
          const weaponId = bot.weaponId || 'vx47';
          const tracerEnd = {
            x: nearestTarget.x + (Math.random() - 0.5) * 0.8,
            y: nearestTarget.y + 1.35,
            z: nearestTarget.z + (Math.random() - 0.5) * 0.8,
          };
          for (const viewer of room.combatants.values()) {
            if (viewer.isBot || isBotUid(viewer.uid)) continue;
            const vs = sessions.get(viewer.uid);
            if (vs) {
              sendJson(vs.ws, 'combat:fired', {
                shooterUid: bot.uid,
                weaponId,
                origin: { x: bot.x, y: bot.y + 1.4, z: bot.z },
                dir: { x: tdx / td, y: 0, z: tdz / td },
                tracerEnd,
              });
            }
          }

          const hitChance = computeBotHitChance(
            bot.botDifficulty || 'Easy',
            td,
            nearestTarget.stance === 'eliminated' ? 'stand' : nearestTarget.stance
          );
          if (Math.random() <= hitChance) {
            const dmg = computeBotShotDamage({
              difficulty: bot.botDifficulty || 'Easy',
              distance: td,
              targetArmor: nearestTarget.armor,
            });
            nearestTarget.armor = Math.max(0, nearestTarget.armor - dmg.armorDamage);
            nearestTarget.hp = Math.max(0, nearestTarget.hp - dmg.hpDamage);
            bot.damageDealt += dmg.hpDamage;
            for (const viewer of room.combatants.values()) {
              if (viewer.isBot || isBotUid(viewer.uid)) continue;
              const vs = sessions.get(viewer.uid);
              if (vs) {
                sendJson(vs.ws, 'combat:damage', {
                  targetUid: nearestTarget.uid,
                  attackerUid: bot.uid,
                  hpDamage: dmg.hpDamage,
                  armorDamage: dmg.armorDamage,
                  helmetDamage: 0,
                  isHeadshot: false,
                  remainingHp: Math.round(nearestTarget.hp),
                  remainingArmor: Math.round(nearestTarget.armor),
                  remainingHelmet: Math.round(nearestTarget.helmet),
                });
              }
            }
            if (nearestTarget.hp <= 0) {
              eliminateCombatant({
                room,
                victim: nearestTarget,
                killer: bot,
                weaponId,
                isHeadshot: false,
              });
            }
          }
        }
      } else {
        // Scavenge nearby loot if bot lacks armor/rifle, else explore Bermuda waypoints
        const needsGear = bot.armor < 40 || bot.weaponId === 'p22';
        const lootChoice = needsGear
          ? findNearestBotLoot({
              botPos: { x: bot.x, z: bot.z },
              lootItems: availableLoot,
              maxDistance: 22,
            })
          : null;

        if (lootChoice) {
          const lx = lootChoice.x - bot.x;
          const lz = lootChoice.z - bot.z;
          const ld = Math.hypot(lx, lz);
          if (ld < 2.2 && !room.takenLootIds.has(lootChoice.id)) {
            room.takenLootIds.add(lootChoice.id);
            const fullLoot = availableLoot.find((l) => l.id === lootChoice.id);
            if (fullLoot?.weaponId) bot.weaponId = fullLoot.weaponId;
            if (fullLoot?.kind === 'armor') bot.armor = Math.max(bot.armor, 60);
            if (fullLoot?.kind === 'helmet') bot.helmet = Math.max(bot.helmet, 50);
            if (fullLoot?.kind === 'medkit') bot.hp = Math.min(bot.maxHp, bot.hp + 45);
            for (const viewer of room.combatants.values()) {
              if (viewer.isBot || isBotUid(viewer.uid)) continue;
              const vs = sessions.get(viewer.uid);
              if (vs) {
                sendJson(vs.ws, 'match:loot_taken', { lootId: lootChoice.id, byUid: bot.uid });
              }
            }
          } else if (ld > 0.2) {
            moveDirX = lx / ld;
            moveDirZ = lz / ld;
            bot.yaw = Math.atan2(-lx, -lz);
          }
        } else {
          const pdx = brain.targetX - bot.x;
          const pdz = brain.targetZ - bot.z;
          const pd = Math.hypot(pdx, pdz);
          if (pd < 2.8) {
            if (brain.waitTimer > 0) {
              brain.waitTimer -= dt;
              moveSpeed = 0;
            } else {
              const nextWp = pickNextPatrolPoint(BERMUDA_BOT_PATROL_WAYPOINTS, { x: bot.x, z: bot.z }, Math.random());
              brain.targetX = nextWp.x + (Math.random() - 0.5) * 14;
              brain.targetZ = nextWp.z + (Math.random() - 0.5) * 14;
              brain.waitTimer = 0.8 + Math.random() * 1.4;
              brain.strafeDir *= -1;
            }
          } else {
            moveDirX = pdx / pd;
            moveDirZ = pdz / pd;
            bot.yaw = Math.atan2(-pdx, -pdz);
          }
        }
      }

      if (brain.thinkTimer <= 0) {
        brain.thinkTimer = 1.6 + Math.random() * 1.6;
        if (brain.jumpCooldown <= 0 && moveSpeed > 0.5 && Math.random() < 0.22) {
          brain.jumpVelY = 6.2;
          brain.jumpCooldown = 3.5 + Math.random() * 3.5;
        }
      }

      if (moveSpeed > 0 && (moveDirX !== 0 || moveDirZ !== 0)) {
        const nextPos = clampToWorldSeaBoundary(
          bot.x + moveDirX * moveSpeed * dt,
          bot.z + moveDirZ * moveSpeed * dt,
          6
        );
        bot.vx = Number((moveDirX * moveSpeed).toFixed(2));
        bot.vz = Number((moveDirZ * moveSpeed).toFixed(2));
        bot.x = nextPos.x;
        bot.z = nextPos.z;
        bot.animState = brain.jumpYOffset > 0.15 ? 'jump' : moveSpeed > 4.1 ? 'run' : 'walk';
      } else {
        bot.vx = 0;
        bot.vz = 0;
        bot.animState = 'idle';
      }

      const groundY = Math.max(-0.2, groundHeightAt(bot.x, bot.z));
      bot.y = groundY + brain.jumpYOffset;
      bot.positionHistory.push({
        ts: now,
        x: bot.x,
        y: bot.y,
        z: bot.z,
        stance: bot.stance,
      });
      if (bot.positionHistory.length > 8) {
        bot.positionHistory.shift();
      }
    }
  }

  function stepMatches(now: number) {
    for (const room of Array.from(matches.values())) {
      if (room.ended) continue;
      const dt = Math.min(0.25, Math.max(0.01, (now - room.lastTickAt) / 1000));
      room.lastTickAt = now;
      const elapsedSec = (now - room.startedAt) / 1000;

      // Step AI bots in bot-filled matches
      if (room.mode !== 'Training Ground') {
        stepServerBots(room, dt, elapsedSec, now);
      }

      // Authoritative SafeZone progression for Classic/Ranked once drop finishes (~18s)
      if (room.mode !== 'Training Ground' && elapsedSec >= 18) {
        const offset = {
          dx: Math.sin(room.seed + room.safeZone.phase) * 14,
          dz: Math.cos(room.seed + room.safeZone.phase) * 14,
        };
        room.safeZone = stepSafeZone(room.safeZone, dt, offset);

        for (const c of room.combatants.values()) {
          if (!c.alive || c.dropPhase !== 'grounded') continue;
          if (isOutsideSafeZone(c.x, c.z, room.safeZone)) {
            const dmg = room.safeZone.damagePerSecond * dt;
            c.hp = Math.max(0, c.hp - dmg);
            if (c.hp <= 0) {
              eliminateCombatant({
                room,
                victim: c,
                killer: null,
                weaponId: 'safe_zone',
                isHeadshot: false,
              });
            }
          }
        }
      }

      if (room.ended) continue;

      const aliveCount = Array.from(room.combatants.values()).filter((c) => c.alive).length;
      const totalCount = room.combatants.size;
      const serialized = Array.from(room.combatants.values()).map((c) => serializeCombatant(c));

      for (const c of room.combatants.values()) {
        if (c.isBot || isBotUid(c.uid) || !c.connected) continue;
        const sess = sessions.get(c.uid);
        if (!sess) continue;
        sendJson(sess.ws, 'match:snapshot', {
          matchId: room.matchId,
          serverTime: now,
          matchElapsedSec: Number(elapsedSec.toFixed(2)),
          aliveCount,
          totalCount,
          safeZone: room.safeZone,
          combatants: serialized,
        });
      }
    }
  }

  function findRewoundPosition(target: MatchCombatant, clientTime: number): PositionHistorySample {
    const history = target.positionHistory;
    if (history.length === 0) {
      return { ts: Date.now(), x: target.x, y: target.y, z: target.z, stance: target.stance };
    }
    const clampedTime = Math.max(Date.now() - 550, Math.min(Date.now(), clientTime));
    let best = history[history.length - 1];
    let bestDiff = Math.abs(best.ts - clampedTime);
    for (let i = history.length - 2; i >= 0; i--) {
      const diff = Math.abs(history[i].ts - clampedTime);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = history[i];
      }
    }
    return best;
  }

  // Timers
  const tickIntervalMs = Math.round(1000 / tickRateHz);
  const mainTickTimer = setInterval(() => {
    const now = Date.now();
    stepMatches(now);
  }, tickIntervalMs);

  let lastQueueStep = Date.now();
  const queueTickTimer = setInterval(() => {
    const now = Date.now();
    const dtSec = (now - lastQueueStep) / 1000;
    lastQueueStep = now;
    processMatchmakingQueues();
    stepPreMatchCountdowns(dtSec);

    // Check stale heartbeats
    for (const [uid, sess] of Array.from(sessions.entries())) {
      if (now - sess.lastHeartbeat > heartbeatTimeoutMs) {
        try {
          sess.ws.terminate();
        } catch {
          sessions.delete(uid);
        }
      }
    }
  }, 200);

  function attachToWss(wss: WebSocketServer) {
    wss.on('connection', (ws) => {
      let boundUid: string | null = null;

      ws.on('message', async (raw) => {
        let msg: { type?: string; payload?: Record<string, unknown> };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        const type = msg.type;
        const payload = msg.payload || {};

        if (type === 'auth:hello') {
          let uid = String(payload.uid || `guest_${Math.random().toString(36).slice(2, 8)}`).slice(0, 128);
          let verifiedAuth = false;
          const idToken = typeof payload.idToken === 'string' ? payload.idToken : '';
          if (idToken) {
            try {
              const verified = await verifyFirebaseIdToken(idToken, firebaseProjectId);
              uid = verified.uid;
              verifiedAuth = true;
            } catch {
              // Offline / dev fallback keeps provided uid marked unverified
            }
          }

          const existingProfile = serverProfiles.get(uid);
          const rawNick = String(payload.nickname || existingProfile?.nickname || 'Survivor').trim().slice(0, 24);
          const nickname = rawNick.length >= 2 ? rawNick : 'Survivor';
          const level = Math.max(1, Number(payload.level || existingProfile?.level || 1));
          const characterId = String(payload.characterId || existingProfile?.characterId || 'char_kael');
          const equipped = (payload.equipped as EquippedLoadout | undefined) || existingProfile?.equipped;
          const rankPoints = Math.max(0, Number(existingProfile?.rankPoints ?? payload.rankPoints ?? 180));
          const rankTier = getRankTierForPoints(rankPoints);
          const playerCode = String(payload.playerCode || existingProfile?.playerCode || `LS-${uid.slice(0, 4).toUpperCase()}`).slice(0, 16);
          const region = INDONESIA_SERVER_ID;
          const experienceLevel = normalizeExperienceLevel(
            typeof payload.experienceLevel === 'string' ? payload.experienceLevel : undefined
          );
          const botDifficulty: BotDifficulty =
            payload.botDifficulty === 'Easy' ||
            payload.botDifficulty === 'Normal' ||
            payload.botDifficulty === 'Hard'
              ? payload.botDifficulty
              : getBotDifficultyForExperience(experienceLevel);

          if (!isBotUid(uid)) {
            serverProfiles.set(uid, {
              uid,
              playerCode,
              nickname,
              level,
              rankTier,
              rankPoints,
              characterId,
              equipped,
              totalMatches: existingProfile?.totalMatches ?? Number(payload.totalMatches || 0),
              totalWins: existingProfile?.totalWins ?? Number(payload.totalWins || 0),
              totalEliminations: existingProfile?.totalEliminations ?? Number(payload.totalEliminations || 0),
              seasonNumber: Number(payload.seasonNumber || existingProfile?.seasonNumber || 1),
              verifiedAuth: verifiedAuth || Boolean(existingProfile?.verifiedAuth),
              updatedAt: Date.now(),
            });
          }

          // Cancel pending disconnect elimination timer on reconnect
          const dcTimer = disconnectTimers.get(uid);
          if (dcTimer) {
            clearTimeout(dcTimer);
            disconnectTimers.delete(uid);
          }

          const existingSess = sessions.get(uid);
          let reconnectMatchId = existingSess?.matchId || null;
          let activePartyId = existingSess?.partyId || null;

          // Also scan live matches in case session was removed on socket close during grace window
          if (!reconnectMatchId) {
            for (const m of matches.values()) {
              if (!m.ended && m.combatants.has(uid)) {
                reconnectMatchId = m.matchId;
                break;
              }
            }
          }

          boundUid = uid;
          const session: PlayerSession = {
            uid,
            playerCode,
            nickname,
            level,
            characterId,
            equipped,
            rankPoints,
            rankTier,
            region,
            experienceLevel,
            botDifficulty,
            status: reconnectMatchId ? 'in_match' : 'in_lobby',
            partyId: activePartyId,
            preMatchRoomId: existingSess?.preMatchRoomId || null,
            matchId: reconnectMatchId,
            pingMs: Number(payload.pingMs || 24),
            lastHeartbeat: Date.now(),
            verifiedAuth,
            ws,
          };
          sessions.set(uid, session);

          if (!isBotUid(uid) && !serverLeaderboard.has(uid)) {
            serverLeaderboard.set(uid, {
              uid,
              playerCode,
              nickname,
              level,
              rankTier,
              rankPoints,
              totalWins: Number(payload.totalWins || 0),
              totalEliminations: Number(payload.totalEliminations || 0),
              characterId,
              seasonNumber: Number(payload.seasonNumber || 1),
              updatedAt: Date.now(),
            });
          }

          const party = ensurePartyForUser(session);
          party.region = region;
          const member = party.members.get(uid);
          if (member) {
            member.playerCode = playerCode;
            member.nickname = nickname;
            member.level = level;
            member.characterId = characterId;
            member.equipped = equipped;
            member.rankTier = rankTier;
            member.rankPoints = rankPoints;
          }

          sendJson(ws, 'auth:welcome', {
            uid,
            playerCode,
            verifiedAuth,
            region,
            party: serializeParty(party),
            reconnectMatchId,
            worldChatHistory: worldChatHistory.slice(-25),
          });

          // If reconnecting to an active MatchRoom, send full match:rejoin state
          if (reconnectMatchId) {
            const liveMatch = matches.get(reconnectMatchId);
            const liveCombatant = liveMatch?.combatants.get(uid);
            if (liveMatch && liveCombatant && !liveMatch.ended) {
              liveCombatant.connected = true;
              liveCombatant.disconnectedAt = null;
              sendJson(ws, 'match:rejoin', {
                matchId: liveMatch.matchId,
                mode: liveMatch.mode,
                teamSize: liveMatch.teamSize,
                region: liveMatch.region,
                queueKey: liveMatch.queueKey,
                seed: liveMatch.seed,
                flightPath: liveMatch.flightPath,
                safeZone: liveMatch.safeZone,
                partyId: liveCombatant.teamId,
                takenLootIds: Array.from(liveMatch.takenLootIds),
                matchElapsedSec: Number(((Date.now() - liveMatch.startedAt) / 1000).toFixed(2)),
                combatants: Array.from(liveMatch.combatants.values()).map((c) => serializeCombatant(c, uid)),
              });
            } else {
              session.matchId = null;
              session.status = 'in_lobby';
            }
          }

          broadcastParty(party);
          broadcastPresence();
          return;
        }

        if (!boundUid) return;
        const sess = sessions.get(boundUid);
        if (!sess) return;

        if (type === 'ping') {
          const clientTs = Number(payload.ts || Date.now());
          const rtt = Math.max(8, Math.min(450, Number(payload.lastRtt || sess.pingMs || 24)));
          sess.pingMs = rtt;
          sess.lastHeartbeat = Date.now();
          if (sess.partyId) {
            const p = parties.get(sess.partyId);
            const m = p?.members.get(sess.uid);
            if (m) m.pingMs = rtt;
          }
          if (sess.preMatchRoomId) {
            const pm = preMatchRooms.get(sess.preMatchRoomId);
            const pmEntry = pm?.players.get(sess.uid);
            if (pmEntry) pmEntry.pingMs = rtt;
          }
          if (sess.matchId) {
            const match = matches.get(sess.matchId);
            const c = match?.combatants.get(sess.uid);
            if (c) c.pingMs = rtt;
          }
          sendJson(ws, 'pong', { ts: clientTs, serverTime: Date.now() });
          return;
        }

        if (type === 'profile:sync') {
          if (typeof payload.nickname === 'string' && payload.nickname.trim().length >= 2) {
            sess.nickname = payload.nickname.trim().slice(0, 24);
          }
          if (typeof payload.level === 'number') sess.level = Math.max(1, payload.level);
          if (typeof payload.characterId === 'string') sess.characterId = payload.characterId;
          if (payload.equipped && typeof payload.equipped === 'object') {
            sess.equipped = payload.equipped as EquippedLoadout;
          }
          if (typeof payload.region === 'string') {
            sess.region = normalizeServerRegion(payload.region);
          }
          if (typeof payload.experienceLevel === 'string') {
            sess.experienceLevel = normalizeExperienceLevel(payload.experienceLevel);
          }
          if (
            payload.botDifficulty === 'Easy' ||
            payload.botDifficulty === 'Normal' ||
            payload.botDifficulty === 'Hard'
          ) {
            sess.botDifficulty = payload.botDifficulty;
          }
          const prof = serverProfiles.get(sess.uid);
          if (prof) {
            prof.nickname = sess.nickname;
            prof.level = sess.level;
            prof.characterId = sess.characterId;
            prof.equipped = sess.equipped;
            prof.updatedAt = Date.now();
          }
          const existingLb = serverLeaderboard.get(sess.uid);
          if (existingLb) {
            existingLb.nickname = sess.nickname;
            existingLb.level = sess.level;
            existingLb.characterId = sess.characterId;
            existingLb.updatedAt = Date.now();
          }
          if (sess.partyId) {
            const p = parties.get(sess.partyId);
            const m = p?.members.get(sess.uid);
            if (m) {
              m.nickname = sess.nickname;
              m.level = sess.level;
              m.characterId = sess.characterId;
              m.equipped = sess.equipped;
              if (p) broadcastParty(p);
            }
          }
          broadcastPresence();
          return;
        }

        if (type === 'party:create') {
          removeFromParty(sess.uid);
          const p = ensurePartyForUser(sess);
          broadcastParty(p);
          return;
        }

        if (type === 'party:join') {
          const targetPartyId = String(payload.partyId || '').trim();
          const targetParty = parties.get(targetPartyId);
          if (!targetParty) {
            sendJson(ws, 'error', { message: 'Party tidak ditemukan.' });
            return;
          }
          const maxCap = getTeamSizeMaxMembers(targetParty.teamSize);
          if (targetParty.members.size >= maxCap) {
            sendJson(ws, 'error', {
              message: `Party ${targetParty.teamSize} sudah penuh (maks ${maxCap} pemain).`,
            });
            return;
          }
          removeFromParty(sess.uid);
          sess.partyId = targetParty.partyId;
          targetParty.members.set(sess.uid, {
            uid: sess.uid,
            playerCode: sess.playerCode,
            nickname: sess.nickname,
            level: sess.level,
            rankTier: sess.rankTier,
            rankPoints: sess.rankPoints,
            characterId: sess.characterId,
            equipped: sess.equipped,
            ready: false,
            isLeader: false,
            voiceActive: false,
            pingMs: sess.pingMs,
          });
          broadcastParty(targetParty);
          return;
        }

        if (type === 'party:invite') {
          const toUid = String(payload.toUid || '');
          const p = ensurePartyForUser(sess);
          const targetSess = sessions.get(toUid);
          if (targetSess) {
            sendJson(targetSess.ws, 'party:invited', {
              id: `INV-${Date.now()}`,
              partyId: p.partyId,
              fromUid: sess.uid,
              fromNickname: sess.nickname,
              toUid,
              mode: p.mode,
              teamSize: p.teamSize,
              status: 'pending',
              createdAt: new Date().toISOString(),
            });
          }
          return;
        }

        if (type === 'party:ready') {
          const p = ensurePartyForUser(sess);
          const m = p.members.get(sess.uid);
          if (m) {
            m.ready = Boolean(payload.ready);
            broadcastParty(p);
          }
          return;
        }

        if (type === 'party:voice') {
          const p = ensurePartyForUser(sess);
          const m = p.members.get(sess.uid);
          if (m) {
            m.voiceActive = Boolean(payload.active);
            broadcastParty(p);
          }
          return;
        }

        if (type === 'party:mode') {
          const p = ensurePartyForUser(sess);
          if (p.leaderUid === sess.uid) {
            if (typeof payload.mode === 'string') {
              p.mode = normalizeGameMode(payload.mode);
            }
            if (payload.teamSize === 'Solo' || payload.teamSize === 'Duo' || payload.teamSize === 'Squad') {
              p.teamSize = payload.teamSize;
            }
            broadcastParty(p);
          }
          return;
        }

        if (type === 'party:kick') {
          const targetUid = String(payload.targetUid || '');
          const p = ensurePartyForUser(sess);
          if (p.leaderUid === sess.uid && targetUid && targetUid !== sess.uid && p.members.has(targetUid)) {
            removeFromParty(targetUid);
            const kickedSess = sessions.get(targetUid);
            if (kickedSess) {
              const soloParty = ensurePartyForUser(kickedSess);
              sendJson(kickedSess.ws, 'party:kicked', { reason: 'Dikeluarkan oleh pemimpin party.' });
              broadcastParty(soloParty);
            }
          }
          return;
        }

        if (type === 'party:chat') {
          const text = String(payload.text || '').trim().slice(0, 140);
          if (!text) return;
          const p = ensurePartyForUser(sess);
          for (const m of p.members.values()) {
            const ms = sessions.get(m.uid);
            if (ms) {
              sendJson(ms.ws, 'party:chat_msg', {
                id: `MSG-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                senderUid: sess.uid,
                senderNickname: sess.nickname,
                text,
                ts: Date.now(),
              });
            }
          }
          return;
        }

        if (type === 'world:chat') {
          const text = String(payload.text || '').trim().slice(0, 160);
          if (!text) return;
          const entry: WorldChatMsg = {
            id: `WMSG-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            senderUid: sess.uid,
            senderNickname: sess.nickname,
            rankTier: sess.rankTier,
            text,
            ts: Date.now(),
          };
          worldChatHistory.push(entry);
          if (worldChatHistory.length > 40) {
            worldChatHistory.shift();
          }
          for (const s of sessions.values()) {
            sendJson(s.ws, 'world:chat_msg', entry);
          }
          return;
        }

        if (type === 'match:find') {
          const p = ensurePartyForUser(sess);
          if (p.leaderUid !== sess.uid) {
            sendJson(ws, 'error', { message: 'Hanya pemimpin party yang bisa memulai matchmaking.' });
            return;
          }
          const mode = normalizeGameMode(typeof payload.mode === 'string' ? payload.mode : p.mode);
          const teamSize: TeamSize =
            payload.teamSize === 'Solo' || payload.teamSize === 'Duo' || payload.teamSize === 'Squad'
              ? payload.teamSize
              : p.teamSize;
          const region = INDONESIA_SERVER_ID;
          const expLevel = normalizeExperienceLevel(
            typeof payload.experienceLevel === 'string'
              ? payload.experienceLevel
              : sess.experienceLevel
          );
          const botDifficulty: BotDifficulty =
            payload.botDifficulty === 'Easy' ||
            payload.botDifficulty === 'Normal' ||
            payload.botDifficulty === 'Hard'
              ? payload.botDifficulty
              : sess.botDifficulty || getBotDifficultyForExperience(expLevel);
          sess.region = region;
          sess.experienceLevel = expLevel;
          sess.botDifficulty = botDifficulty;
          p.region = region;

          const maxMembers = mode === 'Training Ground' ? 4 : getTeamSizeMaxMembers(teamSize);
          if (p.members.size > maxMembers) {
            sendJson(ws, 'error', {
              message: `Mode ${mode} (${teamSize}) maksimal ${maxMembers} pemain per party.`,
            });
            return;
          }

          p.mode = mode;
          p.teamSize = teamSize;

          // Training Ground launches immediately as solo/party target practice (clearly separated from PvP)
          if (mode === 'Training Ground') {
            removeFromQueue(p.partyId);
            createMatchRoomFromParties({
              activeParties: [p],
              mode: 'Training Ground',
              teamSize: 'Solo',
              region,
              queueKey: getMatchmakingQueueKey('Training Ground', 'Solo'),
              isTraining: true,
            });
            return;
          }

          p.status = 'matchmaking';
          broadcastParty(p);

          const queueKey = getMatchmakingQueueKey(mode, teamSize, region);
          removeFromQueue(p.partyId);

          const memberArr = Array.from(p.members.values());
          const avgLevel = memberArr.reduce((s, m) => s + m.level, 0) / Math.max(1, memberArr.length);
          const avgRankPoints = memberArr.reduce((s, m) => s + m.rankPoints, 0) / Math.max(1, memberArr.length);
          const avgPingMs = memberArr.reduce((s, m) => s + m.pingMs, 0) / Math.max(1, memberArr.length);

          const qList = matchmakingQueues.get(queueKey) || [];
          const now = Date.now();
          qList.push({
            partyId: p.partyId,
            queueKey,
            mode,
            teamSize,
            region,
            botDifficulty,
            avgLevel,
            avgRankPoints,
            avgPingMs,
            queuedAt: now,
            timeoutAt: now + matchmakingTimeoutMs,
          });
          matchmakingQueues.set(queueKey, qList);

          const queuedHumans = qList.reduce(
            (sum, e) => sum + (parties.get(e.partyId)?.members.size || 0),
            0
          );
          sendQueueStatusToParty(p, {
            status: 'SEARCHING_FOR_PLAYERS',
            mode,
            teamSize,
            region,
            queuedPlayers: queuedHumans,
            minPlayersNeeded: minPlayersToStart,
            maxPlayers: enableBotAutoFill ? botFillTargetPlayers : maxRoomPlayers,
            elapsedSec: 0,
            timeoutSec: Math.round(matchmakingTimeoutMs / 1000),
            phaseLabel: 'Searching Player',
            humanCount: queuedHumans,
            botCount: 0,
            targetPlayers: enableBotAutoFill ? botFillTargetPlayers : maxRoomPlayers,
            botsEnabled: enableBotAutoFill,
            rankedRuleNotice:
              mode === 'Ranked' && enableBotAutoFill ? RANKED_BOT_RULE_NOTICE : undefined,
          });

          // Immediately attempt matching real Indonesian players first; bot auto-fill runs after botFillDelayMs
          processMatchmakingQueues();
          return;
        }

        if (type === 'match:cancel') {
          const p = ensurePartyForUser(sess);
          if (p.leaderUid === sess.uid && p.status === 'matchmaking') {
            removeFromQueue(p.partyId);
            p.status = 'open';
            broadcastParty(p);
          }
          return;
        }

        if (type === 'prematch:ready') {
          if (!sess.preMatchRoomId) return;
          const preRoom = preMatchRooms.get(sess.preMatchRoomId);
          if (!preRoom) return;
          const entry = preRoom.players.get(sess.uid);
          if (entry) {
            entry.ready = Boolean(payload.ready);
            broadcastPreMatchState(preRoom);
          }
          return;
        }

        if (type === 'prematch:leave') {
          leavePreMatchRoom(sess.uid);
          return;
        }

        if (type === 'match:input' || type === 'match:state') {
          if (!sess.matchId) return;
          const match = matches.get(sess.matchId);
          if (!match || match.ended) return;
          const c = match.combatants.get(sess.uid);
          if (!c || !c.alive) return;

          const now = Date.now();
          const dt = Math.max(0.016, Math.min(0.5, (now - c.lastInputAt) / 1000));
          c.lastInputAt = now;

          const reqX = Number(payload.x ?? c.x);
          const reqY = Number(payload.y ?? c.y);
          const reqZ = Number(payload.z ?? c.z);
          const reqDrop = (typeof payload.dropPhase === 'string'
            ? payload.dropPhase
            : c.dropPhase) as DropPhase;

          if (Number.isFinite(reqX) && Number.isFinite(reqY) && Number.isFinite(reqZ)) {
            const dx = reqX - c.x;
            const dz = reqZ - c.z;
            const horizDist = Math.hypot(dx, dz);
            const maxAllowedSpeed =
              reqDrop === 'aircraft' || reqDrop === 'skydiving' || reqDrop === 'parachute'
                ? 85
                : payload.stance === 'driving'
                ? 36
                : 24;
            const maxStepDist = maxAllowedSpeed * dt + 8;

            // Anti-teleport validation & island-contour sea perimeter clamping on PvP movement
            if (c.dropPhase === 'grounded' && reqDrop === 'grounded' && horizDist > maxStepDist && horizDist > 12) {
              const scale = maxStepDist / horizDist;
              const bounded = clampToWorldSeaBoundary(c.x + dx * scale, c.z + dz * scale, 0);
              c.x = bounded.x;
              c.z = bounded.z;
              c.y = Math.max(-5, Math.min(130, reqY));
            } else {
              const bounded = clampToWorldSeaBoundary(reqX, reqZ, 0);
              c.x = bounded.x;
              c.y = Math.max(-5, Math.min(130, reqY));
              c.z = bounded.z;
            }
          }

          if (typeof payload.vx === 'number' && Number.isFinite(payload.vx)) c.vx = payload.vx;
          if (typeof payload.vz === 'number' && Number.isFinite(payload.vz)) c.vz = payload.vz;
          if (typeof payload.yaw === 'number' && Number.isFinite(payload.yaw)) c.yaw = payload.yaw;
          if (typeof payload.pitch === 'number' && Number.isFinite(payload.pitch)) c.pitch = payload.pitch;
          if (typeof payload.stance === 'string') {
            c.stance = payload.stance as CombatantSnapshot['stance'];
          }
          if (typeof payload.animState === 'string') c.animState = payload.animState.slice(0, 24);
          c.dropPhase = reqDrop;
          if (typeof payload.weaponId === 'string') c.weaponId = payload.weaponId.slice(0, 32);
          if (typeof payload.scopeId === 'string') c.scopeId = payload.scopeId.slice(0, 24);
          c.shooting = Boolean(payload.shooting);
          if (typeof payload.seq === 'number' && payload.seq > c.lastProcessedSeq) {
            c.lastProcessedSeq = payload.seq;
          }

          c.positionHistory.push({
            ts: now,
            x: c.x,
            y: c.y,
            z: c.z,
            stance: c.stance,
          });
          if (c.positionHistory.length > 16) {
            c.positionHistory.shift();
          }
          return;
        }

        if (type === 'combat:fire') {
          if (!sess.matchId) return;
          const match = matches.get(sess.matchId);
          if (!match || match.ended) return;
          const shooter = match.combatants.get(sess.uid);
          if (!shooter || !shooter.alive || shooter.stance === 'downed') return;

          const weaponId = String(payload.weaponId || shooter.weaponId || 'vx47');
          const weapon = WEAPONS[weaponId] || WEAPONS.vx47;
          const now = Date.now();
          if (now - shooter.lastFireAt < weapon.fireRateMs * 0.68) {
            return;
          }
          shooter.lastFireAt = now;
          shooter.weaponId = weapon.id;

          // Broadcast muzzle tracer & shot audio event to all other room players
          for (const other of match.combatants.values()) {
            if (other.uid !== shooter.uid) {
              const os = sessions.get(other.uid);
              if (os) {
                sendJson(os.ws, 'combat:fired', {
                  shooterUid: shooter.uid,
                  weaponId: weapon.id,
                  origin: payload.origin,
                  dir: payload.dir,
                  tracerEnd: payload.tracerEnd,
                });
              }
            }
          }

          const hitClaim = payload.hitClaim as
            | {
                targetUid?: string;
                clientTime?: number;
                hitPoint?: { x: number; y: number; z: number };
                isHeadshot?: boolean;
                distance?: number;
              }
            | undefined;

          if (hitClaim && typeof hitClaim.targetUid === 'string') {
            const target = match.combatants.get(hitClaim.targetUid);
            if (!target || !target.alive || target.teamId === shooter.teamId) return;

            const rewound = findRewoundPosition(target, Number(hitClaim.clientTime || now));
            const shooterToRewoundDist = Math.hypot(
              rewound.x - shooter.x,
              rewound.z - shooter.z
            );
            if (shooterToRewoundDist > weapon.range * 1.2 + 6) {
              return;
            }
            if (hitClaim.hitPoint) {
              const hitOffset = Math.hypot(
                hitClaim.hitPoint.x - rewound.x,
                hitClaim.hitPoint.z - rewound.z
              );
              if (hitOffset > 3.8) {
                return;
              }
            }

            const dmgRes = computeWeaponDamage({
              weaponId: weapon.id,
              distance: Math.max(1, shooterToRewoundDist),
              isHeadshot: Boolean(hitClaim.isHeadshot),
              targetArmor: target.armor,
              targetHelmet: target.helmet,
            });

            target.armor = Math.max(0, target.armor - dmgRes.armorDamage);
            target.helmet = Math.max(0, target.helmet - dmgRes.helmetDamage);
            target.hp = Math.max(0, target.hp - dmgRes.hpDamage);
            shooter.damageDealt += dmgRes.hpDamage;

            for (const c of match.combatants.values()) {
              const os = sessions.get(c.uid);
              if (os) {
                sendJson(os.ws, 'combat:damage', {
                  targetUid: target.uid,
                  attackerUid: shooter.uid,
                  hpDamage: dmgRes.hpDamage,
                  armorDamage: dmgRes.armorDamage,
                  helmetDamage: dmgRes.helmetDamage,
                  isHeadshot: Boolean(hitClaim.isHeadshot),
                  remainingHp: Math.round(target.hp),
                  remainingArmor: Math.round(target.armor),
                  remainingHelmet: Math.round(target.helmet),
                });
              }
            }

            if (target.hp <= 0) {
              eliminateCombatant({
                room: match,
                victim: target,
                killer: shooter,
                weaponId: weapon.id,
                isHeadshot: Boolean(hitClaim.isHeadshot),
              });
            }
          }
          return;
        }

        if (type === 'combat:grenade') {
          if (!sess.matchId) return;
          const match = matches.get(sess.matchId);
          if (!match || match.ended) return;
          const thrower = match.combatants.get(sess.uid);
          if (!thrower || !thrower.alive) return;
          const gx = Number(payload.x ?? thrower.x);
          const gy = Number(payload.y ?? thrower.y);
          const gz = Number(payload.z ?? thrower.z);
          if (Math.hypot(gx - thrower.x, gz - thrower.z) > 65) return;

          for (const target of match.combatants.values()) {
            if (!target.alive || target.teamId === thrower.teamId) continue;
            const d = Math.hypot(target.x - gx, target.z - gz);
            if (d <= 7.5) {
              const dmg = Math.max(18, Math.round(85 * (1 - d / 8.5)));
              target.hp = Math.max(0, target.hp - dmg);
              thrower.damageDealt += dmg;
              for (const c of match.combatants.values()) {
                const os = sessions.get(c.uid);
                if (os) {
                  sendJson(os.ws, 'combat:damage', {
                    targetUid: target.uid,
                    attackerUid: thrower.uid,
                    hpDamage: dmg,
                    armorDamage: 0,
                    helmetDamage: 0,
                    isHeadshot: false,
                    remainingHp: Math.round(target.hp),
                    remainingArmor: Math.round(target.armor),
                    remainingHelmet: Math.round(target.helmet),
                  });
                }
              }
              if (target.hp <= 0) {
                eliminateCombatant({
                  room: match,
                  victim: target,
                  killer: thrower,
                  weaponId: 'frag_grenade',
                  isHeadshot: false,
                });
              }
            }
          }
          return;
        }

        if (type === 'combat:heal') {
          if (!sess.matchId) return;
          const match = matches.get(sess.matchId);
          if (!match || match.ended) return;
          const c = match.combatants.get(sess.uid);
          if (!c || !c.alive) return;
          const kind = payload.kind === 'medkit' ? 'medkit' : 'bandage';
          const gain = kind === 'medkit' ? 60 : 20;
          c.hp = Math.min(c.maxHp, c.hp + gain);
          return;
        }

        if (type === 'combat:armor') {
          if (!sess.matchId) return;
          const match = matches.get(sess.matchId);
          if (!match || match.ended) return;
          const c = match.combatants.get(sess.uid);
          if (!c || !c.alive) return;
          if (typeof payload.armor === 'number') c.armor = Math.max(0, Math.min(100, payload.armor));
          if (typeof payload.helmet === 'number') c.helmet = Math.max(0, Math.min(100, payload.helmet));
          return;
        }

        if (type === 'match:loot_pickup') {
          if (!sess.matchId) return;
          const match = matches.get(sess.matchId);
          const lootId = String(payload.lootId || '');
          if (!match || !lootId || match.takenLootIds.has(lootId)) return;
          match.takenLootIds.add(lootId);
          for (const other of match.combatants.values()) {
            const os = sessions.get(other.uid);
            if (os) {
              sendJson(os.ws, 'match:loot_taken', { lootId, byUid: sess.uid });
            }
          }
          return;
        }

        if (type === 'match:leave') {
          if (sess.matchId) {
            const match = matches.get(sess.matchId);
            if (match && !match.ended) {
              const victim = match.combatants.get(sess.uid);
              if (victim && victim.alive) {
                eliminateCombatant({
                  room: match,
                  victim,
                  killer: null,
                  weaponId: 'forfeit',
                  isHeadshot: false,
                });
              }
              if (match.mode === 'Training Ground') {
                matches.delete(match.matchId);
              }
            }
            sess.matchId = null;
          }
          sess.status = 'in_lobby';
          if (sess.partyId) {
            const p = parties.get(sess.partyId);
            if (p) {
              p.status = 'open';
              broadcastParty(p);
            }
          }
          broadcastPresence();
          return;
        }
      });

      ws.on('close', () => {
        if (!boundUid) return;
        const uid = boundUid;
        const sess = sessions.get(uid);
        if (!sess || sess.ws !== ws) return;

        if (sess.preMatchRoomId) {
          leavePreMatchRoom(uid);
        }

        const activeMatch = sess.matchId ? matches.get(sess.matchId) : undefined;
        if (activeMatch && !activeMatch.ended && activeMatch.mode !== 'Training Ground') {
          const c = activeMatch.combatants.get(uid);
          if (c) {
            c.connected = false;
            c.disconnectedAt = Date.now();
          }
          sessions.delete(uid);
          const timer = setTimeout(() => {
            disconnectTimers.delete(uid);
            if (!activeMatch.ended && c && !c.connected && c.alive) {
              eliminateCombatant({
                room: activeMatch,
                victim: c,
                killer: null,
                weaponId: 'disconnect',
                isHeadshot: false,
              });
            }
          }, reconnectGraceMs);
          disconnectTimers.set(uid, timer);
          broadcastPresence();
          return;
        }

        if (activeMatch && activeMatch.mode === 'Training Ground') {
          matches.delete(activeMatch.matchId);
        }

        removeFromParty(uid);
        sessions.delete(uid);
        broadcastPresence();
      });
    });
  }

  function validateMatchResultHttp(body: Record<string, unknown>) {
    const matchId = typeof body.matchId === 'string' ? body.matchId : '';
    const uid = typeof body.uid === 'string' ? body.uid.slice(0, 128) : '';
    const nickname = typeof body.nickname === 'string' ? body.nickname.slice(0, 24) : 'Survivor';
    const playerCode = typeof body.playerCode === 'string' ? body.playerCode.slice(0, 16) : 'LS-0001';
    const characterId = typeof body.characterId === 'string' ? body.characterId.slice(0, 64) : 'char_kael';
    const mode = normalizeGameMode(typeof body.mode === 'string' ? body.mode : 'Classic');
    const teamSize: TeamSize =
      body.teamSize === 'Solo' || body.teamSize === 'Duo' || body.teamSize === 'Squad'
        ? body.teamSize
        : 'Squad';

    if (!uid) {
      return { status: 400, body: { ok: false, error: 'Missing player UID' } };
    }

    // 1. Check authoritative server match result cache / active room first
    const cachedMap = matchId ? validatedMatchCache.get(matchId) : undefined;
    const cachedResult = cachedMap?.get(uid);
    const liveRoom = matchId ? matches.get(matchId) : undefined;
    const liveResult = liveRoom?.resultsByUid.get(uid);
    const serverAuthResult = cachedResult || liveResult;

    if (serverAuthResult) {
      if (liveRoom) {
        if (liveRoom.validatedUids.has(uid)) {
          return { status: 409, body: { ok: false, error: 'Match result already validated' } };
        }
        liveRoom.validatedUids.add(uid);
      }
      const prof = serverProfiles.get(uid);
      return {
        status: 200,
        body: {
          ...serverAuthResult,
          ok: true,
          validated: true,
          nextRankPoints: prof?.rankPoints ?? Number(body.currentRankPoints || 0) + serverAuthResult.rankDelta,
          nextRankTier: prof?.rankTier ?? getRankTierForPoints(Number(body.currentRankPoints || 0) + serverAuthResult.rankDelta),
        },
      };
    }

    // 2. Reject forged Classic/Ranked PvP submissions that have no server MatchRoom record
    if (mode !== 'Training Ground') {
      return {
        status: 403,
        body: {
          ok: false,
          validated: false,
          error: 'Hasil pertandingan Classic/Ranked hanya valid jika berasal dari server room resmi.',
        },
      };
    }

    // 3. Training Ground target practice (clearly excluded from PvP Win Rate / Ranked Leaderboard)
    const totalPlayers = Math.max(2, Math.min(20, Number(body.totalPlayers || 9)));
    const placement = Math.max(1, Math.min(totalPlayers, Number(body.placement || totalPlayers)));
    const eliminations = Math.max(0, Math.min(40, Number(body.eliminations || 0)));
    const damageDealt = Math.max(0, Math.min(8000, Number(body.damageDealt || 0)));
    const survivalSeconds = Math.max(0, Math.min(1800, Number(body.survivalSeconds || 0)));

    const rewards = computeAuthoritativeMatchRewards({
      mode: 'Training Ground',
      teamSize: 'Solo',
      placement,
      totalPlayers,
      eliminations,
      damageDealt,
      survivalSeconds,
    });

    return {
      status: 200,
      body: {
        ok: true,
        validated: true,
        matchId: matchId || `TRN-${Date.now().toString(36)}`,
        uid,
        playerCode,
        nickname,
        characterId,
        ...rewards,
        rankDelta: 0,
        nextRankPoints: Math.max(0, Number(body.currentRankPoints || 0)),
        nextRankTier: getRankTierForPoints(Math.max(0, Number(body.currentRankPoints || 0))),
      },
    };
  }

  function getHealthStats() {
    return {
      ok: true,
      serverRegion: INDONESIA_SERVER_ID,
      serverNode: 'ID-JKT-01',
      onlinePlayers: sessions.size,
      activeParties: parties.size,
      preMatchRooms: preMatchRooms.size,
      activeMatches: matches.size,
      queues: Object.fromEntries(
        Array.from(matchmakingQueues.entries()).map(([k, v]) => [k, v.length])
      ),
    };
  }

  function getOnlinePlayers() {
    return Array.from(sessions.values()).map((s) => ({
      uid: s.uid,
      nickname: s.nickname,
      level: s.level,
      characterId: s.characterId,
      status: s.status,
      region: s.region,
      pingMs: s.pingMs,
    }));
  }

  function getLeaderboard() {
    return Array.from(serverLeaderboard.values())
      .filter((entry) => !isBotUid(entry.uid))
      .sort((a, b) => b.rankPoints - a.rankPoints)
      .slice(0, 30);
  }

  function dispose() {
    clearInterval(mainTickTimer);
    clearInterval(queueTickTimer);
    for (const t of disconnectTimers.values()) {
      clearTimeout(t);
    }
    disconnectTimers.clear();
  }

  return {
    attachToWss,
    validateMatchResultHttp,
    getHealthStats,
    getOnlinePlayers,
    getLeaderboard,
    dispose,
  };
}
