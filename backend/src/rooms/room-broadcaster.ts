import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  DefaultEventsMap,
  Namespace,
  RemoteSocket,
  Socket,
} from 'socket.io';
import type { MatchStartedView, RoomView } from './rooms.service';
import { RedisService } from '../redis/redis.service';

/**
 * How long a Redis health verdict is cached for the broadcast gate
 * (Stage 5): one Redis PING per second at most, however many game
 * events flow through. A stale "down" verdict delays remote fan-out
 * by at most a second after Redis recovers.
 */
const BROADCAST_HEALTH_CACHE_MS = 1000;

/**
 * How long an adapter `fetchSockets()` may take before the caller
 * falls back to the local sockets (F3). The Socket.IO Redis
 * adapter's `fetchSockets()` first runs `serverCount()` (a NUMSUB
 * on the adapter's pub client, which queues forever while Redis is
 * down — `maxRetriesPerRequest: null`, Stage 4 H-01), so awaiting
 * it unconditionally hangs broadcasts and evictions on a degraded
 * node. The adapter's own request timeout (5 s) only guards the
 * response wait, not the count — race it here so a dead adapter
 * degrades to the local fallback within 5 s. Callers await
 * `fetchRoomSockets` on request paths (leave/forfeit), so the bound
 * is load-bearing, not cosmetic.
 */
const FETCH_SOCKETS_TIMEOUT_MS = 5000;

/**
 * RoomBroadcaster — the one place that emits room/matchmaking events
 * to sockets (Phase 5, Stage 3).
 *
 * Why a separate service instead of injecting the gateway: the
 * gateway lives in SocketModule, while RoomsService (REST) and
 * MatchmakingService also need to broadcast. Injecting the gateway
 * into those modules would be a module cycle (SocketModule imports
 * them for the gateway handlers). Instead the gateway attaches the
 * `/game` Namespace here at init (`attach`), and every other service
 * emits through this narrow surface. Before attach (unit tests that
 * never boot the gateway) emits are dropped with a warning — the
 * database write they follow has already committed, so nothing is
 * lost but the notification.
 *
 * Rooms: `room:{roomId}` (members), `user:{userId}` (one player's
 * sockets — the gateway joins each socket to its user room on
 * connect, so a matchmaking result reaches a player who is not in
 * any socket room yet).
 *
 * Game broadcasts (Stage 5) go through `emitGameEvent`, which is
 * Redis-health gated (assessment risk 5): while Redis is up, the
 * event fans out through the adapter as usual; while Redis is down,
 * the adapter's publish queue would grow without bound, so the
 * event is delivered directly to the match members' LOCAL sockets
 * only and the remote fan-out is dropped + counted. In-progress
 * matches therefore continue on the node holding them, with no
 * unbounded queue. Lobby broadcasts (`room:updated`,
 * `match:started`, `matchmaking:matched`) are NOT gated — they are
 * human-paced (a few per minute at most), so their adapter queue
 * stays bounded in practice; only the machine-paced per-turn game
 * traffic needed the gate.
 *
 * Membership filtering (F3 remediation): Socket.IO room membership
 * is NOT the source of truth — PostgreSQL is. A socket that stays
 * in `room:{roomId}` after its user left / forfeited must receive
 * nothing further, so every room broadcast is filtered through
 * `fetchSockets()` (adapter-wide, all nodes) against the CURRENT
 * member list the caller passes in. `emitToRoom` is the one raw,
 * unfiltered primitive and must not be used for member traffic.
 */
@Injectable()
export class RoomBroadcaster {
  private readonly logger = new Logger(RoomBroadcaster.name);
  private server: Namespace | null = null;

  /** Remote game fan-outs dropped while Redis was down (gate). */
  private droppedRemoteBroadcasts = 0;
  /** Cached Redis health verdict for the gate (see above). */
  private lastHealthy = true;
  private healthyUntil = 0;

  /**
   * RedisService is optional so unit tests can keep constructing
   * `new RoomBroadcaster()` with no arguments; without it the gate
   * treats Redis as healthy (the pre-Stage 5 behaviour).
   */
  constructor(
    @Optional() @Inject(RedisService) private readonly redis?: RedisService,
  ) {}

  /** Called by the gateway in afterInit; the only writer. */
  attach(server: Namespace): void {
    this.server = server;
  }

  /** How many remote game fan-outs the gate has dropped (tests). */
  getDroppedRemoteBroadcasts(): number {
    return this.droppedRemoteBroadcasts;
  }

  /**
   * Redis health for the broadcast gate, cached for
   * BROADCAST_HEALTH_CACHE_MS. True when no RedisService was
   * injected (unit tests, pre-Stage 5 behaviour).
   */
  async isRedisHealthy(): Promise<boolean> {
    if (!this.redis) return true;
    const now = Date.now();
    if (now < this.healthyUntil) return this.lastHealthy;
    try {
      this.lastHealthy = await this.redis.ping();
    } catch {
      this.lastHealthy = false;
    }
    this.healthyUntil = now + BROADCAST_HEALTH_CACHE_MS;
    return this.lastHealthy;
  }

