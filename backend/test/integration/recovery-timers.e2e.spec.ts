import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import * as request from 'supertest';
import { io, type Socket as ClientSocket } from 'socket.io-client';
import { AppModule } from '../../src/app.module';
import { FixedDiceRoller } from '../../src/game/dice-roller';
import { MATCH_DICE_ROLLER } from '../../src/match/match.service';
import { LogMailerService } from '../../src/mailer/log-mailer.service';
import { REDIS_KEYS } from '../../src/redis/redis-keys';
import { createApp } from './test-app.factory';
import {
  REDIS_URL,
  createScratchDb,
  dropScratchDb,
  migrateScratchDb,
  RateLimitCleaner,
  uniqueUser,
} from './test-helpers';
import {
  insertRecordedEvents,
  nearWinSetup,
  snapshotTokenSteps,
} from './gameplay-helpers';

jest.setTimeout(120000);

/**
 * Recovery + timers socket end-to-end (Phase 5, Stage 6): real
 * PostgreSQL 16 + real Redis 7, real HTTP listen, socket.io-client
 * on /game. The app boots with the seeded config overridden to
 * SHORT values (turn 2 s, grace 3 s, missed-turn limit 3) so the
 * timer/grace paths run in seconds — the values still come from
 * the `game_configurations` row, never from a test-only bypass.
 *
 * Covers: disconnect mid-turn → `player:disconnected` with
 * `graceEndsAt` → reconnect → `match:state` with the same seq +
 * turn → play continues; grace expiry → `player:forfeited` →
 * sole remaining player wins; 3 missed turns → forfeit;
 * voluntary leave mid-match → forfeit; timer expiry → auto-roll
 * + FIRST legal auto-move (engine order) and skip-if-no-legal-move;
 * exactly-once timeout (no duplicate rows); restart
 * restore-or-cancel (stop the server mid-match, restart on the
 * same DB, assert the match is restored with correct state and
 * play continues, and a corrupt-log match is cleanly cancelled);
 * reconnect to a finished match returns the final state;
 * non-member reconnect/state requests are rejected.
 */
