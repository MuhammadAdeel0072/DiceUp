import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import * as request from 'supertest';
import { io, type Socket as ClientSocket } from 'socket.io-client';
import { LogMailerService } from '../../src/mailer/log-mailer.service';
import { RoomBroadcaster } from '../../src/rooms/room-broadcaster';
import {
  REDIS_URL,
  bootTestApp,
  createScratchDb,
  dropScratchDb,
  migrateScratchDb,
  RateLimitCleaner,
  uniqueUser,
} from './test-helpers';

/**
 * Dead-Redis gameplay (Stage 5, assessment risk 5) — extends the
 * Stage 4 redis-down spec with real game traffic.
 *
 * A match is started on the live-Redis app; a second app boots
 * against the SAME scratch database with a dead Redis URL. The
 * dead-Redis node must:
 * - keep an in-progress match going (dice:roll applies, checkpoints
 *   in PostgreSQL, and reaches the members' local sockets — the
 *   broadcast gate delivers locally instead of queueing an
 *   unbounded adapter publish, and the dropped remote fan-out is
 *   counted);
 * - refuse NEW matches with MATCH_UNAVAILABLE;
 * - keep serving REST reads from PostgreSQL.
 *
 * Tokens are minted on the live app (register/verify/login need
 * Redis, so they cannot run on the dead node) and reused on the
 * dead node — both apps share the database and the JWT keys.
 */
