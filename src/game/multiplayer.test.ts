import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createMultiplayerEngine } from '../../server/multiplayerEngine.ts';
import type {
  AuthoritativeMatchResult,
  MatchmakingStatusPayload,
  PreMatchLobbyState,
} from './types.ts';

interface ClientMsg {
  type: string;
  payload: Record<string, any>;
}

class TestWsClient {
  public ws: WebSocket;
  public messages: ClientMsg[] = [];
  private waiters: Array<(msg: ClientMsg) => boolean> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(String(raw)) as ClientMsg;
        this.messages.push(parsed);
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          if (this.waiters[i](parsed)) {
            this.waiters.splice(i, 1);
          }
        }
      } catch {
        // ignore
      }
    });
  }

  public static async connect(url: string): Promise<TestWsClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new TestWsClient(ws);
  }

  public send(type: string, payload: Record<string, unknown> = {}) {
    this.ws.send(JSON.stringify({ type, payload }));
  }

  public waitFor(
    predicate: (msg: ClientMsg) => boolean,
    timeoutMs = 6000,
    consumeFromHistory = true
  ): Promise<ClientMsg> {
    if (consumeFromHistory) {
      const idx = this.messages.findIndex(predicate);
      if (idx !== -1) {
        const found = this.messages[idx];
        this.messages.splice(idx, 1);
        return Promise.resolve(found);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timeout waiting for WS message (${timeoutMs}ms)`));
      }, timeoutMs);
      this.waiters.push((msg) => {
        if (predicate(msg)) {
          clearTimeout(timer);
          resolve(msg);
          return true;
        }
        return false;
      });
    });
  }

  public close() {
    this.ws.close();
  }
}

async function startTestServer(engineOptions: Parameters<typeof createMultiplayerEngine>[0] = {}) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: '/ws' });
  const engine = createMultiplayerEngine({
    minPlayersToStart: 2,
    preMatchCountdownSec: 4,
    preMatchAllReadySec: 1,
    tickRateHz: 20,
    ...engineOptions,
  });
  engine.attachToWss(wss);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `ws://127.0.0.1:${addr.port}/ws`;
  return {
    url,
    engine,
    async close() {
      engine.dispose();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('Solo PvP queue emits WAITING_FOR_PLAYERS then TIMEOUT when bot auto-fill is disabled', async () => {
  const srv = await startTestServer({ matchmakingTimeoutMs: 1600, enableBotAutoFill: false });
  const c1 = await TestWsClient.connect(srv.url);
  try {
    c1.send('auth:hello', {
      uid: 'uid_solo_wait',
      playerCode: 'LS-WAIT1',
      nickname: 'SoloTester',
      level: 5,
      rankPoints: 300,
      region: 'ID',
      pingMs: 22,
    });
    await c1.waitFor((m) => m.type === 'auth:welcome');

    c1.send('match:find', { mode: 'Ranked', teamSize: 'Solo', region: 'ID' });
    const waiting = await c1.waitFor(
      (m) =>
        m.type === 'matchmaking:status' &&
        (m.payload as MatchmakingStatusPayload).status === 'WAITING_FOR_PLAYERS'
    );
    assert.equal(waiting.payload.queuedPlayers, 1);
    assert.equal(waiting.payload.minPlayersNeeded, 2);

    const timeout = await c1.waitFor(
      (m) =>
        m.type === 'matchmaking:status' &&
        (m.payload as MatchmakingStatusPayload).status === 'TIMEOUT',
      4500
    );
    assert.equal(timeout.payload.status, 'TIMEOUT');
    assert.equal(srv.engine.getHealthStats().activeMatches, 0);
  } finally {
    c1.close();
    await srv.close();
  }
});

test('3 concurrent real clients (Android 1, Android 2, PC) matchmake, ready up, sync, reconnect, combat & validate identical match results', async () => {
  const srv = await startTestServer({
    minPlayersToStart: 3,
    matchmakingTimeoutMs: 12_000,
    preMatchCountdownSec: 5,
    preMatchAllReadySec: 1,
    reconnectGraceMs: 6_000,
  });

  const p1 = await TestWsClient.connect(srv.url);
  const p2 = await TestWsClient.connect(srv.url);
  const p3 = await TestWsClient.connect(srv.url);

  try {
    const players = [
      { client: p1, uid: 'android_p1', code: 'LS-A001', name: 'AndroidOne', lvl: 10, rp: 420, ping: 28 },
      { client: p2, uid: 'android_p2', code: 'LS-A002', name: 'AndroidTwo', lvl: 11, rp: 450, ping: 34 },
      { client: p3, uid: 'pc_p3', code: 'LS-PC03', name: 'PCMaster', lvl: 12, rp: 460, ping: 16 },
    ];

    for (const p of players) {
      p.client.send('auth:hello', {
        uid: p.uid,
        playerCode: p.code,
        nickname: p.name,
        level: p.lvl,
        rankPoints: p.rp,
        region: 'ID',
        pingMs: p.ping,
      });
      const w = await p.client.waitFor((m) => m.type === 'auth:welcome');
      assert.equal(w.payload.uid, p.uid);
    }

    // All 3 queue into Ranked Solo ID
    for (const p of players) {
      p.client.send('match:find', { mode: 'Ranked', teamSize: 'Solo', region: 'ID' });
    }

    // All 3 enter the same Pre-Match Online Lobby
    const preStates = await Promise.all(
      players.map((p) =>
        p.client.waitFor(
          (m) =>
            m.type === 'prematch:state' &&
            ((m.payload as PreMatchLobbyState).players?.length ?? 0) === 3
        )
      )
    );
    const roomIds = new Set(preStates.map((s) => s.payload.roomId));
    assert.equal(roomIds.size, 1);

    // All 3 mark Ready to accelerate launch
    for (const p of players) {
      p.client.send('prematch:ready', { ready: true });
    }

    // All 3 receive identical match:assigned with zero bots
    const assigned = await Promise.all(
      players.map((p) => p.client.waitFor((m) => m.type === 'match:assigned', 6000))
    );
    const matchIds = new Set(assigned.map((a) => a.payload.matchId));
    const seeds = new Set(assigned.map((a) => a.payload.seed));
    assert.equal(matchIds.size, 1);
    assert.equal(seeds.size, 1);
    const matchId = String(assigned[0].payload.matchId);
    assert.equal(assigned[0].payload.combatants.length, 3);
    assert.ok(assigned[0].payload.combatants.every((c: any) => c.isBot === false));

    // Move all 3 onto grounded positions near (0, 0) & test anti-teleport clamping
    for (let i = 0; i < players.length; i++) {
      players[i].client.send('match:input', {
        seq: 1,
        x: i * 4,
        y: 0,
        z: 0,
        vx: 4,
        vz: 0,
        yaw: 0,
        pitch: 0,
        stance: 'stand',
        animState: 'run',
        dropPhase: 'grounded',
        weaponId: 'vx47',
        shooting: false,
      });
    }

    // Attempt a 180m instant teleport cheat on p2 -> server must clamp it!
    p2.send('match:input', {
      seq: 2,
      x: 180,
      y: 0,
      z: 180,
      vx: 0,
      vz: 0,
      yaw: 0,
      stance: 'stand',
      animState: 'run',
      dropPhase: 'grounded',
      weaponId: 'vx47',
      shooting: false,
    });

    const snapP1 = await p1.waitFor(
      (m) =>
        m.type === 'match:snapshot' &&
        (m.payload.combatants || []).some(
          (c: any) => c.uid === 'android_p2' && c.lastProcessedSeq >= 2
        ),
      4000,
      false
    );
    const p2Snap = snapP1.payload.combatants.find((c: any) => c.uid === 'android_p2');
    assert.ok(p2Snap);
    assert.ok(Math.hypot(p2Snap.x - 4, p2Snap.z) < 40, 'Server anti-teleport must clamp large instant jumps');

    // Simulate network drop & reconnect for Player 3 (PC)
    p3.close();
    await new Promise((r) => setTimeout(r, 150));
    const p3Reconnected = await TestWsClient.connect(srv.url);
    try {
      p3Reconnected.send('auth:hello', {
        uid: 'pc_p3',
        playerCode: 'LS-PC03',
        nickname: 'PCMaster',
        level: 12,
        rankPoints: 460,
        region: 'ID',
        pingMs: 16,
      });
      await p3Reconnected.waitFor((m) => m.type === 'auth:welcome');
      const rejoinMsg = await p3Reconnected.waitFor((m) => m.type === 'match:rejoin');
      assert.equal(rejoinMsg.payload.matchId, matchId);
      assert.equal(rejoinMsg.payload.combatants.length, 3);

      // Re-position p3 cleanly near (8, 0, 0) and let p1 eliminate p2 & p3 via server-validated combat:fire
      const latestSnap = await p1.waitFor((m) => m.type === 'match:snapshot', 2000, false);
      const p2Live = latestSnap.payload.combatants.find((c: any) => c.uid === 'android_p2');
      const p3Live = latestSnap.payload.combatants.find((c: any) => c.uid === 'pc_p3');

      for (let shot = 0; shot < 7; shot++) {
        p1.send('combat:fire', {
          weaponId: 'longbow9',
          origin: { x: 0, y: 1.5, z: 0 },
          dir: { x: 1, y: 0, z: 0 },
          tracerEnd: { x: p2Live.x, y: 1.5, z: p2Live.z },
          hitClaim: {
            targetUid: 'android_p2',
            clientTime: Date.now(),
            hitPoint: { x: p2Live.x, y: 1.6, z: p2Live.z },
            isHeadshot: true,
            distance: Math.max(1, Math.hypot(p2Live.x, p2Live.z)),
          },
        });
        await new Promise((r) => setTimeout(r, 920));
        const checkElim = p1.messages.find(
          (m) => m.type === 'combat:eliminated' && m.payload.victimUid === 'android_p2'
        );
        if (checkElim) break;
      }

      for (let shot = 0; shot < 7; shot++) {
        p1.send('combat:fire', {
          weaponId: 'longbow9',
          origin: { x: 0, y: 1.5, z: 0 },
          dir: { x: 1, y: 0, z: 0 },
          tracerEnd: { x: p3Live.x, y: 1.5, z: p3Live.z },
          hitClaim: {
            targetUid: 'pc_p3',
            clientTime: Date.now(),
            hitPoint: { x: p3Live.x, y: 1.6, z: p3Live.z },
            isHeadshot: true,
            distance: Math.max(1, Math.hypot(p3Live.x, p3Live.z)),
          },
        });
        await new Promise((r) => setTimeout(r, 920));
        const checkElim = p1.messages.find(
          (m) => m.type === 'combat:eliminated' && m.payload.victimUid === 'pc_p3'
        );
        if (checkElim) break;
      }

      // All 3 devices receive authoritative match:ended with matching scoreboard
      const [end1, end2, end3] = await Promise.all([
        p1.waitFor((m) => m.type === 'match:ended', 5000),
        p2.waitFor((m) => m.type === 'match:ended', 5000),
        p3Reconnected.waitFor((m) => m.type === 'match:ended', 5000),
      ]);

      const r1 = end1.payload as AuthoritativeMatchResult;
      const r2 = end2.payload as AuthoritativeMatchResult;
      const r3 = end3.payload as AuthoritativeMatchResult;

      assert.equal(r1.won, true);
      assert.equal(r1.placement, 1);
      assert.equal(r1.eliminations, 2);
      assert.equal(r1.validated, true);
      assert.ok(r1.validationSignature);

      assert.equal(r2.won, false);
      assert.equal(r3.won, false);
      assert.deepEqual(r1.scoreboard, r2.scoreboard);
      assert.deepEqual(r2.scoreboard, r3.scoreboard);

      // Server leaderboard reflects authoritative PvP winner
      const lb = srv.engine.getLeaderboard();
      const winnerLb = lb.find((e) => e.uid === 'android_p1');
      assert.ok(winnerLb);
      assert.equal(winnerLb.totalWins, 1);
      assert.equal(winnerLb.totalEliminations, 2);

      // Forged PvP HTTP validation claim without active room must be rejected (403)
      const forgedHttp = srv.engine.validateMatchResultHttp({
        matchId: 'FAKE-MATCH-999',
        uid: 'android_p1',
        mode: 'Ranked',
        teamSize: 'Solo',
        placement: 1,
        totalPlayers: 20,
        eliminations: 15,
        damageDealt: 3000,
        survivalSeconds: 600,
      });
      assert.equal(forgedHttp.status, 403);

      // Real matchId returns the authoritative signed result (200)
      const validHttp = srv.engine.validateMatchResultHttp({
        matchId,
        uid: 'android_p1',
        mode: 'Ranked',
        teamSize: 'Solo',
      });
      assert.equal(validHttp.status, 200);
      assert.equal(validHttp.body.validated, true);
      assert.equal((validHttp.body as { placement?: number }).placement, 1);
    } finally {
      p3Reconnected.close();
    }
  } finally {
    p1.close();
    p2.close();
    p3.close();
    await srv.close();
  }
});

test('Indonesia server auto-fills solo Classic queue up to 50 combatants with AI Bots, evicts bots for late Indonesian humans, and excludes bots from leaderboard', async () => {
  const srv = await startTestServer({
    enableBotAutoFill: true,
    botFillDelayMs: 350,
    botFillTargetPlayers: 50,
    maxRoomPlayers: 50,
    preMatchCountdownSec: 3,
    preMatchAllReadySec: 1,
    matchmakingTimeoutMs: 10_000,
  });

  const p1 = await TestWsClient.connect(srv.url);
  const p2 = await TestWsClient.connect(srv.url);

  try {
    // Even if client sends legacy region string, server locks strictly to 'ID'
    p1.send('auth:hello', {
      uid: 'indo_human_1',
      playerCode: 'LS-ID01',
      nickname: 'GarudaSatu',
      level: 8,
      rankPoints: 500,
      region: 'EU',
      experienceLevel: 'intermediate',
      botDifficulty: 'Normal',
      pingMs: 19,
    });
    const w1 = await p1.waitFor((m) => m.type === 'auth:welcome');
    assert.equal(w1.payload.region, 'ID');

    p1.send('match:find', {
      mode: 'Classic',
      teamSize: 'Solo',
      region: 'EU',
      botDifficulty: 'Normal',
      experienceLevel: 'intermediate',
    });

    // Wait for Pre-Match lobby filled to 50 total (1 human + 49 AI Bots)
    const pre1 = await p1.waitFor(
      (m) =>
        m.type === 'prematch:state' &&
        (m.payload as PreMatchLobbyState).players.length === 50,
      5000
    );
    const room1 = pre1.payload as PreMatchLobbyState;
    assert.equal(room1.region, 'ID');
    assert.equal(room1.humanCount, 1);
    assert.equal(room1.botCount, 49);
    assert.equal(room1.botsEnabled, true);
    assert.ok(room1.players.some((p) => p.isBot && p.uid.startsWith('bot_') && p.botDifficulty === 'Normal'));

    // Second real Indonesian player queues into the same active Classic Pre-Match room -> 1 AI Bot evicted!
    p2.send('auth:hello', {
      uid: 'indo_human_2',
      playerCode: 'LS-ID02',
      nickname: 'NusantaraDua',
      level: 9,
      rankPoints: 520,
      region: 'ID',
      pingMs: 21,
    });
    await p2.waitFor((m) => m.type === 'auth:welcome');
    p2.send('match:find', { mode: 'Classic', teamSize: 'Solo', region: 'ID' });

    const pre2 = await p2.waitFor(
      (m) =>
        m.type === 'prematch:state' &&
        (m.payload as PreMatchLobbyState).humanCount === 2,
      5000
    );
    const room2 = pre2.payload as PreMatchLobbyState;
    assert.equal(room2.roomId, room1.roomId);
    assert.equal(room2.players.length, 50);
    assert.equal(room2.humanCount, 2);
    assert.equal(room2.botCount, 48);

    // Ready up both real humans to launch 50-combatant match
    p1.send('prematch:ready', { ready: true });
    p2.send('prematch:ready', { ready: true });

    const [a1, a2] = await Promise.all([
      p1.waitFor((m) => m.type === 'match:assigned', 5000),
      p2.waitFor((m) => m.type === 'match:assigned', 5000),
    ]);
    assert.equal(a1.payload.matchId, a2.payload.matchId);
    assert.equal(a1.payload.combatants.length, 50);
    assert.equal(a1.payload.combatants.filter((c: any) => !c.isBot).length, 2);
    assert.equal(a1.payload.combatants.filter((c: any) => c.isBot).length, 48);

    // Bots must never pollute the real player leaderboard
    const lb = srv.engine.getLeaderboard();
    assert.ok(lb.every((entry) => !entry.uid.startsWith('bot_')));
  } finally {
    p1.close();
    p2.close();
    await srv.close();
  }
});

test('Ranked Indonesia queue transparently discloses AI Bot rules and status without silent bot insertion', async () => {
  const srv = await startTestServer({
    enableBotAutoFill: true,
    botFillDelayMs: 300,
    botFillTargetPlayers: 50,
    maxRoomPlayers: 50,
    preMatchCountdownSec: 3,
    preMatchAllReadySec: 1,
  });

  const c1 = await TestWsClient.connect(srv.url);
  try {
    c1.send('auth:hello', {
      uid: 'ranked_id_1',
      playerCode: 'LS-RK01',
      nickname: 'RankedID',
      level: 15,
      rankPoints: 1200,
      region: 'ID',
      experienceLevel: 'advanced',
      botDifficulty: 'Hard',
      pingMs: 17,
    });
    await c1.waitFor((m) => m.type === 'auth:welcome');

    c1.send('match:find', {
      mode: 'Ranked',
      teamSize: 'Solo',
      region: 'ID',
      experienceLevel: 'advanced',
      botDifficulty: 'Hard',
    });

    const pre = await c1.waitFor((m) => m.type === 'prematch:state', 5000);
    const room = pre.payload as PreMatchLobbyState;
    assert.equal(room.mode, 'Ranked');
    assert.equal(room.region, 'ID');
    assert.equal(room.botsEnabled, true);
    assert.ok(room.rankedRuleNotice && room.rankedRuleNotice.length > 20);
    assert.equal(room.humanCount, 1);
    assert.equal(room.botCount, 49);
    assert.ok(room.players.some((p) => p.isBot && p.botDifficulty === 'Hard'));
  } finally {
    c1.close();
    await srv.close();
  }
});