describe('recovery + timers socket (real PostgreSQL + real Redis)', () => {
  let dbName: string;
  let databaseUrl: string;
  let app: INestApplication;
  let ds: DataSource;
  let mailer: LogMailerService;
  let cleaner: RateLimitCleaner;
  let redis: Redis;
  let roller: FixedDiceRoller;
  let port: number;
  const clients: ClientSocket[] = [];

  const api = () => request(app.getHttpServer());
  const url = () => `http://127.0.0.1:${port}/game`;
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  /** Boot the app with a deterministic dice roller (test override). */
  async function bootGameApp(
    dbUrl: string,
  ): Promise<{ app: INestApplication; roller: FixedDiceRoller }> {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = dbUrl;
    process.env.REDIS_URL = REDIS_URL;
    process.env.PORT = '3000';
    process.env.RULESET_VERSION = '1.0.0';
    const dice = new FixedDiceRoller([6], { cycle: true });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MATCH_DICE_ROLLER)
      .useValue(dice)
      .compile();
    const testApp = moduleRef.createNestApplication();
    await createApp(testApp);
    await testApp.init();
    return { app: testApp, roller: dice };
  }

  async function listenOn(testApp: INestApplication): Promise<number> {
    await testApp.listen(0);
    return (testApp.getHttpServer().address() as AddressInfo).port;
  }

  function connect(authToken?: string): Promise<{
    client: ClientSocket;
    connected: Promise<{ userId: string; socketId: string }>;
  }> {
    return new Promise((resolve, reject) => {
      const client = io(url(), {
        auth: authToken ? { token: authToken } : {},
        reconnection: false,
        timeout: 5000,
      });
      clients.push(client);
      const connected = once<{ userId: string; socketId: string }>(
        client,
        'connected',
      );
      connected.catch(() => undefined);
      client.once('connect', () => resolve({ client, connected }));
      client.once('connect_error', (err: Error) => reject(err));
    });
  }

  function once<T>(
    client: ClientSocket,
    event: string,
    timeoutMs = 15000,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for '${event}'`)),
        timeoutMs,
      );
      client.once(event, (data: T) => {
        clearTimeout(timer);
        resolve(data);
      });
    });
  }

  /** Events of one type seen within `ms` (for asserting non-delivery). */
  function collectFor<T>(
    client: ClientSocket,
    event: string,
    ms: number,
  ): Promise<T[]> {
    return new Promise((resolve) => {
      const seen: T[] = [];
      const handler = (data: T) => seen.push(data);
      client.on(event, handler);
      setTimeout(() => {
        client.off(event, handler);
        resolve(seen);
      }, ms);
    });
  }

  async function verifiedAccessToken(): Promise<{
    accessToken: string;
    userId: string;
    username: string;
  }> {
    const u = uniqueUser();
    const reg = await api().post('/v1/auth/register').send(u);
    expect(reg.status).toBe(201);
    const msg = mailer.findLatest(u.email, 'verification');
    expect(msg).toBeDefined();
    const ver = await api()
      .post('/v1/auth/verify-email')
      .send({ token: msg!.token });
    expect(ver.status).toBe(200);
    const log = await api()
      .post('/v1/auth/login')
      .send({ identifier: u.email, password: u.password });
    expect(log.status).toBe(200);
    return {
      accessToken: log.body.data.tokens.accessToken as string,
      userId: reg.body.data.user.id as string,
      username: u.username,
    };
  }

  async function createRoom(
    token: string,
    maxPlayers = 2,
  ): Promise<{ id: string; code: string }> {
    const res = await api()
      .post('/v1/rooms')
      .set(auth(token))
      .send({ maxPlayers });
    expect(res.status).toBe(201);
    return {
      id: res.body.data.id as string,
      code: res.body.data.code as string,
    };
  }

  async function joinRoom(socket: ClientSocket, code: string): Promise<void> {
    const updated = once(socket, 'room:updated');
    socket.emit('room:join', { roomCode: code });
    await updated;
  }

  async function setReady(
    socket: ClientSocket,
    watcher: ClientSocket,
    roomId: string,
    ready: boolean,
  ): Promise<void> {
    const updated = once(watcher, 'room:updated');
    socket.emit('room:ready', { roomId, ready });
    await updated;
  }

  async function startMatch(): Promise<{
    matchId: string;
    roomId: string;
    host: { accessToken: string; userId: string; username: string };
    guest: { accessToken: string; userId: string; username: string };
    hostSocket: ClientSocket;
    guestSocket: ClientSocket;
  }> {
    const host = await verifiedAccessToken();
    const guest = await verifiedAccessToken();
    const room = await createRoom(host.accessToken, 2);
    const hostConn = await connect(host.accessToken);
    const guestConn = await connect(guest.accessToken);
    await joinRoom(hostConn.client, room.code);
    await joinRoom(guestConn.client, room.code);
    await setReady(guestConn.client, hostConn.client, room.id, true);
    await setReady(hostConn.client, guestConn.client, room.id, true);
    const hostStarted = once<{
      matchId: string;
      roomId: string;
      seats: Array<{ userId: string; seat: number; colour: string }>;
    }>(hostConn.client, 'match:started');
    const guestStarted = once<{ matchId: string }>(
      guestConn.client,
      'match:started',
    );
    hostConn.client.emit('match:start', { roomId: room.id });
    const started = await hostStarted;
    await guestStarted;
    return {
      matchId: started.matchId,
      roomId: room.id,
      host,
      guest,
      hostSocket: hostConn.client,
      guestSocket: guestConn.client,
    };
  }

  /** Three players, one room, match started (for forfeit-quiet tests). */
  async function startMatch3(): Promise<{
    matchId: string;
    roomId: string;
    host: { accessToken: string; userId: string; username: string };
    guest: { accessToken: string; userId: string; username: string };
    third: { accessToken: string; userId: string; username: string };
    hostSocket: ClientSocket;
    guestSocket: ClientSocket;
    thirdSocket: ClientSocket;
  }> {
    const host = await verifiedAccessToken();
    const guest = await verifiedAccessToken();
    const third = await verifiedAccessToken();
    const room = await createRoom(host.accessToken, 3);
    const hostConn = await connect(host.accessToken);
    const guestConn = await connect(guest.accessToken);
    const thirdConn = await connect(third.accessToken);
    await joinRoom(hostConn.client, room.code);
    await joinRoom(guestConn.client, room.code);
    await joinRoom(thirdConn.client, room.code);
    await setReady(guestConn.client, hostConn.client, room.id, true);
    await setReady(thirdConn.client, hostConn.client, room.id, true);
    await setReady(hostConn.client, guestConn.client, room.id, true);
    const hostStarted = once<{
      matchId: string;
      roomId: string;
      seats: Array<{ userId: string; seat: number; colour: string }>;
    }>(hostConn.client, 'match:started');
    const guestStarted = once<{ matchId: string }>(
      guestConn.client,
      'match:started',
    );
    const thirdStarted = once<{ matchId: string }>(
      thirdConn.client,
      'match:started',
    );
    hostConn.client.emit('match:start', { roomId: room.id });
    const started = await hostStarted;
    await guestStarted;
    await thirdStarted;
    return {
      matchId: started.matchId,
      roomId: room.id,
      host,
      guest,
      third,
      hostSocket: hostConn.client,
      guestSocket: guestConn.client,
      thirdSocket: thirdConn.client,
    };
  }

  /** Short Stage 6 timings for this spec (still config-driven). */
  async function setShortConfig(
    turn = 2,
    grace = 3,
    missed = 3,
  ): Promise<void> {
    await ds.query(
      `UPDATE "game_configurations"
          SET "turn_timer_seconds" = $1, "grace_period_seconds" = $2,
              "missed_turn_limit" = $3
        WHERE "version" = '1.0.0'`,
      [turn, grace, missed],
    );
  }

  async function countEvents(matchId: string, type?: string): Promise<number> {
    const rows = await ds.query(
      `SELECT COUNT(*) AS "n" FROM "move_events" WHERE "match_id" = $1` +
        (type ? ` AND "type" = $2` : ''),
      type ? [matchId, type] : [matchId],
    );
    return Number(rows[0].n);
  }

  async function matchStatus(
    matchId: string,
  ): Promise<{ status: string; winnerId: string | null }> {
    const rows = await ds.query(
      `SELECT "status", "winner_id" AS "winnerId" FROM "matches" WHERE "id" = $1`,
      [matchId],
    );
    return rows[0];
  }

  beforeAll(async () => {
    ({ name: dbName, url: databaseUrl } = await createScratchDb());
    await migrateScratchDb(databaseUrl);
    ({ app, roller } = await bootGameApp(databaseUrl));
    port = await listenOn(app);
    ds = app.get(DataSource);
    mailer = app.get(LogMailerService);
    cleaner = new RateLimitCleaner();
    redis = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 3,
    });
  }, 120000);

  afterAll(async () => {
    for (const client of clients) {
      try {
        client.disconnect();
      } catch {
        // Already gone.
      }
    }
    if (redis) redis.disconnect();
    if (cleaner) await cleaner.clear();
    if (cleaner) await cleaner.quit();
    if (app) await app.close();
    if (dbName) await dropScratchDb(dbName);
  });

  beforeEach(async () => {
    await cleaner.clear();
    mailer.clear();
    await redis.del(REDIS_KEYS.matchmakingQueue);
    await setShortConfig();
  });

  afterEach(() => {
    for (const client of clients.splice(0)) {
      try {
        client.disconnect();
      } catch {
        // Already gone.
      }
    }
  });

  it('disconnect mid-turn → player:disconnected → reconnect → same state → play continues', async () => {
    // A 5 s turn here: the disconnect/reconnect round-trip must
    // finish before the timer fires, or the auto-play moves first.
    await setShortConfig(5, 3, 3);
    const { matchId, host, guest, hostSocket, guestSocket } =
      await startMatch();
    roller.reseed([6]);
    // Baseline: the match is at seq 1, host to move.
    const before = await api()
      .get(`/v1/matches/${matchId}/state`)
      .set(auth(host.accessToken));
    expect(before.status).toBe(200);
    expect(before.body.data.seq).toBe(1);
    expect(before.body.data.turn.playerId).toBe(host.userId);
    expect(before.body.data.turn.turnEndsAt).not.toBeNull();
    // Host drops mid-turn; the guest hears it with a grace deadline.
    const guestSeesDisconnect = once<{
      matchId: string;
      playerId: string;
      graceEndsAt: string;
      seq: number;
    }>(guestSocket, 'player:disconnected');
    hostSocket.disconnect();
    const disconnected = await guestSeesDisconnect;
    expect(disconnected.matchId).toBe(matchId);
    expect(disconnected.playerId).toBe(host.userId);
    expect(Date.parse(disconnected.graceEndsAt)).toBeGreaterThan(Date.now());
    expect(disconnected.seq).toBe(1);
    // Host reconnects on a fresh socket; the guest hears it, and
    // the host gets the persisted state — same seq, same turn.
    const guestSeesReconnect = once<{
      matchId: string;
      playerId: string;
    }>(guestSocket, 'player:reconnected');
    const hostReconnected = await connect(host.accessToken);
    await guestSeesReconnect;
    const state = once<{
      matchId: string;
      seq: number;
      snapshot: { currentPlayerIndex: number; phase: string };
      turn: { playerId: string; turnEndsAt: string };
    }>(hostReconnected.client, 'match:state');
    hostReconnected.client.emit('state:request', { matchId, lastSeq: 1 });
    const snapshot = await state;
    expect(snapshot.matchId).toBe(matchId);
    expect(snapshot.seq).toBe(1);
    expect(snapshot.snapshot.currentPlayerIndex).toBe(0);
    expect(snapshot.snapshot.phase).toBe('awaitingRoll');
    expect(snapshot.turn.playerId).toBe(host.userId);
    expect(Date.parse(snapshot.turn.turnEndsAt)).toBeGreaterThan(Date.now());
    // Play continues from the reconnected socket.
    const hostRolled = once<{ value: number; seq: number }>(
      hostReconnected.client,
      'dice:rolled',
    );
    const guestRolled = once<{ value: number; seq: number }>(
      guestSocket,
      'dice:rolled',
    );
    hostReconnected.client.emit('dice:roll', {
      matchId,
      requestId: randomUUID(),
    });
    expect((await hostRolled).value).toBe(6);
    expect((await guestRolled).value).toBe(6);
    // The guest never saw a forfeit.
    expect(await collectFor(guestSocket, 'player:forfeited', 500)).toHaveLength(
      0,
    );
    void guest;
  });

  it('grace expiry forfeits; the sole remaining player wins', async () => {
    const { matchId, host, guest, hostSocket, guestSocket } =
      await startMatch();
    roller.reseed([2]);
    const guestSeesDisconnect = once<{ playerId: string }>(
      guestSocket,
      'player:disconnected',
    );
    hostSocket.disconnect();
    expect((await guestSeesDisconnect).playerId).toBe(host.userId);
    // Grace is 3 s; the host's 2 s turn times out first (one miss),
    // then the grace sweep forfeits — either order ends the same.
    const forfeited = once<{ matchId: string; playerId: string }>(
      guestSocket,
      'player:forfeited',
    );
    const ended = once<{ matchId: string; winnerId: string }>(
      guestSocket,
      'match:ended',
    );
    expect((await forfeited).playerId).toBe(host.userId);
    const end = await ended;
    expect(end.matchId).toBe(matchId);
    expect(end.winnerId).toBe(guest.userId);
    expect((await matchStatus(matchId)).status).toBe('completed');
    const rows = await ds.query(
      `SELECT "result" FROM "match_players" WHERE "match_id" = $1 AND "user_id" = $2`,
      [matchId, host.userId],
    );
    expect(rows[0].result).toBe('forfeit');
  });

  it('3 missed turns forfeit the player (both idle)', async () => {
    const { matchId, host, guest, guestSocket } = await startMatch();
    roller.reseed([2]); // never a legal move while all tokens yarded
    const forfeits: Array<{ playerId: string }> = [];
    guestSocket.on('player:forfeited', (data) =>
      forfeits.push(data as { playerId: string }),
    );
    const ended = once<{ winnerId: string }>(guestSocket, 'match:ended');
    // Host misses at ~2 s, guest at ~4 s, host ~6 s, guest ~8 s,
    // host's 3rd miss at ~10 s → forfeit, guest wins.
    const end = await ended;
    expect(end.winnerId).toBe(guest.userId);
    expect(forfeits.map((f) => f.playerId)).toEqual([host.userId]);
    const rows = await ds.query(
      `SELECT "user_id" AS "userId", "missed_turns" AS "missedTurns", "result"
         FROM "match_players" WHERE "match_id" = $1 ORDER BY "seat"`,
      [matchId],
    );
    expect(rows[0]).toEqual(
      expect.objectContaining({
        userId: host.userId,
        missedTurns: 3,
        result: 'forfeit',
      }),
    );
    expect(rows[1]).toEqual(
      expect.objectContaining({
        userId: guest.userId,
        missedTurns: 2,
        result: 'win',
      }),
    );
  });

  it('voluntary leave mid-match forfeits the leaver', async () => {
    const { matchId, roomId, host, guest, hostSocket, guestSocket } =
      await startMatch();
    const forfeited = once<{ playerId: string }>(
      guestSocket,
      'player:forfeited',
    );
    const ended = once<{ winnerId: string }>(guestSocket, 'match:ended');
    hostSocket.emit('room:leave', { roomId });
    expect((await forfeited).playerId).toBe(host.userId);
    expect((await ended).winnerId).toBe(guest.userId);
    expect((await matchStatus(matchId)).winnerId).toBe(guest.userId);
    void guest;
  });

  it('F3: grace-expiry forfeit goes quiet after its one player:forfeited', async () => {
    // Long turn (5 s), short grace (3 s): the grace fires first,
    // so the forfeit lands while it is still the host's turn.
    await setShortConfig(5, 3, 3);
    const { matchId, host, guest, hostSocket, guestSocket, thirdSocket } =
      await startMatch3();
    roller.reseed([2]);
    const guestSeesDisconnect = once<{ playerId: string }>(
      guestSocket,
      'player:disconnected',
    );
    hostSocket.disconnect();
    expect((await guestSeesDisconnect).playerId).toBe(host.userId);
    const forfeited = once<{ matchId: string; playerId: string }>(
      guestSocket,
      'player:forfeited',
    );
    expect((await forfeited).playerId).toBe(host.userId);
    // The host reconnects on a fresh socket AFTER the forfeit.
    const fresh = await connect(host.accessToken);
    const rejected = once<{ code: string }>(fresh.client, 'action:rejected');
    fresh.client.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await rejected).code).toBe('INVALID_STATE');
    // The guest's turn now: the guest rolls, the third hears it,
    // the forfeited host's fresh socket hears nothing.
    const freshQuiet = collectFor(fresh.client, 'dice:rolled', 1500);
    const guestRolled = once<{ value: number; seq: number }>(
      guestSocket,
      'dice:rolled',
    );
    const thirdRolled = once<{ value: number; seq: number }>(
      thirdSocket,
      'dice:rolled',
    );
    guestSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await guestRolled).value).toBe(2);
    expect((await thirdRolled).value).toBe(2);
    expect(await freshQuiet).toHaveLength(0);
    // The forfeited player can still read state (read-only).
    const state = once<{ seq: number }>(fresh.client, 'match:state');
    fresh.client.emit('state:request', { matchId, lastSeq: 0 });
    expect((await state).seq).toBeGreaterThan(1);
    void guest;
  });

  it('F3: missed-turns forfeit goes quiet; the survivors keep playing', async () => {
    // 3 s turns, all idle with rolls of 2 (never a legal move):
    // timeouts rotate A,B,C — the host (seat 0) reaches its 3rd
    // miss at ~21 s and forfeits; the turn passes to the guest.
    await setShortConfig(3, 60, 3);
    const { matchId, host, guest, hostSocket, guestSocket, thirdSocket } =
      await startMatch3();
    roller.reseed([2]);
    const hostForfeits: Array<{ playerId: string }> = [];
    hostSocket.on('player:forfeited', (data) =>
      hostForfeits.push(data as { playerId: string }),
    );
    const guestSeesForfeit = once<{ playerId: string }>(
      guestSocket,
      'player:forfeited',
      30000,
    );
    expect((await guestSeesForfeit).playerId).toBe(host.userId);
    expect(hostForfeits.map((f) => f.playerId)).toEqual([host.userId]);
    // The guest's turn now: the guest rolls, the third hears it,
    // the forfeited host's (still live) socket hears nothing — and
    // no second forfeit event arrives for the host either.
    const hostQuiet = collectFor(hostSocket, 'dice:rolled', 1500);
    const hostForfeitQuiet = collectFor(hostSocket, 'player:forfeited', 1500);
    const guestRolled = once<{ value: number; seq: number }>(
      guestSocket,
      'dice:rolled',
    );
    const thirdRolled = once<{ value: number; seq: number }>(
      thirdSocket,
      'dice:rolled',
    );
    guestSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await guestRolled).value).toBe(2);
    expect((await thirdRolled).value).toBe(2);
    expect(await hostQuiet).toHaveLength(0);
    expect(await hostForfeitQuiet).toHaveLength(0);
    expect(hostForfeits).toHaveLength(1);
    expect((await matchStatus(matchId)).status).toBe('in_progress');
    void guest;
  });

  it('F3: voluntary mid-match leave goes quiet on both of the leaver’s sockets', async () => {
    const { matchId, roomId, guest, hostSocket, guestSocket, thirdSocket } =
      await startMatch3();
    roller.reseed([2]);
    // The leaver opens a second socket and joins the match room
    // with an acting intent (dice:roll subscribes the socket even
    // though the roll itself is rejected — it is not the leaver's
    // turn; state:request is read-only and does not subscribe).
    const guestSecond = await connect(guest.accessToken);
    const joinRejected = once<{ code: string }>(
      guestSecond.client,
      'action:rejected',
    );
    guestSecond.client.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await joinRejected).code).toBe('NOT_YOUR_TURN');
    // The leaver leaves from the first socket: both sockets hear
    // player:forfeited exactly once — and nothing after it.
    const firstForfeited = once<{ playerId: string }>(
      guestSocket,
      'player:forfeited',
    );
    const secondForfeited = once<{ playerId: string }>(
      guestSecond.client,
      'player:forfeited',
    );
    guestSocket.emit('room:leave', { roomId });
    expect((await firstForfeited).playerId).toBe(guest.userId);
    expect((await secondForfeited).playerId).toBe(guest.userId);
    const firstQuiet = collectFor(guestSocket, 'dice:rolled', 1500);
    const secondQuiet = collectFor(guestSecond.client, 'dice:rolled', 1500);
    const firstTurnQuiet = collectFor(guestSocket, 'turn:changed', 1500);
    const secondTurnQuiet = collectFor(
      guestSecond.client,
      'turn:changed',
      1500,
    );
    // The host's turn: the host rolls, the third hears it.
    const hostRolled = once<{ value: number; seq: number }>(
      hostSocket,
      'dice:rolled',
    );
    const thirdRolled = once<{ value: number; seq: number }>(
      thirdSocket,
      'dice:rolled',
    );
    hostSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await hostRolled).value).toBe(2);
    expect((await thirdRolled).value).toBe(2);
    expect(await firstQuiet).toHaveLength(0);
    expect(await secondQuiet).toHaveLength(0);
    expect(await firstTurnQuiet).toHaveLength(0);
    expect(await secondTurnQuiet).toHaveLength(0);
    // The survivors' match continues.
    expect((await matchStatus(matchId)).status).toBe('in_progress');
    void guest;
  });

  it('F3: a forfeited reconnect does not re-subscribe', async () => {
    const { matchId, roomId, guest, hostSocket, guestSocket, thirdSocket } =
      await startMatch3();
    roller.reseed([2]);
    const forfeited = once<{ playerId: string }>(
      guestSocket,
      'player:forfeited',
    );
    guestSocket.emit('room:leave', { roomId });
    expect((await forfeited).playerId).toBe(guest.userId);
    // Fresh socket, same account: any game intent is rejected and
    // the socket never joins the room.
    const fresh = await connect(guest.accessToken);
    const rejected = once<{ code: string }>(fresh.client, 'action:rejected');
    fresh.client.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await rejected).code).toBe('INVALID_STATE');
    // The host rolls next: the survivors hear it, the fresh socket
    // hears nothing (and no state:request was needed to learn it).
    const freshQuiet = collectFor(fresh.client, 'dice:rolled', 1500);
    const hostRolled = once<{ value: number; seq: number }>(
      hostSocket,
      'dice:rolled',
    );
    const thirdRolled = once<{ value: number; seq: number }>(
      thirdSocket,
      'dice:rolled',
    );
    hostSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await hostRolled).value).toBe(2);
    expect((await thirdRolled).value).toBe(2);
    expect(await freshQuiet).toHaveLength(0);
    void guest;
  });

  it('timer expiry auto-rolls and auto-moves the FIRST legal move', async () => {
    const { matchId, host, guestSocket } = await startMatch();
    roller.reseed([6]);
    const guestRolled = once<{ value: number; seq: number }>(
      guestSocket,
      'dice:rolled',
    );
    const guestMoved = once<{
      tokenId: string;
      landing: { kind: string; index: number };
      seq: number;
      turn: { playerId: string; turnEndsAt: string };
    }>(guestSocket, 'token:moved');
    const rolled = await guestRolled;
    expect(rolled.value).toBe(6);
    expect(rolled.seq).toBe(2);
    const moved = await guestMoved;
    // First legal move in engine order: token 0 releases.
    expect(moved.tokenId).toBe('0:0');
    expect(moved.landing).toEqual({ kind: 'track', index: 0 });
    expect(moved.seq).toBe(3);
    expect(moved.turn.playerId).toBe(host.userId); // extra turn
    expect(Date.parse(moved.turn.turnEndsAt)).toBeGreaterThan(Date.now());
    const state = await api()
      .get(`/v1/matches/${matchId}/state`)
      .set(auth(host.accessToken));
    expect(
      snapshotTokenSteps(
        state.body.data.snapshot as Record<string, unknown>,
        0,
        0,
      ),
    ).toBe(1);
  });

  it('F1: move-only timeout writes the next seq (no gap) and play continues', async () => {
    const { matchId, host, guest, hostSocket, guestSocket } =
      await startMatch();
    roller.reseed([6]);
    // Host rolls 6 manually (seq 2, awaitingMove).
    const hostRolled = once<{ value: number; seq: number }>(
      hostSocket,
      'dice:rolled',
    );
    hostSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await hostRolled).seq).toBe(2);
    // The 2 s turn times out: the auto-move must land at seq 3 —
    // the very next seq, so the guest sees no gap to recover from.
    const guestMoved = once<{ tokenId: string; seq: number }>(
      guestSocket,
      'token:moved',
    );
    const moved = await guestMoved;
    expect(moved.tokenId).toBe('0:0');
    expect(moved.seq).toBe(3);
    const state = await api()
      .get(`/v1/matches/${matchId}/state`)
      .set(auth(host.accessToken));
    expect(state.body.data.seq).toBe(3);
    // Play continues from the extra turn with contiguous seqs.
    // (The released token is on the board, so a roll of 2 IS
    // movable — the host moves it and the turn then passes.)
    roller.reseed([2]);
    const guestRolled = once<{ value: number; seq: number }>(
      guestSocket,
      'dice:rolled',
    );
    hostSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await guestRolled).seq).toBe(4);
    const guestMoved2 = once<{ tokenId: string; seq: number }>(
      guestSocket,
      'token:moved',
    );
    const guestTurn = once<{ playerId: string; seq: number }>(
      guestSocket,
      'turn:changed',
    );
    hostSocket.emit('token:move', {
      matchId,
      tokenId: '0:0',
      requestId: randomUUID(),
    });
    expect((await guestMoved2).seq).toBe(5);
    expect((await guestTurn).playerId).toBe(guest.userId);
    const events = await api()
      .get(`/v1/matches/${matchId}/events?fromSeq=1&limit=10`)
      .set(auth(host.accessToken));
    expect(
      (events.body.data.events as Array<{ seq: number }>).map((e) => e.seq),
    ).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('timer expiry with no legal move skips the turn, exactly once', async () => {
    const { matchId, host, guest, hostSocket, guestSocket } =
      await startMatch();
    roller.reseed([2]);
    const guestRolled = once<{ value: number; seq: number }>(
      guestSocket,
      'dice:rolled',
    );
    const guestTurn = once<{
      playerId: string;
      turnEndsAt: string;
      seq: number;
    }>(guestSocket, 'turn:changed');
    const noMoves = collectFor(guestSocket, 'token:moved', 6000);
    expect((await guestRolled).value).toBe(2);
    const turned = await guestTurn;
    expect(turned.playerId).toBe(guest.userId);
    expect(Date.parse(turned.turnEndsAt)).toBeGreaterThan(Date.now());
    // The guest's own 2 s turn also times out: exactly one more
    // roll (seq 4), still no moves — no duplicate timeout rows.
    const hostTurn = once<{ playerId: string }>(hostSocket, 'turn:changed');
    expect((await hostTurn).playerId).toBe(host.userId);
    expect(await noMoves).toHaveLength(0);
    expect(await countEvents(matchId, 'dice_rolled')).toBe(2);
    expect(await countEvents(matchId, 'token_moved')).toBe(0);
    void guest;
  });

  it('reconnect to a finished match returns the final state; non-members are rejected', async () => {
    const { matchId, host, guest, hostSocket, guestSocket } =
      await startMatch();
    const setup = nearWinSetup([
      { userId: host.userId, seat: 0, colour: 'red', name: host.username },
      { userId: guest.userId, seat: 1, colour: 'green', name: guest.username },
    ]);
    await insertRecordedEvents(ds, matchId, setup.events);
    const finalState = setup.finalState as {
      players: Array<{ tokens: Array<{ stepsTaken: number }> }>;
    };
    const winningToken = finalState.players[0].tokens.findIndex(
      (t) => t.stepsTaken === 55,
    );
    expect(winningToken).toBeGreaterThanOrEqual(0);
    roller.reseed([1]);
    const ended = once<{ winnerId: string; seq: number }>(
      hostSocket,
      'match:ended',
    );
    hostSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    await once(hostSocket, 'dice:rolled');
    hostSocket.emit('token:move', {
      matchId,
      tokenId: `0:${winningToken}`,
      requestId: randomUUID(),
    });
    const end = await ended;
    expect(end.winnerId).toBe(host.userId);
    // Reconnect (fresh socket) to the finished match: final state.
    const fresh = await connect(host.accessToken);
    const state = once<{
      matchId: string;
      seq: number;
      snapshot: { phase: string; winnerIndex: number };
      turn: { playerId: string | null; turnEndsAt: string | null };
    }>(fresh.client, 'match:state');
    fresh.client.emit('state:request', { matchId, lastSeq: end.seq });
    const snapshot = await state;
    expect(snapshot.seq).toBe(end.seq);
    expect(snapshot.snapshot.phase).toBe('finished');
    expect(snapshot.snapshot.winnerIndex).toBe(0);
    expect(snapshot.turn.playerId).toBeNull();
    expect(snapshot.turn.turnEndsAt).toBeNull();
    const rest = await api()
      .get(`/v1/matches/${matchId}`)
      .set(auth(host.accessToken));
    expect(rest.status).toBe(200);
    expect(rest.body.data.status).toBe('completed');
    expect(rest.body.data.winnerId).toBe(host.userId);
    // A non-member cannot read state over either transport.
    const stranger = await verifiedAccessToken();
    const strangerSocket = (await connect(stranger.accessToken)).client;
    const rejected = once<{ code: string }>(strangerSocket, 'action:rejected');
    strangerSocket.emit('state:request', { matchId, lastSeq: 0 });
    expect((await rejected).code).toBe('NOT_MATCH_PLAYER');
    const restDenied = await api()
      .get(`/v1/matches/${matchId}/state`)
      .set(auth(stranger.accessToken));
    expect(restDenied.status).toBe(403);
    expect(restDenied.body.error.code).toBe('NOT_MATCH_PLAYER');
    void guestSocket;
  });

  it('restart restores an in-progress match and cancels a corrupt one', async () => {
    // Long timers here so no auto-play fires across the restart.
    await setShortConfig(30, 60, 3);
    const { matchId, host, guest, hostSocket, guestSocket } =
      await startMatch();
    roller.reseed([6]);
    const rolled = once<{ value: number }>(hostSocket, 'dice:rolled');
    hostSocket.emit('dice:roll', { matchId, requestId: randomUUID() });
    expect((await rolled).value).toBe(6);
    const moved = once<{ tokenId: string }>(hostSocket, 'token:moved');
    hostSocket.emit('token:move', {
      matchId,
      tokenId: '0:0',
      requestId: randomUUID(),
    });
    expect((await moved).tokenId).toBe('0:0');
    const before = await api()
      .get(`/v1/matches/${matchId}/state`)
      .set(auth(host.accessToken));
    expect(before.body.data.seq).toBe(3);
    expect(
      snapshotTokenSteps(
        before.body.data.snapshot as Record<string, unknown>,
        0,
        0,
      ),
    ).toBe(1);
    // A second match whose log is corrupt (bad dice value).
    const bad = await startMatch();
    await ds.query(
      `INSERT INTO "move_events"
         ("match_id", "seq_no", "actor_id", "type", "payload", "request_id")
       VALUES ($1, 2, NULL, 'dice_rolled', '{"value": 99}'::jsonb, NULL)`,
      [bad.matchId],
    );
    // Stop the server mid-match, then restart on the same DB.
    for (const client of clients.splice(0)) {
      try {
        client.disconnect();
      } catch {
        // Already gone.
      }
    }
    await app.close();
    ({ app, roller } = await bootGameApp(databaseUrl));
    port = await listenOn(app);
    ds = app.get(DataSource);
    mailer = app.get(LogMailerService);
    await setShortConfig(30, 60, 3);
    // The good match is restored with the same state; the corrupt
    // one is cleanly cancelled, never resumed corrupted.
    const after = await api()
      .get(`/v1/matches/${matchId}/state`)
      .set(auth(host.accessToken));
    expect(after.status).toBe(200);
    expect(after.body.data.seq).toBe(3);
    expect(
      snapshotTokenSteps(
        after.body.data.snapshot as Record<string, unknown>,
        0,
        0,
      ),
    ).toBe(1);
    expect(after.body.data.turn.playerId).toBe(host.userId);
    const badStatus = await matchStatus(bad.matchId);
    expect(badStatus.status).toBe('cancelled');
    // Play continues on the restored match (reconnect + roll).
    roller.reseed([6]);
    const hostConn = (await connect(host.accessToken)).client;
    const guestConn = (await connect(guest.accessToken)).client;
    const state = once<{ seq: number }>(hostConn, 'match:state');
    hostConn.emit('state:request', { matchId, lastSeq: 3 });
    expect((await state).seq).toBe(3);
    // The guest's fresh socket must resubscribe too (state:request
    // joins it to the match room) before it can hear broadcasts.
    const guestState = once<{ seq: number }>(guestConn, 'match:state');
    guestConn.emit('state:request', { matchId, lastSeq: 3 });
    expect((await guestState).seq).toBe(3);
    // The host rolls: its own dice:roll subscribes its socket, so
    // it hears the roll. The guest's fresh socket does NOT hear it
    // — state:request is read-only and no longer joins (F3) — so
    // the guest observes the new seq through a fresh snapshot.
    const hostRolled = once<{ value: number; seq: number }>(
      hostConn,
      'dice:rolled',
    );
    hostConn.emit('dice:roll', { matchId, requestId: randomUUID() });
    const roll = await hostRolled;
    expect(roll.value).toBe(6);
    expect(roll.seq).toBe(4);
    const guestState2 = once<{ seq: number }>(guestConn, 'match:state');
    guestConn.emit('state:request', { matchId, lastSeq: 4 });
    expect((await guestState2).seq).toBe(4);
    void guestSocket;
  });
});