  /**
   * `room:updated { room, members[], ready{} }` (SDD §12.6).
   * Filtered to the room's CURRENT members (RoomView members list)
   * — an ex-member whose socket is still in the room hears nothing.
   */
  emitRoomUpdated(room: RoomView): void {
    void this.emitToRoomMembers(
      room.id,
      room.members.map((m) => m.userId),
      'room:updated',
      toRoomUpdatedPayload(room),
    ).catch((err: unknown) => {
      this.logger.warn(
        `room:updated fan-out failed (room=${room.id}): ${(err as Error).message}`,
      );
    });
  }

  /**
   * `match:started { matchId, seats[], rulesetVersion }` (SDD §12.6).
   * Filtered to the match seats.
   */
  emitMatchStarted(roomId: string, started: MatchStartedView): void {
    void this.emitToRoomMembers(
      roomId,
      started.seats.map((s) => s.userId),
      'match:started',
      started,
    ).catch((err: unknown) => {
      this.logger.warn(
        `match:started fan-out failed (room=${roomId}): ${(err as Error).message}`,
      );
    });
  }

  /** `matchmaking:matched { roomId, roomCode }` to one player. */
  emitMatchmakingMatched(userId: string, room: RoomView): void {
    this.emitToUser(userId, 'matchmaking:matched', {
      roomId: room.id,
      roomCode: room.code,
    });
  }

  /**
   * Raw unfiltered emit to a socket room. Kept only as the low-level
   * primitive — member traffic must go through `emitToRoomMembers`
   * (filtered) instead, so a stale socket-room membership can never
   * leak an event to an ex-member.
   */
  emitToRoom(roomId: string, event: string, payload: unknown): void {
    if (!this.server) {
      this.logger.warn(`Dropping ${event}: gateway namespace not attached`);
      return;
    }
    this.server.to(`room:${roomId}`).emit(event, payload);
  }

  /**
   * Filtered room emit (F3 remediation): delivers `event` only to
   * sockets in `room:{roomId}` whose user is in `memberUserIds`.
   * Adapter-wide via `fetchSockets()` — the check runs on every
   * node, so a stale membership on a remote node is filtered too.
   * Never throws: a fan-out failure is logged and the event is
   * dropped (the database write it follows has already committed).
   * Before attach (unit tests that never boot the gateway) the emit
   * is dropped with a warning, as with the other emit methods.
   */
  async emitToRoomMembers(
    roomId: string,
    memberUserIds: string[],
    event: string,
    payload: unknown,
  ): Promise<void> {
    if (!this.server) {
      this.logger.warn(`Dropping ${event}: gateway namespace not attached`);
      return;
    }
    const members = new Set(memberUserIds);
    const sockets = await this.fetchRoomSockets(roomId);
    if (sockets === null) {
      // fetchSockets failed (adapter error): fall back to the local
      // sockets, still filtered — never broadcast unfiltered.
      this.deliverToLocalSockets(members, event, payload);
      return;
    }
    for (const socket of sockets) {
      const userId = socketUserId(socket);
      if (userId && members.has(userId)) socket.emit(event, payload);
    }
  }

  /**
   * Game event to a match's members (Stage 5; FR-51).
   *
   * Membership is enforced HERE, on both paths — the docstring's old
   * claim that the caller enforces it was false for the Redis-up
   * path (F3): only sockets whose user is in `memberUserIds`
   * receive the event, so a non-member can never be subscribed to a
   * match. Redis up: adapter-wide filtered fan-out via
   * `fetchSockets()` in the room. Redis down: the adapter would
   * queue the publish unboundedly (H-01), so the event goes
   * directly to the members' LOCAL sockets only — `server.sockets`
   * is the local map, no Redis round-trip — and the dropped remote
   * fan-out is counted and logged.
   */
  async emitGameEvent(
    roomId: string,
    memberUserIds: string[],
    event: string,
    payload: unknown,
  ): Promise<void> {
    if (!this.server) {
      this.logger.warn(`Dropping ${event}: gateway namespace not attached`);
      return;
    }
    const members = new Set(memberUserIds);
    if (await this.isRedisHealthy()) {
      const sockets = await this.fetchRoomSockets(roomId);
      if (sockets === null) {
        this.deliverToLocalSockets(members, event, payload);
        return;
      }
      for (const socket of sockets) {
        const userId = socketUserId(socket);
        if (userId && members.has(userId)) socket.emit(event, payload);
      }
      return;
    }
    this.droppedRemoteBroadcasts += 1;
    this.logger.warn(
      `Redis down: delivering ${event} to local match sockets only ` +
        `(room=${roomId}); remote fan-out dropped`,
    );
    this.deliverToLocalSockets(members, event, payload);
  }