describe('dead-Redis gameplay (real PostgreSQL, Redis down)', () => {
  let dbName: string;
  let databaseUrl: string;
  let liveApp: INestApplication;
  let deadApp: INestApplication;
  let ds: DataSource;
  let mailer: LogMailerService;
  let cleaner: RateLimitCleaner;
  let livePort: number;
  let deadPort: number;
  const clients: ClientSocket[] = [];

  let host: { accessToken: string; userId: string };
  let guest: { accessToken: string; userId: string };
  let matchId: string;
  let room2Id: string;
  let host2: { accessToken: string; userId: string };
  let guest2: { accessToken: string; userId: string };

  const liveApi = () => request(liveApp.getHttpServer());
  const deadApi = () => request(deadApp.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  function connect(
    port: number,
    authToken: string,
  ): Promise<{ client: ClientSocket; connected: Promise<unknown> }> {
    return new Promise((resolve, reject) => {
      const client = io(`http://127.0.0.1:${port}/game`, {
        auth: { token: authToken },
        reconnection: false,
        // Handshakes on the dead node also wait out Redis retries.
        timeout: 30000,
      });
      clients.push(client);
      const connected = once(client, 'connected');
      connected.catch(() => undefined);
      client.once('connect', () => resolve({ client, connected }));
      client.once('connect_error', (err: Error) => reject(err));
    });
  }

  function once<T>(
    client: ClientSocket,
    event: string,
    // Dead-Redis operations are slow: each RedisService command
    // waits out up to 3 reconnect cycles at the 2 s backoff cap
    // (~6 s per command once backoff saturates), so a roll on the
    // dead node takes ~15 s end to end. The behaviour is what this
    // spec proves; the latency is a measured property of the Phase 4
    // retry policy (see the final report).
    timeoutMs = 45000,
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

  async function verifiedAccessToken(
    api: () => ReturnType<typeof request>,
  ): Promise<{ accessToken: string; userId: string }> {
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
    };
  }

  beforeAll(async () => {
    ({ name: dbName, url: databaseUrl } = await createScratchDb());
    await migrateScratchDb(databaseUrl);
    liveApp = await bootTestApp(databaseUrl);
    await liveApp.listen(0);
    livePort = (liveApp.getHttpServer().address() as AddressInfo).port;
    ds = liveApp.get(DataSource);
    mailer = liveApp.get(LogMailerService);
    cleaner = new RateLimitCleaner();
    // Clear any counters left by an earlier spec file (notably the
    // gameplay spec's L-02 flood: 120 connections/min per IP) before
    // this file's own sockets connect.
    await cleaner.clear();

    host = await verifiedAccessToken(liveApi);
    guest = await verifiedAccessToken(liveApi);
    const room = await liveApi()
      .post('/v1/rooms')
      .set(auth(host.accessToken))
      .send({ maxPlayers: 2 });
    expect(room.status).toBe(201);
    await liveApi()
      .post('/v1/rooms/join')
      .set(auth(guest.accessToken))
      .send({ code: room.body.data.code as string });
    const hostConn = await connect(livePort, host.accessToken);
    const guestConn = await connect(livePort, guest.accessToken);
    const join = async (client: ClientSocket, code: string) => {
      const updated = once(client, 'room:updated');
      client.emit('room:join', { roomCode: code });
      await updated;
    };
    await join(hostConn.client, room.body.data.code as string);
    await join(guestConn.client, room.body.data.code as string);
    const ready = async (
      client: ClientSocket,
      watcher: ClientSocket,
      roomId: string,
    ) => {
      const updated = once(watcher, 'room:updated');
      client.emit('room:ready', { roomId, ready: true });
      await updated;
    };
    await ready(guestConn.client, hostConn.client, room.body.data.id as string);
    await ready(hostConn.client, guestConn.client, room.body.data.id as string);
    const started = once<{ matchId: string }>(hostConn.client, 'match:started');
    hostConn.client.emit('match:start', { roomId: room.body.data.id });
    matchId = (await started).matchId;

    // A second room, ready but NOT started — the dead node must
    // refuse to start it.
    host2 = await verifiedAccessToken(liveApi);
    guest2 = await verifiedAccessToken(liveApi);
    const room2 = await liveApi()
      .post('/v1/rooms')
      .set(auth(host2.accessToken))
      .send({ maxPlayers: 2 });
    expect(room2.status).toBe(201);
    room2Id = room2.body.data.id as string;
    await liveApi()
      .post('/v1/rooms/join')
      .set(auth(guest2.accessToken))
      .send({ code: room2.body.data.code as string });

    deadApp = await bootTestApp(databaseUrl, {
      redisUrl: 'redis://127.0.0.1:6399',
    });
    await deadApp.listen(0);
    deadPort = (deadApp.getHttpServer().address() as AddressInfo).port;
  }, 180000);

  afterAll(async () => {
    for (const client of clients) {
      try {
        client.disconnect();
      } catch {
        // Already gone.
      }
    }
    if (cleaner) await cleaner.quit();
    if (deadApp) await deadApp.close();
    // bootTestApp overwrote process.env.REDIS_URL with the dead URL;
    // restore the shared default so later spec files boot against
    // the real Redis.
    process.env.REDIS_URL = REDIS_URL;
    if (liveApp) await liveApp.close();
    if (dbName) await dropScratchDb(dbName);
  }, 120000);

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

  it('boots degraded: liveness answers, readiness reports redis down', async () => {
    const live = await deadApi().get('/v1/health');
    expect(live.status).toBe(200);
    const ready = await deadApi().get('/v1/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.error.data.redis).toBe('down');
    expect(ready.body.error.data.database).toBe('up');
  });

  it('an in-progress match continues: the roll applies, checkpoints, and reaches local sockets', async () => {
    const hostConn = await connect(deadPort, host.accessToken);
    const guestConn = await connect(deadPort, guest.accessToken);
    const broadcaster = deadApp.get(RoomBroadcaster);
    const droppedBefore = broadcaster.getDroppedRemoteBroadcasts();
    const t0 = Date.now();
    const hostRolled = once<{
      matchId: string;
      playerId: string;
      value: number;
      seq: number;
    }>(hostConn.client, 'dice:rolled');
    const guestRolled = once<{
      matchId: string;
      playerId: string;
      value: number;
      seq: number;
    }>(guestConn.client, 'dice:rolled');
    hostConn.client.emit('dice:roll', {
      matchId,
      requestId: randomUUID(),
    });
    const hostSeen = await hostRolled;
    const guestSeen = await guestRolled;
    // Record the dead-node roll latency (see the `once` comment):
    // it is slow, but it completes, checkpoints, and delivers.
    const rollMs = Date.now() - t0;
    expect(rollMs).toBeLessThan(45000);
    expect(hostSeen).toEqual(guestSeen);
    expect(hostSeen.matchId).toBe(matchId);
    expect(hostSeen.playerId).toBe(host.userId);
    expect(hostSeen.value).toBeGreaterThanOrEqual(1);
    expect(hostSeen.value).toBeLessThanOrEqual(6);
    expect(hostSeen.seq).toBe(2);
    // The transition checkpointed in PostgreSQL (not just in memory).
    const rows = await ds.query(
      `SELECT "type", "payload" FROM "move_events" WHERE "match_id" = $1 AND "seq_no" = 2`,
      [matchId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('dice_rolled');
    expect((rows[0].payload as { value: number }).value).toBe(hostSeen.value);
    // The broadcast gate delivered locally and counted the dropped
    // remote fan-out instead of queueing an unbounded publish.
    expect(broadcaster.getDroppedRemoteBroadcasts()).toBeGreaterThan(
      droppedBefore,
    );
    // A snapshot still serves from PostgreSQL on the dead node.
    const state = once<{ seq: number }>(guestConn.client, 'match:state');
    guestConn.client.emit('state:request', { matchId, lastSeq: 0 });
    expect((await state).seq).toBeGreaterThanOrEqual(2);
  });

  it('new matches are refused while Redis is down', async () => {
    const host2Conn = await connect(deadPort, host2.accessToken);
    const err = once<{
      success: boolean;
      error: { code: string; message: string };
    }>(host2Conn.client, 'exception');
    host2Conn.client.emit('match:start', { roomId: room2Id });
    const envelope = await err;
    expect(envelope.success).toBe(false);
    expect(envelope.error.code).toBe('MATCH_UNAVAILABLE');
    const matches = await ds.query(
      `SELECT COUNT(*) AS "n" FROM "matches" WHERE "room_id" = $1`,
      [room2Id],
    );
    expect(Number(matches[0].n)).toBe(0);
  });

  it('REST reads keep serving from PostgreSQL while Redis is down', async () => {
    const res = await deadApi()
      .get(`/v1/matches/${matchId}`)
      .set(auth(host.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(matchId);
    expect(res.body.data.status).toBe('in_progress');
    const events = await deadApi()
      .get(`/v1/matches/${matchId}/events`)
      .set(auth(guest.accessToken));
    expect(events.status).toBe(200);
    expect(
      (events.body.data.events as Array<{ type: string }>).map((e) => e.type),
    ).toContain('dice_rolled');
  });

  it('F3 (Redis down): REST leave evicts the leaver — silence afterwards', async () => {
    // Room 2 (host2 + guest2, open, never started). Both join it on
    // the dead node first — joins in parallel, dead-node ops are slow.
    const room2 = await liveApi()
      .get(`/v1/rooms/${room2Id}`)
      .set(auth(host2.accessToken));
    expect(room2.status).toBe(200);
    const code = room2.body.data.code as string;
    const host2Conn = await connect(deadPort, host2.accessToken);
    const guest2Conn = await connect(deadPort, guest2.accessToken);
    const join = async (client: ClientSocket) => {
      const updated = once<{ room: { id: string } }>(client, 'room:updated');
      client.emit('room:join', { roomCode: code });
      await updated;
    };
    await Promise.all([join(host2Conn.client), join(guest2Conn.client)]);
    // The guest leaves through the DEAD node's REST API.
    const left = await deadApi()
      .post(`/v1/rooms/${room2Id}/leave`)
      .set(auth(guest2.accessToken));
    expect(left.status).toBe(200);
    const members = await liveApi()
      .get(`/v1/rooms/${room2Id}`)
      .set(auth(host2.accessToken));
    expect(
      (members.body.data.members as Array<{ userId: string }>).map(
        (m) => m.userId,
      ),
    ).not.toContain(guest2.userId);
    // The host toggles ready on the dead node: the host hears its
    // own room:updated (positive control), the leaver hears nothing.
    const guestQuiet = collectFor(guest2Conn.client, 'room:updated', 20000);
    const hostSeesReady = once<{ ready: Record<string, boolean> }>(
      host2Conn.client,
      'room:updated',
    );
    host2Conn.client.emit('room:ready', { roomId: room2Id, ready: true });
    const readyView = await hostSeesReady;
    expect(readyView.ready[host2.userId]).toBe(true);
    expect(await guestQuiet).toHaveLength(0);
  }, 300000);

  it('F3 (Redis down): forfeit goes quiet after its one player:forfeited', async () => {
    // A FRESH 2-player match, started on the live node inside this
    // test: the beforeAll match is minutes old by now and its 30 s
    // turn timer would forfeit a player before this test runs, so
    // the forfeit under test would never fire. Two fresh users need
    // two fresh registrations — clear the shared per-IP register /
    // verify-email budget first (beforeAll already spent 8 of 10).
    await cleaner.clear();
    const freshHost = await verifiedAccessToken(liveApi);
    const freshGuest = await verifiedAccessToken(liveApi);
    const freshRoom = await liveApi()
      .post('/v1/rooms')
      .set(auth(freshHost.accessToken))
      .send({ maxPlayers: 2 });
    expect(freshRoom.status).toBe(201);
    const freshRoomId = freshRoom.body.data.id as string;
    const freshCode = freshRoom.body.data.code as string;
    await liveApi()
      .post('/v1/rooms/join')
      .set(auth(freshGuest.accessToken))
      .send({ code: freshCode });
    // Start it from the LIVE node (the dead node refuses new
    // matches with MATCH_UNAVAILABLE).
    const liveHost = await connect(livePort, freshHost.accessToken);
    const liveGuest = await connect(livePort, freshGuest.accessToken);
    const liveJoin = async (client: ClientSocket) => {
      const updated = once<{ room: { id: string } }>(client, 'room:updated');
      client.emit('room:join', { roomCode: freshCode });
      await updated;
    };
    await Promise.all([liveJoin(liveHost.client), liveJoin(liveGuest.client)]);
    const readyOnLive = async (client: ClientSocket, watcher: ClientSocket) => {
      const updated = once(watcher, 'room:updated');
      client.emit('room:ready', { roomId: freshRoomId, ready: true });
      await updated;
    };
    await readyOnLive(liveGuest.client, liveHost.client);
    await readyOnLive(liveHost.client, liveGuest.client);
    const started = once<{ matchId: string }>(liveHost.client, 'match:started');
    liveHost.client.emit('match:start', { roomId: freshRoomId });
    const freshMatchId = (await started).matchId;
    liveHost.client.disconnect();
    liveGuest.client.disconnect();
    // The in-progress match, on the dead node. Both sockets
    // (re)subscribe with an acting intent first — a roll that
    // applies or is rejected either way joins the socket to the
    // match room on this node.
    const hostConn = await connect(deadPort, freshHost.accessToken);
    const guestConn = await connect(deadPort, freshGuest.accessToken);
    const subscribe = (client: ClientSocket) =>
      Promise.race([
        once(client, 'action:rejected').then(() => 'rejected'),
        once(client, 'dice:rolled').then(() => 'rolled'),
      ]);
    const hostSub = subscribe(hostConn.client);
    const guestSub = subscribe(guestConn.client);
    hostConn.client.emit('dice:roll', {
      matchId: freshMatchId,
      requestId: randomUUID(),
    });
    guestConn.client.emit('dice:roll', {
      matchId: freshMatchId,
      requestId: randomUUID(),
    });
    await Promise.all([hostSub, guestSub]);
    // The guest leaves: forfeit ends the match (2 players), so the
    // guest hears player:forfeited once + the terminal match:ended —
    // the direct result of their forfeit — and nothing after it.
    const guestForfeits: Array<{ playerId: string }> = [];
    guestConn.client.on('player:forfeited', (data) =>
      guestForfeits.push(data as { playerId: string }),
    );
    const hostForfeited = once<{ playerId: string }>(
      hostConn.client,
      'player:forfeited',
      120000,
    );
    const guestForfeited = once<{ playerId: string }>(
      guestConn.client,
      'player:forfeited',
      120000,
    );
    const hostEnded = once<{ winnerId: string }>(
      hostConn.client,
      'match:ended',
      120000,
    );
    const guestEnded = once<{ winnerId: string; seq: number }>(
      guestConn.client,
      'match:ended',
      120000,
    );
    guestConn.client.emit('room:leave', { roomId: freshRoomId });
    const guestForfeit = await guestForfeited;
    expect(guestForfeit.playerId).toBe(freshGuest.userId);
    expect((await hostForfeited).playerId).toBe(freshGuest.userId);
    const guestEnd = await guestEnded;
    expect(guestEnd.winnerId).toBe(freshHost.userId);
    expect((await hostEnded).winnerId).toBe(freshHost.userId);
    // Exactly one forfeit event reached the guest, and the room row
    // closed — the match is over, so there is nothing left to hear.
    await new Promise((r) => setTimeout(r, 1000));
    expect(guestForfeits).toHaveLength(1);
    const roomRows = await ds.query(
      `SELECT "status" FROM "rooms" WHERE "id" = $1`,
      [freshRoomId],
    );
    expect(roomRows[0].status).toBe('closed');
    // A fresh socket can still read the final state (read-only):
    // its seq is the match:ended seq. (The engine phase stays
    // 'awaitingRoll' after a forfeit end — applyForfeitToState
    // never marks the engine finished; the match being over is the
    // match status, asserted via REST below — not the snapshot.)
    const fresh = await connect(deadPort, freshGuest.accessToken);
    const state = once<{ seq: number }>(fresh.client, 'match:state');
    fresh.client.emit('state:request', { matchId: freshMatchId, lastSeq: 0 });
    expect((await state).seq).toBe(guestEnd.seq);
    const rest = await liveApi()
      .get(`/v1/matches/${freshMatchId}`)
      .set(auth(freshHost.accessToken));
    expect(rest.status).toBe(200);
    expect(rest.body.data.status).toBe('completed');
    expect(rest.body.data.winnerId).toBe(freshHost.userId);
  }, 300000);
});
