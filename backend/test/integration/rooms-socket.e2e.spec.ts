import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import * as request from 'supertest';
import { io, type Socket as ClientSocket } from 'socket.io-client';
import { LogMailerService } from '../../src/mailer/log-mailer.service';
import { REDIS_KEYS } from '../../src/redis/redis-keys';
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
 * Room socket end-to-end (plan §10.3): real PostgreSQL 16 + real
 * Redis 7, real HTTP listen, socket.io-client on /game.
 *
 * Covers: authenticated `room:join` / `room:leave` / `room:ready`
 * with `room:updated` broadcasts to the room, `match:start` +
 * `match:started` (host-only, all-ready gate), the §6.3 error codes
 * on the `exception` channel (ROOM_NOT_FOUND / ROOM_FULL /
 * NOT_ROOM_HOST / INVALID_STATE), `matchmaking:matched` delivery to
 * each grouped player's socket, and queue removal on disconnect.
 * Gameplay events (dice:roll, token:move) are Stage 5 — not here.
 */
describe('room socket (real PostgreSQL + real Redis)', () => {
  let dbName: string;
  let databaseUrl: string;
  let app: INestApplication;
  let ds: DataSource;
  let mailer: LogMailerService;
  let cleaner: RateLimitCleaner;
  let redis: Redis;
  let port: number;
  const clients: ClientSocket[] = [];

  const api = () => request(app.getHttpServer());
  const url = () => `http://127.0.0.1:${port}/game`;
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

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
    timeoutMs = 8000,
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

  /** Next `exception` event payload (the §6.3 envelope). */
  function nextException(
    client: ClientSocket,
  ): Promise<{ success: boolean; error: { code: string; message: string } }> {
    return once(client, 'exception');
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

  /**
   * Next `room:updated` matching `predicate`. Broadcasts are
   * asynchronous (and the filtered fan-out adds a fetchSockets
   * round-trip), so a watcher can still hold a stale copy from an
   * earlier join — taking the first event after an action is a
   * race. Waiting for the expected view is the correct assertion.
   */
  function waitForUpdated<T>(
    client: ClientSocket,
    predicate: (view: T) => boolean,
    timeoutMs = 8000,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for 'room:updated'`)),
        timeoutMs,
      );
      const handler = (data: T) => {
        if (predicate(data)) {
          clearTimeout(timer);
          client.off('room:updated', handler);
          resolve(data);
        }
      };
      client.on('room:updated', handler);
    });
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
    userId: string,
  ): Promise<void> {
    const updated = waitForUpdated<{
      ready: Record<string, boolean>;
    }>(watcher, (view) => view.ready[userId] === ready);
    socket.emit('room:ready', { roomId, ready });
    await updated;
  }

  /** Three players in one open room, all sockets joined. */
  async function setupRoom3(): Promise<{
    roomId: string;
    roomCode: string;
    host: { accessToken: string; userId: string };
    leaver: { accessToken: string; userId: string };
    third: { accessToken: string; userId: string };
    hostSocket: ClientSocket;
    leaverSocket: ClientSocket;
    thirdSocket: ClientSocket;
  }> {
    const host = await verifiedAccessToken();
    const leaver = await verifiedAccessToken();
    const third = await verifiedAccessToken();
    const room = await createRoom(host.accessToken, 3);
    const hostConn = await connect(host.accessToken);
    const leaverConn = await connect(leaver.accessToken);
    const thirdConn = await connect(third.accessToken);
    await joinRoom(hostConn.client, room.code);
    await joinRoom(leaverConn.client, room.code);
    await joinRoom(thirdConn.client, room.code);
    return {
      roomId: room.id,
      roomCode: room.code,
      host,
      leaver,
      third,
      hostSocket: hostConn.client,
      leaverSocket: leaverConn.client,
      thirdSocket: thirdConn.client,
    };
  }

  /** Host + third ready up and the host starts (leaver already gone). */
  async function startWithoutLeaver(setup: {
    roomId: string;
    host: { userId: string };
    third: { userId: string };
    hostSocket: ClientSocket;
    thirdSocket: ClientSocket;
  }): Promise<string> {
    await setReady(
      setup.thirdSocket,
      setup.hostSocket,
      setup.roomId,
      true,
      setup.third.userId,
    );
    await setReady(
      setup.hostSocket,
      setup.thirdSocket,
      setup.roomId,
      true,
      setup.host.userId,
    );
    const hostStarted = once<{ matchId: string }>(
      setup.hostSocket,
      'match:started',
    );
    const thirdStarted = once<{ matchId: string }>(
      setup.thirdSocket,
      'match:started',
    );
    setup.hostSocket.emit('match:start', { roomId: setup.roomId });
    const started = await hostStarted;
    await thirdStarted;
    return started.matchId;
  }

  async function verifiedAccessToken(): Promise<{
    accessToken: string;
    userId: string;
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
    };
  }

  async function createRoom(
    token: string,
    maxPlayers = 4,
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

  beforeAll(async () => {
    ({ name: dbName, url: databaseUrl } = await createScratchDb());
    await migrateScratchDb(databaseUrl);
    app = await bootTestApp(databaseUrl);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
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
    if (cleaner) await cleaner.quit();
    if (app) await app.close();
    if (dbName) await dropScratchDb(dbName);
  });

  beforeEach(async () => {
    await cleaner.clear();
    mailer.clear();
    // One global queue in the shared local Redis — clear it so a
    // queued player from an earlier test cannot join this test's group.
    await redis.del(REDIS_KEYS.matchmakingQueue);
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

  it('room:join broadcasts room:updated; room:ready updates readiness for all', async () => {
    const host = await verifiedAccessToken();
    const guest = await verifiedAccessToken();
    const room = await createRoom(host.accessToken, 4);

    const hostSocket = await connect(host.accessToken);
    const hostUpdated = once<{
      room: { id: string; status: string };
      members: Array<{ userId: string; isReady: boolean }>;
      ready: Record<string, boolean>;
    }>(hostSocket.client, 'room:updated');
    hostSocket.client.emit('room:join', { roomCode: room.code });
    const hostView = await hostUpdated;
    expect(hostView.room.id).toBe(room.id);
    expect(hostView.members).toHaveLength(1);

    // The guest's join broadcasts to the host's socket too.
    const hostSeesGuest = once<{ members: Array<{ userId: string }> }>(
      hostSocket.client,
      'room:updated',
    );
    const guestSocket = await connect(guest.accessToken);
    const guestUpdated = once<{
      members: Array<{ userId: string }>;
    }>(guestSocket.client, 'room:updated');
    guestSocket.client.emit('room:join', { roomCode: room.code });
    const guestView = await guestUpdated;
    expect(guestView.members).toHaveLength(2);
    const hostAfterGuest = await hostSeesGuest;
    expect(hostAfterGuest.members).toHaveLength(2);

    // Guest readies up: the host sees ready:true for the guest.
    const hostSeesReady = once<{
      ready: Record<string, boolean>;
    }>(hostSocket.client, 'room:updated');
    guestSocket.client.emit('room:ready', { roomId: room.id, ready: true });
    const readyView = await hostSeesReady;
    expect(readyView.ready[guest.userId]).toBe(true);
    expect(readyView.ready[host.userId]).toBe(false);
  });

  it('room:join with an unknown code emits ROOM_NOT_FOUND on exception', async () => {
    const user = await verifiedAccessToken();
    const { client } = await connect(user.accessToken);
    const err = nextException(client);
    client.emit('room:join', { roomCode: 'ZZZZZZ' });
    const envelope = await err;
    expect(envelope.success).toBe(false);
    expect(envelope.error.code).toBe('ROOM_NOT_FOUND');
  });

  it('room:join on a full room emits ROOM_FULL', async () => {
    const host = await verifiedAccessToken();
    const room = await createRoom(host.accessToken, 2);
    const guest = await verifiedAccessToken();
    await api()
      .post('/v1/rooms/join')
      .set(auth(guest.accessToken))
      .send({ code: room.code });
    const third = await verifiedAccessToken();
    const { client } = await connect(third.accessToken);
    const err = nextException(client);
    client.emit('room:join', { roomCode: room.code });
    const envelope = await err;
    expect(envelope.error.code).toBe('ROOM_FULL');
  });

  it('match:start: non-host and not-all-ready are rejected; ready host starts', async () => {
    const host = await verifiedAccessToken();
    const guest = await verifiedAccessToken();
    const room = await createRoom(host.accessToken, 2);
    const hostSocket = await connect(host.accessToken);
    const guestSocket = await connect(guest.accessToken);
    hostSocket.client.emit('room:join', { roomCode: room.code });
    await once(hostSocket.client, 'room:updated');
    guestSocket.client.emit('room:join', { roomCode: room.code });
    await once(guestSocket.client, 'room:updated');

    // Non-host start → NOT_ROOM_HOST.
    const notHost = nextException(guestSocket.client);
    guestSocket.client.emit('match:start', { roomId: room.id });
    expect((await notHost).error.code).toBe('NOT_ROOM_HOST');

    // Host start with nobody ready → INVALID_STATE.
    const notReady = nextException(hostSocket.client);
    hostSocket.client.emit('match:start', { roomId: room.id });
    expect((await notReady).error.code).toBe('INVALID_STATE');

    // Both ready → both sockets get match:started.
    const hostStarted = once<{
      matchId: string;
      roomId: string;
      seats: Array<{ userId: string; seat: number; colour: string }>;
      rulesetVersion: string;
    }>(hostSocket.client, 'match:started');
    const guestStarted = once<{ matchId: string }>(
      guestSocket.client,
      'match:started',
    );
    const hostSeesGuestReady = waitForUpdated<{
      ready: Record<string, boolean>;
    }>(hostSocket.client, (view) => view.ready[guest.userId] === true);
    guestSocket.client.emit('room:ready', { roomId: room.id, ready: true });
    await hostSeesGuestReady;
    const guestSeesHostReady = waitForUpdated<{
      ready: Record<string, boolean>;
    }>(guestSocket.client, (view) => view.ready[host.userId] === true);
    hostSocket.client.emit('room:ready', { roomId: room.id, ready: true });
    await guestSeesHostReady;
    hostSocket.client.emit('match:start', { roomId: room.id });
    const started = await hostStarted;
    const guestSeen = await guestStarted;
    expect(started.matchId).toBe(guestSeen.matchId);
    expect(started.roomId).toBe(room.id);
    expect(started.rulesetVersion).toBe('1.0.0');
    expect(started.seats).toEqual([
      { userId: host.userId, seat: 0, colour: 'red' },
      { userId: guest.userId, seat: 1, colour: 'green' },
    ]);
    // The match row exists in PostgreSQL.
    const rows = await ds.query(
      `SELECT "status" FROM "matches" WHERE "id" = $1`,
      [started.matchId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('in_progress');
  });

  it('room:leave removes the member and broadcasts; leaver gets no further updates', async () => {
    const host = await verifiedAccessToken();
    const guest = await verifiedAccessToken();
    const room = await createRoom(host.accessToken, 4);
    const hostSocket = await connect(host.accessToken);
    const guestSocket = await connect(guest.accessToken);
    hostSocket.client.emit('room:join', { roomCode: room.code });
    await once(hostSocket.client, 'room:updated');
    guestSocket.client.emit('room:join', { roomCode: room.code });
    await once(guestSocket.client, 'room:updated');
    const hostSeesLeave = waitForUpdated<{
      members: Array<{ userId: string }>;
    }>(
      hostSocket.client,
      (view) => view.members.map((m) => m.userId).length === 1,
    );
    guestSocket.client.emit('room:leave', { roomId: room.id });
    const afterLeave = await hostSeesLeave;
    expect(afterLeave.members.map((m) => m.userId)).toEqual([host.userId]);
    // F3: the leaver's socket is evicted — the host's next
    // room:updated (from a ready toggle) reaches the host only.
    const guestQuiet = collectFor(guestSocket.client, 'room:updated', 500);
    const hostSeesReady = waitForUpdated<{
      ready: Record<string, boolean>;
    }>(hostSocket.client, (view) => view.ready[host.userId] === true);
    hostSocket.client.emit('room:ready', { roomId: room.id, ready: true });
    const readyView = await hostSeesReady;
    expect(readyView.ready[host.userId]).toBe(true);
    expect(await guestQuiet).toHaveLength(0);
  });

  it('F3: REST leave then start — the leaver hears nothing further', async () => {
    const setup = await setupRoom3();
    // The leaver leaves over REST; the room stays open for host+third.
    const left = await api()
      .post(`/v1/rooms/${setup.roomId}/leave`)
      .set(auth(setup.leaver.accessToken));
    expect(left.status).toBe(200);
    // Arm the silence collectors BEFORE the next broadcasts fire.
    const leaverRoomQuiet = collectFor(
      setup.leaverSocket,
      'room:updated',
      2000,
    );
    const leaverStartQuiet = collectFor(
      setup.leaverSocket,
      'match:started',
      2000,
    );
    const leaverRollQuiet = collectFor(setup.leaverSocket, 'dice:rolled', 2000);
    const matchId = await startWithoutLeaver(setup);
    // Positive control: the third player hears the roll.
    const thirdRolled = once<{ value: number }>(
      setup.thirdSocket,
      'dice:rolled',
    );
    const hostRolled = once<{ value: number }>(setup.hostSocket, 'dice:rolled');
    setup.hostSocket.emit('dice:roll', {
      matchId,
      requestId: randomUUID(),
    });
    expect((await hostRolled).value).toBeGreaterThanOrEqual(1);
    expect((await thirdRolled).value).toBeGreaterThanOrEqual(1);
    expect(await leaverRoomQuiet).toHaveLength(0);
    expect(await leaverStartQuiet).toHaveLength(0);
    expect(await leaverRollQuiet).toHaveLength(0);
  });

  it('F3: socket leave with two sockets — both of the leaver’s sockets go quiet', async () => {
    const setup = await setupRoom3();
    // The leaver opens a second socket and joins the room with it.
    // Await the host's view of that join first, or its broadcast
    // can land after the leave listener below is armed.
    const hostSeesSecondJoin = once<{
      members: Array<{ userId: string }>;
    }>(setup.hostSocket, 'room:updated');
    const leaverSecond = await connect(setup.leaver.accessToken);
    await joinRoom(leaverSecond.client, setup.roomCode);
    const joinedView = await hostSeesSecondJoin;
    expect(joinedView.members.map((m) => m.userId)).toContain(
      setup.leaver.userId,
    );
    // The leaver leaves from the FIRST socket only.
    const hostSeesLeave = waitForUpdated<{
      members: Array<{ userId: string }>;
    }>(
      setup.hostSocket,
      (view) =>
        !view.members.map((m) => m.userId).includes(setup.leaver.userId),
    );
    setup.leaverSocket.emit('room:leave', { roomId: setup.roomId });
    const afterLeave = await hostSeesLeave;
    expect(afterLeave.members.map((m) => m.userId)).not.toContain(
      setup.leaver.userId,
    );
    // Both of the leaver's sockets must stay silent from here on.
    const firstRoomQuiet = collectFor(setup.leaverSocket, 'room:updated', 2000);
    const secondRoomQuiet = collectFor(
      leaverSecond.client,
      'room:updated',
      2000,
    );
    const firstStartQuiet = collectFor(
      setup.leaverSocket,
      'match:started',
      2000,
    );
    const secondStartQuiet = collectFor(
      leaverSecond.client,
      'match:started',
      2000,
    );
    const firstRollQuiet = collectFor(setup.leaverSocket, 'dice:rolled', 2000);
    const secondRollQuiet = collectFor(
      leaverSecond.client,
      'dice:rolled',
      2000,
    );
    const matchId = await startWithoutLeaver(setup);
    const thirdRolled = once<{ value: number }>(
      setup.thirdSocket,
      'dice:rolled',
    );
    setup.hostSocket.emit('dice:roll', {
      matchId,
      requestId: randomUUID(),
    });
    expect((await thirdRolled).value).toBeGreaterThanOrEqual(1);
    expect(await firstRoomQuiet).toHaveLength(0);
    expect(await secondRoomQuiet).toHaveLength(0);
    expect(await firstStartQuiet).toHaveLength(0);
    expect(await secondStartQuiet).toHaveLength(0);
    expect(await firstRollQuiet).toHaveLength(0);
    expect(await secondRollQuiet).toHaveLength(0);
  });

  it('F3: an ex-member’s room actions are rejected and stay silent until a rejoin', async () => {
    const setup = await setupRoom3();
    await api()
      .post(`/v1/rooms/${setup.roomId}/leave`)
      .set(auth(setup.leaver.accessToken))
      .expect(200);
    // room:ready / room:leave as an ex-member → NOT_ROOM_MEMBER.
    const readyErr = nextException(setup.leaverSocket);
    setup.leaverSocket.emit('room:ready', {
      roomId: setup.roomId,
      ready: true,
    });
    expect((await readyErr).error.code).toBe('NOT_ROOM_MEMBER');
    const leaveErr = nextException(setup.leaverSocket);
    setup.leaverSocket.emit('room:leave', { roomId: setup.roomId });
    expect((await leaveErr).error.code).toBe('NOT_ROOM_MEMBER');
    // Still silent while the host readies up.
    const leaverQuiet = collectFor(setup.leaverSocket, 'room:updated', 500);
    const hostSeesReady = waitForUpdated<{
      ready: Record<string, boolean>;
    }>(setup.hostSocket, (view) => view.ready[setup.host.userId] === true);
    setup.hostSocket.emit('room:ready', {
      roomId: setup.roomId,
      ready: true,
    });
    expect((await hostSeesReady).ready[setup.host.userId]).toBe(true);
    expect(await leaverQuiet).toHaveLength(0);
    // room:join is a join, not a resubscribe: rejoining an open
    // room legitimately re-adds the member, and they hear updates
    // again from that point on.
    const rejoined = once<{ members: Array<{ userId: string }> }>(
      setup.leaverSocket,
      'room:updated',
    );
    setup.leaverSocket.emit('room:join', { roomCode: setup.roomCode });
    const view = await rejoined;
    expect(view.members.map((m) => m.userId)).toContain(setup.leaver.userId);
  });

  it('matchmaking:matched reaches every grouped player’s socket', async () => {
    const players = [];
    for (let i = 0; i < 4; i += 1) {
      players.push(await verifiedAccessToken());
    }
    const sockets = [];
    const matchedPromises = [];
    for (const p of players) {
      const s = await connect(p.accessToken);
      sockets.push(s);
      matchedPromises.push(
        once<{ roomId: string; roomCode: string }>(
          s.client,
          'matchmaking:matched',
        ),
      );
    }
    for (const p of players.slice(0, 3)) {
      const res = await api()
        .post('/v1/matchmaking/join')
        .set(auth(p.accessToken));
      expect(res.body.data.matched).toBe(false);
    }
    const fourth = await api()
      .post('/v1/matchmaking/join')
      .set(auth(players[3].accessToken));
    expect(fourth.body.data.matched).toBe(true);
    const roomCode = fourth.body.data.room.code as string;
    const notices = await Promise.all(matchedPromises);
    expect(notices).toHaveLength(4);
    for (const n of notices) {
      expect(n.roomCode).toBe(roomCode);
      expect(n.roomId).toBe(fourth.body.data.room.id as string);
    }
  });

  it('disconnect removes the player from the matchmaking queue', async () => {
    const user = await verifiedAccessToken();
    const joined = await api()
      .post('/v1/matchmaking/join')
      .set(auth(user.accessToken));
    expect(joined.body.data.matched).toBe(false);
    const { client } = await connect(user.accessToken);
    client.disconnect();
    // The gateway removes the queue entry on disconnect; poll until
    // it is gone (bounded — the removal is synchronous in the handler,
    // the poll only absorbs scheduling jitter).
    let status = '';
    for (let i = 0; i < 20; i += 1) {
      const res = await api()
        .get('/v1/matchmaking/status')
        .set(auth(user.accessToken));
      status = res.body.data.status as string;
      if (status === 'idle') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(status).toBe('idle');
  });
});