  /**
   * Evict ONE user's sockets from a room (F3 remediation), after
   * the database change that removed them has committed. Adapter-
   * wide via `fetchSockets()`: every socket of that user, on every
   * node, leaves `room:{roomId}`. The socket itself is NEVER
   * disconnected and `user:{userId}` is never touched — only this
   * room membership is removed, so other matches/rooms are
   * unaffected. `isStillMember`, when given, is re-read at eviction
   * time (the caller queries PostgreSQL): a rejoin that landed
   * between the commit and this eviction is preserved, never evicted.
   * Best-effort: failures are logged, never thrown into the caller.
   */
  async evictUserFromRoom(
    roomId: string,
    userId: string,
    isStillMember?: () => Promise<boolean>,
  ): Promise<void> {
    if (!this.server) return;
    try {
      if (isStillMember && (await isStillMember())) {
        this.logger.log(
          `Skipping eviction: user ${userId} is a member of room ${roomId} again`,
        );
        return;
      }
      const sockets = await this.fetchRoomSockets(roomId);
      if (sockets === null) {
        // Adapter unreachable (Redis down): evict the user's LOCAL
        // sockets instead — remote nodes keep their stale membership
        // but their broadcasts are still filtered by member list.
        this.evictFromLocalSockets(roomId, userId);
        return;
      }
      for (const socket of sockets) {
        if (socketUserId(socket) === userId) {
          socket.leave(`room:${roomId}`);
        }
      }
    } catch (err) {
      this.logger.warn(
        `Evicting user ${userId} from room ${roomId} failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Evict EVERY socket from a room (F3 remediation — match
   * completion closes the room). Same guarantees as
   * `evictUserFromRoom`: no disconnects, no other rooms touched.
   * Best-effort, never throws.
   */
  async evictRoom(roomId: string): Promise<void> {
    if (!this.server) return;
    try {
      const sockets = await this.fetchRoomSockets(roomId);
      if (sockets === null) {
        this.evictFromLocalSockets(roomId, null);
        return;
      }
      for (const socket of sockets) socket.leave(`room:${roomId}`);
    } catch (err) {
      this.logger.warn(
        `Evicting room ${roomId} failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Local eviction fallback (adapter unreachable, Redis down):
   * remove the matching LOCAL sockets from `room:{roomId}`.
   * `userId === null` evicts every local socket in the room.
   */
  private evictFromLocalSockets(roomId: string, userId: string | null): void {
    for (const socket of this.server!.sockets.values()) {
      if (!socket.rooms.has(`room:${roomId}`)) continue;
      if (userId !== null && socketUserId(socket) !== userId) continue;
      (socket as Socket).leave(`room:${roomId}`);
    }
  }

  /**
   * Adapter-wide sockets in `room:{roomId}`, or null when the
   * adapter call itself fails (the caller falls back to local
   * delivery, still filtered) — or when it takes longer than
   * FETCH_SOCKETS_TIMEOUT_MS (a dead adapter queues the count
   * forever; see the constant). Never throws.
   */
  private async fetchRoomSockets(
    roomId: string,
  ): Promise<Array<
    RemoteSocket<DefaultEventsMap, Record<string, unknown>>
  > | null> {
    try {
      return await Promise.race([
        this.server!.in(`room:${roomId}`).fetchSockets(),
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), FETCH_SOCKETS_TIMEOUT_MS),
        ),
      ]);
    } catch (err) {
      this.logger.warn(
        `fetchSockets for room ${roomId} failed: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** Filtered delivery to the LOCAL sockets only (Redis-down path). */
  private deliverToLocalSockets(
    members: ReadonlySet<string>,
    event: string,
    payload: unknown,
  ): void {
    for (const socket of this.server!.sockets.values()) {
      const userId = socketUserId(socket);
      if (userId && members.has(userId)) {
        (socket as Socket).emit(event, payload);
      }
    }
  }

  emitToUser(userId: string, event: string, payload: unknown): void {
    if (!this.server) {
      this.logger.warn(`Dropping ${event}: gateway namespace not attached`);
      return;
    }
    this.server.to(`user:${userId}`).emit(event, payload);
  }
}

/** The user id a socket authenticated as, if any (WsJwtGuard sets it). */
function socketUserId(socket: {
  data?: { user?: { id?: string } };
}): string | undefined {
  return socket.data?.user?.id;
}

/** The §12.6 `room:updated` shape (ready map derived from members). */
export function toRoomUpdatedPayload(room: RoomView): {
  room: Omit<RoomView, 'members'>;
  members: RoomView['members'];
  ready: Record<string, boolean>;
} {
  const { members, ...roomWithoutMembers } = room;
  return {
    room: roomWithoutMembers,
    members,
    ready: Object.fromEntries(members.map((m) => [m.userId, m.isReady])),
  };
}
