import type {
  AuthoritativeMatchResult,
  BotDifficulty,
  CombatantSnapshot,
  ConnectionStatus,
  DropPhase,
  ExperienceLevel,
  FlightPath,
  GameMode,
  LeaderboardEntry,
  MatchmakingStatusPayload,
  PartyInviteEntry,
  PartyState,
  PlayerProfile,
  PreMatchLobbyState,
  SafeZoneState,
  ServerRegion,
  TeamSize,
} from '../game/types';
import { auth } from './firebaseClient';

export interface OnlinePlayerPresence {
  uid: string;
  nickname: string;
  level: number;
  characterId: string;
  status: 'online' | 'in_lobby' | 'in_match';
  region?: ServerRegion;
  pingMs: number;
}

export interface PartyChatMessage {
  id: string;
  senderUid: string;
  senderNickname: string;
  text: string;
  ts: number;
}

export interface WorldChatMessage {
  id: string;
  senderUid: string;
  senderNickname: string;
  rankTier?: string;
  text: string;
  ts: number;
}

export interface MatchAssignedPayload {
  matchId: string;
  mode: GameMode;
  teamSize: TeamSize;
  region?: ServerRegion;
  queueKey: string;
  seed: number;
  flightPath: FlightPath;
  safeZone?: SafeZoneState;
  partyId: string;
  combatants: CombatantSnapshot[];
  takenLootIds?: string[];
  matchElapsedSec?: number;
}

export interface MatchSnapshotPayload {
  matchId: string;
  serverTime: number;
  matchElapsedSec: number;
  aliveCount: number;
  totalCount: number;
  safeZone: SafeZoneState;
  combatants: CombatantSnapshot[];
}

export interface CombatFiredEvent {
  shooterUid: string;
  weaponId: string;
  origin?: { x: number; y: number; z: number };
  dir?: { x: number; y: number; z: number };
  tracerEnd?: { x: number; y: number; z: number };
}

export interface CombatDamageEvent {
  targetUid: string;
  attackerUid: string;
  hpDamage: number;
  armorDamage: number;
  helmetDamage: number;
  isHeadshot: boolean;
  remainingHp: number;
  remainingArmor: number;
  remainingHelmet: number;
}

export interface CombatEliminatedEvent {
  victimUid: string;
  victimNickname: string;
  killerUid: string;
  killerNickname: string;
  weaponId: string;
  isHeadshot: boolean;
  placement: number;
  aliveCount: number;
}

export interface ValidatedMatchRewards {
  ok: boolean;
  validated: boolean;
  xpEarned: number;
  coinsEarned: number;
  rankDelta: number;
  seasonXpEarned: number;
}

export interface MultiplayerCallbacks {
  onConnectionChange?: (connected: boolean, pingMs: number) => void;
  onConnectionStatusChange?: (status: ConnectionStatus, pingMs: number) => void;
  onPartyState?: (party: PartyState) => void;
  onPresenceUpdate?: (players: OnlinePlayerPresence[]) => void;
  onPartyInvited?: (invite: PartyInviteEntry) => void;
  onPartyKicked?: (reason: string) => void;
  onPartyChat?: (msg: PartyChatMessage) => void;
  onWorldChatHistory?: (msgs: WorldChatMessage[]) => void;
  onWorldChat?: (msg: WorldChatMessage) => void;
  onMatchmakingStatus?: (status: MatchmakingStatusPayload) => void;
  onPreMatchState?: (room: PreMatchLobbyState) => void;
  onPreMatchCancelled?: (reason: string) => void;
  onMatchAssigned?: (payload: MatchAssignedPayload) => void;
  onMatchRejoin?: (payload: MatchAssignedPayload) => void;
  onMatchSnapshot?: (snapshot: MatchSnapshotPayload) => void;
  onRemoteCombatant?: (state: CombatantSnapshot) => void;
  onCombatFired?: (ev: CombatFiredEvent) => void;
  onCombatDamage?: (ev: CombatDamageEvent) => void;
  onCombatEliminated?: (ev: CombatEliminatedEvent) => void;
  onMatchEnded?: (result: AuthoritativeMatchResult) => void;
  onLootTaken?: (lootId: string, byUid: string) => void;
  onError?: (msg: string) => void;
}

class MultiplayerClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private lastPingSent = 0;
  private lastPongAt = 0;
  private currentPingMs = 24;
  private connectionStatus: ConnectionStatus = 'CONNECTING';
  private hasConnectedOnce = false;
  private profile: PlayerProfile | null = null;
  private callbacks: MultiplayerCallbacks = {};
  private disposed = false;
  private inputSeq = 0;
  private onlineListenersBound = false;

  private setStatus(status: ConnectionStatus) {
    this.connectionStatus = status;
    const isConnected =
      status === 'CONNECTED' ||
      status === 'SEARCHING_FOR_PLAYERS' ||
      status === 'FINDING_MATCH' ||
      status === 'WAITING_FOR_PLAYERS' ||
      status === 'MATCH_FOUND';
    this.callbacks.onConnectionChange?.(isConnected, this.currentPingMs);
    this.callbacks.onConnectionStatusChange?.(status, this.currentPingMs);
  }

  private bindNetworkListeners() {
    if (this.onlineListenersBound || typeof window === 'undefined') return;
    this.onlineListenersBound = true;
    window.addEventListener('online', () => {
      if (!this.disposed) {
        this.setStatus(this.hasConnectedOnce ? 'RECONNECTING' : 'CONNECTING');
        this.openSocket();
      }
    });
    window.addEventListener('offline', () => {
      this.setStatus('CONNECTION_LOST');
      this.stopHeartbeat();
      try {
        this.ws?.close();
      } catch {
        // ignore
      }
    });
  }

  private async sendAuthHello(profile: PlayerProfile) {
    let idToken = '';
    try {
      if (auth.currentUser && auth.currentUser.uid === profile.uid) {
        idToken = await auth.currentUser.getIdToken();
      }
    } catch {
      idToken = '';
    }
    this.send('auth:hello', {
      uid: profile.uid,
      playerCode: profile.playerCode,
      nickname: profile.nickname,
      level: profile.level,
      characterId: profile.equipped.characterId,
      equipped: profile.equipped,
      rankPoints: profile.rankPoints,
      totalMatches: profile.totalMatches,
      totalWins: profile.totalWins,
      totalEliminations: profile.totalEliminations,
      seasonNumber: profile.seasonNumber,
      region: 'ID' as ServerRegion,
      experienceLevel: profile.experienceLevel || 'beginner',
      botDifficulty: profile.settings?.botDifficulty || 'Easy',
      pingMs: this.currentPingMs,
      ...(idToken ? { idToken } : {}),
    });
  }

  public connect(profile: PlayerProfile, callbacks: MultiplayerCallbacks) {
    this.profile = profile;
    this.callbacks = callbacks;
    this.disposed = false;
    this.bindNetworkListeners();

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setStatus('CONNECTION_LOST');
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      void this.sendAuthHello(profile);
      return;
    }
    this.setStatus(this.hasConnectedOnce ? 'RECONNECTING' : 'CONNECTING');
    this.openSocket();
  }

  public updateCallbacks(callbacks: MultiplayerCallbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public retryConnect() {
    this.disposed = false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setStatus('SERVER_UNAVAILABLE');
      return;
    }
    this.setStatus(this.hasConnectedOnce ? 'RECONNECTING' : 'CONNECTING');
    this.openSocket();
  }

  public updateProfile(profile: PlayerProfile) {
    this.profile = profile;
    this.send('profile:sync', {
      nickname: profile.nickname,
      level: profile.level,
      characterId: profile.equipped.characterId,
      equipped: profile.equipped,
      region: 'ID' as ServerRegion,
      experienceLevel: profile.experienceLevel || 'beginner',
      botDifficulty: profile.settings?.botDifficulty || 'Easy',
    });
  }

  private openSocket() {
    if (this.disposed || typeof window === 'undefined') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setStatus('CONNECTION_LOST');
      return;
    }
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        this.hasConnectedOnce = true;
        this.lastPongAt = Date.now();
        this.setStatus('CONNECTED');
        if (this.profile) {
          void this.sendAuthHello(this.profile);
        }
        this.startHeartbeat();
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          this.handleMessage(msg.type, msg.payload);
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        this.stopHeartbeat();
        if (this.disposed) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          this.setStatus('CONNECTION_LOST');
        } else {
          this.setStatus(this.hasConnectedOnce ? 'RECONNECTING' : 'CONNECTION_LOST');
          if (this.reconnectTimer !== null) {
            window.clearTimeout(this.reconnectTimer);
          }
          this.reconnectTimer = window.setTimeout(() => this.openSocket(), 1800);
        }
      };

      ws.onerror = () => {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          this.setStatus('CONNECTION_LOST');
        } else {
          this.setStatus(this.hasConnectedOnce ? 'RECONNECTING' : 'CONNECTION_LOST');
        }
      };
    } catch {
      this.setStatus('CONNECTION_LOST');
    }
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.lastPongAt = Date.now();
    this.pingTimer = window.setInterval(() => {
      if (this.lastPongAt > 0 && Date.now() - this.lastPongAt > 10_000) {
        this.setStatus('RECONNECTING');
        try {
          this.ws?.close();
        } catch {
          // ignore
        }
        return;
      }
      this.lastPingSent = performance.now();
      this.send('ping', { ts: Date.now(), lastRtt: this.currentPingMs });
    }, 3000);
  }

  private stopHeartbeat() {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private handleMessage(type: string, payload: any) {
    switch (type) {
      case 'auth:welcome':
        this.lastPongAt = Date.now();
        this.setStatus('CONNECTED');
        if (payload?.party) this.callbacks.onPartyState?.(payload.party);
        if (Array.isArray(payload?.worldChatHistory)) {
          this.callbacks.onWorldChatHistory?.(payload.worldChatHistory);
        }
        break;
      case 'pong':
        this.lastPongAt = Date.now();
        if (this.lastPingSent > 0) {
          this.currentPingMs = Math.max(8, Math.round(performance.now() - this.lastPingSent));
        }
        if (
          this.connectionStatus === 'CONNECTING' ||
          this.connectionStatus === 'RECONNECTING' ||
          this.connectionStatus === 'CONNECTION_LOST'
        ) {
          this.setStatus('CONNECTED');
        } else {
          this.callbacks.onConnectionChange?.(true, this.currentPingMs);
          this.callbacks.onConnectionStatusChange?.(this.connectionStatus, this.currentPingMs);
        }
        break;
      case 'party:state':
        this.callbacks.onPartyState?.(payload);
        break;
      case 'presence:update':
        this.callbacks.onPresenceUpdate?.(payload || []);
        break;
      case 'party:invited':
        this.callbacks.onPartyInvited?.(payload);
        break;
      case 'party:kicked':
        this.callbacks.onPartyKicked?.(payload?.reason || 'Removed from party');
        break;
      case 'party:chat_msg':
        this.callbacks.onPartyChat?.(payload);
        break;
      case 'world:chat_msg':
        this.callbacks.onWorldChat?.(payload);
        break;
      case 'matchmaking:status':
        if (payload?.status === 'SEARCHING_FOR_PLAYERS') this.setStatus('SEARCHING_FOR_PLAYERS');
        else if (payload?.status === 'FINDING_MATCH') this.setStatus('FINDING_MATCH');
        else if (payload?.status === 'CONNECTING') this.setStatus('CONNECTING');
        else if (payload?.status === 'WAITING_FOR_PLAYERS') this.setStatus('WAITING_FOR_PLAYERS');
        else if (payload?.status === 'MATCH_FOUND') this.setStatus('MATCH_FOUND');
        else if (payload?.status === 'SERVER_UNAVAILABLE') this.setStatus('SERVER_UNAVAILABLE');
        else if (payload?.status === 'TIMEOUT') this.setStatus('CONNECTED');
        this.callbacks.onMatchmakingStatus?.(payload);
        break;
      case 'prematch:state':
        this.setStatus('MATCH_FOUND');
        this.callbacks.onPreMatchState?.(payload);
        break;
      case 'prematch:cancelled':
        this.setStatus('CONNECTED');
        this.callbacks.onPreMatchCancelled?.(payload?.reason || 'Pre-match room dibatalkan.');
        break;
      case 'match:assigned':
        this.setStatus('CONNECTED');
        this.callbacks.onMatchAssigned?.(payload);
        break;
      case 'match:rejoin':
        this.setStatus('CONNECTED');
        this.callbacks.onMatchRejoin?.(payload);
        break;
      case 'match:snapshot':
        this.callbacks.onMatchSnapshot?.(payload);
        break;
      case 'match:remote_state':
        this.callbacks.onRemoteCombatant?.(payload);
        break;
      case 'combat:fired':
        this.callbacks.onCombatFired?.(payload);
        break;
      case 'combat:damage':
        this.callbacks.onCombatDamage?.(payload);
        break;
      case 'combat:eliminated':
        this.callbacks.onCombatEliminated?.(payload);
        break;
      case 'match:ended':
        this.setStatus('CONNECTED');
        this.callbacks.onMatchEnded?.(payload);
        break;
      case 'match:loot_taken':
        this.callbacks.onLootTaken?.(payload.lootId, payload.byUid);
        break;
      case 'error':
        this.callbacks.onError?.(payload?.message || 'Server error');
        break;
    }
  }

  public send(type: string, payload: Record<string, unknown> = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type, payload }));
    }
  }

  public isConnected(): boolean {
    return (
      Boolean(this.ws && this.ws.readyState === WebSocket.OPEN) &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    );
  }

  public getConnectionStatus(): ConnectionStatus {
    return this.connectionStatus;
  }

  public createParty() {
    this.send('party:create');
  }

  public joinParty(partyId: string) {
    this.send('party:join', { partyId });
  }

  public inviteToParty(toUid: string) {
    this.send('party:invite', { toUid });
  }

  public setReady(ready: boolean) {
    this.send('party:ready', { ready });
  }

  public setVoiceActive(active: boolean) {
    this.send('party:voice', { active });
  }

  public setPartyMode(mode?: GameMode, teamSize?: TeamSize) {
    this.send('party:mode', {
      ...(mode ? { mode } : {}),
      ...(teamSize ? { teamSize } : {}),
    });
  }

  public kickMember(targetUid: string) {
    this.send('party:kick', { targetUid });
  }

  public sendPartyChat(text: string) {
    this.send('party:chat', { text });
  }

  public sendWorldChat(text: string) {
    this.send('world:chat', { text });
  }

  public startMatchmaking(
    mode: GameMode,
    teamSize: TeamSize,
    options?: ServerRegion | { region?: ServerRegion; botDifficulty?: BotDifficulty; experienceLevel?: ExperienceLevel }
  ) {
    const opts = typeof options === 'string' ? { region: options } : options || {};
    this.setStatus('SEARCHING_FOR_PLAYERS');
    this.send('match:find', {
      mode,
      teamSize,
      region: 'ID' as ServerRegion,
      botDifficulty: opts.botDifficulty || this.profile?.settings?.botDifficulty || 'Easy',
      experienceLevel: opts.experienceLevel || this.profile?.experienceLevel || 'beginner',
    });
  }

  public cancelMatchmaking() {
    this.send('match:cancel');
    if (this.isConnected()) {
      this.setStatus('CONNECTED');
    }
  }

  public setPreMatchReady(ready: boolean) {
    this.send('prematch:ready', { ready });
  }

  public leavePreMatchLobby() {
    this.send('prematch:leave');
    if (this.isConnected()) {
      this.setStatus('CONNECTED');
    }
  }

  public sendMatchInput(input: {
    x: number;
    y: number;
    z: number;
    vx: number;
    vz: number;
    yaw: number;
    pitch?: number;
    stance: string;
    animState: string;
    dropPhase: DropPhase;
    weaponId: string;
    scopeId?: string;
    shooting: boolean;
  }): number {
    this.inputSeq += 1;
    this.send('match:input', {
      seq: this.inputSeq,
      ...input,
    });
    return this.inputSeq;
  }

  public sendCombatFire(payload: {
    weaponId: string;
    origin: { x: number; y: number; z: number };
    dir: { x: number; y: number; z: number };
    tracerEnd: { x: number; y: number; z: number };
    hitClaim?: {
      targetUid: string;
      clientTime: number;
      hitPoint: { x: number; y: number; z: number };
      isHeadshot: boolean;
      distance: number;
    };
  }) {
    this.send('combat:fire', payload);
  }

  public sendCombatGrenade(x: number, y: number, z: number) {
    this.send('combat:grenade', { x, y, z });
  }

  public sendCombatHeal(kind: 'medkit' | 'bandage') {
    this.send('combat:heal', { kind });
  }

  public sendCombatArmor(armor: number, helmet: number) {
    this.send('combat:armor', { armor, helmet });
  }

  public sendCombatState(state: {
    x: number;
    y: number;
    z: number;
    yaw: number;
    hp: number;
    armor: number;
    stance: string;
    weaponId: string;
    scopeId?: string;
    kills: number;
    shooting: boolean;
  }) {
    this.send('match:input', {
      seq: ++this.inputSeq,
      ...state,
      vx: 0,
      vz: 0,
      animState: 'idle',
      dropPhase: 'grounded',
    });
  }

  public sendLootPickup(lootId: string) {
    this.send('match:loot_pickup', { lootId });
  }

  public leaveMatch() {
    this.send('match:leave');
  }

  public async validateMatchResult(params: {
    matchId: string;
    profile: PlayerProfile;
    mode: GameMode;
    teamSize: TeamSize;
    placement: number;
    totalPlayers: number;
    eliminations: number;
    damageDealt: number;
    survivalSeconds: number;
  }): Promise<ValidatedMatchRewards | null> {
    try {
      const resp = await fetch('/api/match/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          matchId: params.matchId,
          uid: params.profile.uid,
          playerCode: params.profile.playerCode,
          nickname: params.profile.nickname,
          level: params.profile.level,
          characterId: params.profile.equipped.characterId,
          seasonNumber: params.profile.seasonNumber,
          currentRankPoints: params.profile.rankPoints,
          mode: params.mode,
          teamSize: params.teamSize,
          placement: params.placement,
          totalPlayers: params.totalPlayers,
          eliminations: params.eliminations,
          damageDealt: params.damageDealt,
          survivalSeconds: params.survivalSeconds,
        }),
      });
      if (!resp.ok) return null;
      return (await resp.json()) as ValidatedMatchRewards;
    } catch {
      return null;
    }
  }

  public async fetchServerLeaderboard(): Promise<LeaderboardEntry[]> {
    try {
      const resp = await fetch('/api/leaderboard');
      if (!resp.ok) return [];
      const data = await resp.json();
      return (data.entries || []) as LeaderboardEntry[];
    } catch {
      return [];
    }
  }

  public getPingMs(): number {
    return this.currentPingMs;
  }

  public disconnect() {
    this.disposed = true;
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }
}

export const multiplayer = new MultiplayerClient();
