import type { Namespace } from 'socket.io';
import { RoomBroadcaster } from '../../src/rooms/room-broadcaster';
import type { RedisService } from '../../src/redis/redis.service';

/**
 * RoomBroadcaster filtering / eviction unit tests (F3 remediation).
 * A fake Namespace stands in for the gateway: `in(room)` answers
 * `fetchSockets()` adapter-wide, `sockets` is the local map, `to()`
 * is the raw room fan-out. No DB, no Redis, no sockets.
 */
describe('RoomBroadcaster (F3: filtered fan-out + eviction)', () => {
  interface FakeSocket {
    id: string;
    data: { user?: { id?: string } };
    rooms: Set<string>;
    emitted: Array<{ event: string; payload: unknown }>;
    emit(event: string, payload: unknown): boolean;
    leave(room: string): void;
  }

  function fakeSocket(
    id: string,
    userId: string | undefined,
    rooms: string[],
  ): FakeSocket {
    const socket: FakeSocket = {
      id,
      data: userId ? { user: { id: userId } } : {},
      rooms: new Set(rooms),
      emitted: [],
      emit(event: string, payload: unknown): boolean {
        socket.emitted.push({ event, payload });
        return true;
      },
      leave(room: string): void {
        socket.rooms.delete(room);
      },
    };
    return socket;
  }

  function fakeNamespace(
    sockets: FakeSocket[],
    opts?: { fetchFails?: boolean; fetchHangs?: boolean },
  ): Namespace {
    return {
      sockets: new Map(sockets.map((s) => [s.id, s])),
      to: (room: string) => ({
        emit: (event: string, payload: unknown) => {
          for (const s of sockets) {
            if (s.rooms.has(room)) s.emitted.push({ event, payload });
          }
        },
      }),
      in: (room: string) => ({
        fetchSockets: async () => {
          if (opts?.fetchFails) throw new Error('adapter down');
          if (opts?.fetchHangs) return new Promise<never>(() => {});
          return sockets.filter((s) => s.rooms.has(room));
        },
      }),
    } as unknown as Namespace;
  }

  function received(socket: FakeSocket, event: string): unknown[] {
    return socket.emitted
      .filter((e) => e.event === event)
      .map((e) => e.payload);
  }

  function roomSockets(): {
    host: FakeSocket;
    guest: FakeSocket;
    exMember: FakeSocket;
    hostSecond: FakeSocket;
  } {
    const room = 'room:room-1';
    return {
      host: fakeSocket('s-host', 'u-host', [room, 'user:u-host']),
      guest: fakeSocket('s-guest', 'u-guest', [room, 'user:u-guest']),
      exMember: fakeSocket('s-ex', 'u-ex', [room, 'user:u-ex']),
      hostSecond: fakeSocket('s-host-2', 'u-host', [room, 'user:u-host']),
    };
  }

  it('emitGameEvent (Redis up) delivers only to memberUserIds', async () => {
    const { host, guest, exMember, hostSecond } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(fakeNamespace([host, guest, exMember, hostSecond]));
    await broadcaster.emitGameEvent(
      'room-1',
      ['u-host', 'u-guest'],
      'dice:rolled',
      { seq: 2 },
    );
    expect(received(host, 'dice:rolled')).toHaveLength(1);
    expect(received(hostSecond, 'dice:rolled')).toHaveLength(1);
    expect(received(guest, 'dice:rolled')).toHaveLength(1);
    expect(received(exMember, 'dice:rolled')).toHaveLength(0);
  });

  it('emitGameEvent (Redis down) delivers locally, still filtered', async () => {
    const { host, guest, exMember } = roomSockets();
    const downRedis = {
      ping: async () => {
        throw new Error('redis down');
      },
    } as unknown as RedisService;
    const broadcaster = new RoomBroadcaster(downRedis);
    broadcaster.attach(fakeNamespace([host, guest, exMember]));
    const before = broadcaster.getDroppedRemoteBroadcasts();
    await broadcaster.emitGameEvent(
      'room-1',
      ['u-host', 'u-guest'],
      'token:moved',
      { seq: 3 },
    );
    expect(received(host, 'token:moved')).toHaveLength(1);
    expect(received(guest, 'token:moved')).toHaveLength(1);
    expect(received(exMember, 'token:moved')).toHaveLength(0);
    expect(broadcaster.getDroppedRemoteBroadcasts()).toBe(before + 1);
  });

  it('emitGameEvent falls back to filtered local delivery when fetchSockets fails', async () => {
    const { host, exMember } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(fakeNamespace([host, exMember], { fetchFails: true }));
    await broadcaster.emitGameEvent('room-1', ['u-host'], 'dice:rolled', {
      seq: 2,
    });
    expect(received(host, 'dice:rolled')).toHaveLength(1);
    expect(received(exMember, 'dice:rolled')).toHaveLength(0);
  });

  it('a fetchSockets that never settles degrades to local delivery, still filtered', async () => {
    // The Redis adapter's fetchSockets() first runs serverCount()
    // (NUMSUB on a pub client with maxRetriesPerRequest: null), so
    // on a dead adapter it never settles — the broadcaster must
    // time it out and fall back instead of hanging the caller.
    const { host, guest, exMember } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(
      fakeNamespace([host, guest, exMember], { fetchHangs: true }),
    );
    const t0 = Date.now();
    await broadcaster.emitGameEvent(
      'room-1',
      ['u-host', 'u-guest'],
      'dice:rolled',
      { seq: 2 },
    );
    expect(Date.now() - t0).toBeLessThan(30000);
    expect(received(host, 'dice:rolled')).toHaveLength(1);
    expect(received(guest, 'dice:rolled')).toHaveLength(1);
    expect(received(exMember, 'dice:rolled')).toHaveLength(0);
  }, 30000);

  it('a fetchSockets that never settles still evicts locally', async () => {
    const { host, guest, hostSecond } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(
      fakeNamespace([host, guest, hostSecond], { fetchHangs: true }),
    );
    const t0 = Date.now();
    await broadcaster.evictUserFromRoom('room-1', 'u-host');
    expect(Date.now() - t0).toBeLessThan(30000);
    expect(host.rooms.has('room:room-1')).toBe(false);
    expect(hostSecond.rooms.has('room:room-1')).toBe(false);
    expect(guest.rooms.has('room:room-1')).toBe(true);
  }, 30000);

  it('evictUserFromRoom falls back to local sockets when fetchSockets fails', async () => {
    const { host, guest, exMember, hostSecond } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(
      fakeNamespace([host, guest, exMember, hostSecond], {
        fetchFails: true,
      }),
    );
    await broadcaster.evictUserFromRoom('room-1', 'u-host');
    expect(host.rooms.has('room:room-1')).toBe(false);
    expect(hostSecond.rooms.has('room:room-1')).toBe(false);
    expect(guest.rooms.has('room:room-1')).toBe(true);
    expect(exMember.rooms.has('room:room-1')).toBe(true);
    expect(host.rooms.has('user:u-host')).toBe(true);
  });

  it('evictRoom falls back to local sockets when fetchSockets fails', async () => {
    const { host, guest, exMember } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(
      fakeNamespace([host, guest, exMember], { fetchFails: true }),
    );
    await broadcaster.evictRoom('room-1');
    for (const s of [host, guest, exMember]) {
      expect(s.rooms.has('room:room-1')).toBe(false);
      expect(s.rooms.has(`user:${s.data.user!.id}`)).toBe(true);
    }
  });

  it('evictUserFromRoom removes only that user’s sockets from the room', async () => {
    const { host, guest, exMember, hostSecond } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(fakeNamespace([host, guest, exMember, hostSecond]));
    await broadcaster.evictUserFromRoom('room-1', 'u-host');
    expect(host.rooms.has('room:room-1')).toBe(false);
    expect(hostSecond.rooms.has('room:room-1')).toBe(false);
    expect(guest.rooms.has('room:room-1')).toBe(true);
    expect(exMember.rooms.has('room:room-1')).toBe(true);
    // Per-user rooms are never touched.
    expect(host.rooms.has('user:u-host')).toBe(true);
    expect(hostSecond.rooms.has('user:u-host')).toBe(true);
  });

  it('evictUserFromRoom skips a user who is a member again', async () => {
    const { host } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(fakeNamespace([host]));
    await broadcaster.evictUserFromRoom('room-1', 'u-host', async () => true);
    expect(host.rooms.has('room:room-1')).toBe(true);
  });

  it('evictRoom empties the room and touches nothing else', async () => {
    const { host, guest, exMember } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(fakeNamespace([host, guest, exMember]));
    await broadcaster.evictRoom('room-1');
    for (const s of [host, guest, exMember]) {
      expect(s.rooms.has('room:room-1')).toBe(false);
      expect(s.rooms.has(`user:${s.data.user!.id}`)).toBe(true);
    }
  });

  it('emitRoomUpdated / emitMatchStarted reach current members only', async () => {
    const { host, guest, exMember } = roomSockets();
    const broadcaster = new RoomBroadcaster();
    broadcaster.attach(fakeNamespace([host, guest, exMember]));
    const room = {
      id: 'room-1',
      code: 'ABCDEF',
      hostId: 'u-host',
      maxPlayers: 4,
      status: 'open',
      rulesetVersion: '1.0.0',
      source: 'manual',
      createdAt: new Date().toISOString(),
      closedAt: null,
      members: [
        {
          userId: 'u-host',
          username: 'host',
          displayName: 'Host',
          isReady: true,
          isHost: true,
          joinedAt: new Date().toISOString(),
        },
        {
          userId: 'u-guest',
          username: 'guest',
          displayName: 'Guest',
          isReady: true,
          isHost: false,
          joinedAt: new Date().toISOString(),
        },
      ],
      matchId: null,
    };
    broadcaster.emitRoomUpdated(room);
    // emitRoomUpdated is fire-and-forget (async fan-out); flush.
    await new Promise((r) => setTimeout(r, 50));
    expect(received(host, 'room:updated')).toHaveLength(1);
    expect(received(guest, 'room:updated')).toHaveLength(1);
    expect(received(exMember, 'room:updated')).toHaveLength(0);
    broadcaster.emitMatchStarted('room-1', {
      matchId: 'm-1',
      roomId: 'room-1',
      seats: [
        { userId: 'u-host', seat: 0, colour: 'red' },
        { userId: 'u-guest', seat: 1, colour: 'green' },
      ],
      rulesetVersion: '1.0.0',
      currentPlayerId: 'u-host',
      turnEndsAt: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(received(host, 'match:started')).toHaveLength(1);
    expect(received(guest, 'match:started')).toHaveLength(1);
    expect(received(exMember, 'match:started')).toHaveLength(0);
  });

  it('emits before attach are dropped, never thrown', async () => {
    const broadcaster = new RoomBroadcaster();
    expect(() =>
      broadcaster.emitRoomUpdated({
        id: 'room-1',
        code: 'ABCDEF',
        hostId: 'u-host',
        maxPlayers: 4,
        status: 'open',
        rulesetVersion: '1.0.0',
        source: 'manual',
        createdAt: new Date().toISOString(),
        closedAt: null,
        members: [],
        matchId: null,
      }),
    ).not.toThrow();
    await expect(
      broadcaster.emitGameEvent('room-1', ['u-host'], 'dice:rolled', {}),
    ).resolves.toBeUndefined();
    await expect(
      broadcaster.evictUserFromRoom('room-1', 'u-host'),
    ).resolves.toBeUndefined();
    await expect(broadcaster.evictRoom('room-1')).resolves.toBeUndefined();
  });
});
