import * as fs from 'node:fs';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import * as request from 'supertest';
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
 * Email-verification guard end-to-end (F4 remediation).
 *
 * The global EmailVerifiedGuard refuses every Phase 5 REST route for
 * unverified users (403 EMAIL_NOT_VERIFIED) while the JWT's
 * `email_verified` claim is ignored (JwtStrategy re-derives it from
 * a fresh DB load); only POST /auth/logout is exempt. Covers the
 * refusal side-effects (no room / membership / queue entry), the
 * matchmaking poison-group case at the REST edge, the stale-claim
 * and smuggling bypass cases, and the exemption contract (logout +
 * all seven @Public() auth routes + health still answer while
 * unverified; a pre-verification token starts working the moment
 * the email is verified, with no re-login).
 *
 * Rate-limit note: register / verify-email / refresh share one
 * 10/hour per-IP budget, so each test keeps its auth-endpoint calls
 * well under 10 and the cleaner resets between tests.
 */
describe('email-verification guard on Phase 5 REST (F4)', () => {
  let dbName: string;
  let databaseUrl: string;
  let app: INestApplication;
  let ds: DataSource;
  let mailer: LogMailerService;
  let cleaner: RateLimitCleaner;
  let redis: Redis;

  const api = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function registerUser(verify: boolean): Promise<{
    id: string;
    accessToken: string;
    refreshToken: string;
    email: string;
    password: string;
  }> {
    const u = uniqueUser();
    const reg = await api().post('/v1/auth/register').send(u);
    expect(reg.status).toBe(201);
    const accessToken = reg.body.data.tokens.accessToken as string;
    const refreshToken = reg.body.data.tokens.refreshToken as string;
    const id = reg.body.data.user.id as string;
    if (verify) {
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
        id,
        accessToken: log.body.data.tokens.accessToken as string,
        refreshToken: log.body.data.tokens.refreshToken as string,
        email: u.email,
        password: u.password,
      };
    }
    return {
      id,
      accessToken,
      refreshToken,
      email: u.email,
      password: u.password,
    };
  }

  beforeAll(async () => {
    ({ name: dbName, url: databaseUrl } = await createScratchDb());
    await migrateScratchDb(databaseUrl);
    app = await bootTestApp(databaseUrl);
    ds = app.get(DataSource);
    mailer = app.get(LogMailerService);
    cleaner = new RateLimitCleaner();
    redis = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 3,
    });
  }, 120000);

  afterAll(async () => {
    if (redis) redis.disconnect();
    if (cleaner) await cleaner.quit();
    if (app) await app.close();
    if (dbName) await dropScratchDb(dbName);
  });

  beforeEach(async () => {
    await cleaner.clear();
    mailer.clear();
    await redis.del(REDIS_KEYS.matchmakingQueue);
  });

  it('unverified users are refused with no side effects; verified users pass', async () => {
    const unverified = await registerUser(false);
    const verified = await registerUser(true);

    const roomRes = await api()
      .post('/v1/rooms')
      .set(auth(unverified.accessToken))
      .send({ maxPlayers: 2 });
    expect(roomRes.status).toBe(403);
    expect(roomRes.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    const rooms = await ds.query(
      `SELECT COUNT(*) AS "n" FROM "rooms" WHERE "host_id" = $1`,
      [unverified.id],
    );
    expect(Number(rooms[0].n)).toBe(0);

    const room = await api()
      .post('/v1/rooms')
      .set(auth(verified.accessToken))
      .send({ maxPlayers: 2 });
    expect(room.status).toBe(201);
    const roomId = room.body.data.id as string;
    const roomCode = room.body.data.code as string;

    const joinRes = await api()
      .post('/v1/rooms/join')
      .set(auth(unverified.accessToken))
      .send({ code: roomCode });
    expect(joinRes.status).toBe(403);
    expect(joinRes.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    const members = await ds.query(
      `SELECT COUNT(*) AS "n" FROM "room_members"
        WHERE "room_id" = $1 AND "user_id" = $2`,
      [roomId, unverified.id],
    );
    expect(Number(members[0].n)).toBe(0);

    const queueRes = await api()
      .post('/v1/matchmaking/join')
      .set(auth(unverified.accessToken));
    expect(queueRes.status).toBe(403);
    expect(queueRes.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(await redis.zcard(REDIS_KEYS.matchmakingQueue)).toBe(0);
    const queueEntry = await redis.zscore(
      REDIS_KEYS.matchmakingQueue,
      unverified.id,
    );
    expect(queueEntry).toBeNull();

    // Verified happy paths are unchanged (a second verified user
    // with no room of their own).
    const verified2 = await registerUser(true);
    const verifiedJoin = await api()
      .post('/v1/matchmaking/join')
      .set(auth(verified2.accessToken));
    expect(verifiedJoin.status).toBe(200);
    expect(verifiedJoin.body.data.matched).toBe(false);
    expect(await redis.zcard(REDIS_KEYS.matchmakingQueue)).toBe(1);
  });

  it('an unverified joiner cannot poison a matchmaking group', async () => {
    const verified = [];
    for (let i = 0; i < 3; i += 1) {
      verified.push(await registerUser(true));
    }
    const unverified = await registerUser(false);
    for (const v of verified) {
      const res = await api()
        .post('/v1/matchmaking/join')
        .set(auth(v.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.data.matched).toBe(false);
    }
    const refused = await api()
      .post('/v1/matchmaking/join')
      .set(auth(unverified.accessToken));
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(await redis.zcard(REDIS_KEYS.matchmakingQueue)).toBe(3);
    // A fourth verified joiner completes a group of four verified
    // players only — the unverified user is nowhere in it.
    const fourth = await registerUser(true);
    const matched = await api()
      .post('/v1/matchmaking/join')
      .set(auth(fourth.accessToken));
    expect(matched.status).toBe(200);
    expect(matched.body.data.matched).toBe(true);
    const roomId = matched.body.data.room.id as string;
    const memberIds = (
      await ds.query(
        `SELECT "user_id" AS "userId" FROM "room_members" WHERE "room_id" = $1`,
        [roomId],
      )
    ).map((r: { userId: string }) => r.userId);
    expect(memberIds.sort()).toEqual(
      [...verified.map((v) => v.id), fourth.id].sort(),
    );
    expect(memberIds).not.toContain(unverified.id);
  });

  it('a token minted pre-verification works after verifying; claims cannot bypass the DB', async () => {
    const user = await registerUser(false);
    const preVerificationToken = user.accessToken;
    // Still refused while unverified.
    expect(
      (
        await api()
          .post('/v1/rooms')
          .set(auth(preVerificationToken))
          .send({ maxPlayers: 2 })
      ).status,
    ).toBe(403);
    // Verify with the emailed code, then reuse the SAME token.
    const msg = mailer.findLatest(user.email, 'verification');
    expect(msg).toBeDefined();
    expect(
      (await api().post('/v1/auth/verify-email').send({ token: msg!.token }))
        .status,
    ).toBe(200);
    const room = await api()
      .post('/v1/rooms')
      .set(auth(preVerificationToken))
      .send({ maxPlayers: 2 });
    expect(room.status).toBe(201);

    // Hand-minted token: email_verified:true in the claim, but the
    // DB user is unverified — the claim is ignored, 403.
    const unverified = await registerUser(false);
    const sid = (
      JSON.parse(
        Buffer.from(unverified.accessToken.split('.')[1], 'base64').toString(),
      ) as { sid: string }
    ).sid;
    const devPrivateKey = fs.readFileSync(
      path.resolve(process.cwd(), '.keys/dev-private.pem'),
      'utf8',
    );
    const forged = new JwtService({}).sign(
      {
        sub: unverified.id,
        role: 'player',
        email_verified: true,
        sid,
      },
      {
        privateKey: devPrivateKey,
        algorithm: 'RS256',
        expiresIn: 900,
        issuer: 'diceup',
      },
    );
    const forgedRes = await api()
      .post('/v1/rooms')
      .set(auth(forged))
      .send({ maxPlayers: 2 });
    expect(forgedRes.status).toBe(403);
    expect(forgedRes.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    // Smuggled verification in the body / a custom header: still 403.
    const smuggledBody = await api()
      .post('/v1/rooms')
      .set(auth(unverified.accessToken))
      .send({ maxPlayers: 2, emailVerified: true });
    expect(smuggledBody.status).toBe(403);
    const smuggledHeader = await api()
      .post('/v1/rooms')
      .set(auth(unverified.accessToken))
      .set('x-email-verified', 'true')
      .send({ maxPlayers: 2 });
    expect(smuggledHeader.status).toBe(403);
  });

  it('logout is exempt; public routes + health still answer while unverified', async () => {
    const user = await registerUser(false);
    // Logout works and revokes the session: the old token is 401 after.
    const logout = await api()
      .post('/v1/auth/logout')
      .set(auth(user.accessToken));
    expect(logout.status).toBe(200);
    const afterLogout = await api()
      .get('/v1/users/me')
      .set(auth(user.accessToken));
    expect(afterLogout.status).toBe(401);

    // Public auth routes still answer for an unverified account.
    const fresh = uniqueUser();
    expect((await api().post('/v1/auth/register').send(fresh)).status).toBe(
      201,
    );
    const login = await api()
      .post('/v1/auth/login')
      .send({ identifier: user.email, password: user.password });
    expect(login.status).toBe(200);
    // Refresh with the fresh post-login refresh token (the
    // pre-logout one belongs to the revoked session).
    const refresh = await api()
      .post('/v1/auth/refresh')
      .send({ refreshToken: login.body.data.tokens.refreshToken });
    expect(refresh.status).toBe(200);
    const resend = await api()
      .post('/v1/auth/verify-email/resend')
      .send({ email: user.email });
    expect(resend.status).toBe(200);
    const forgot = await api()
      .post('/v1/auth/forgot-password')
      .send({ email: user.email });
    expect(forgot.status).toBe(200);

    // verify-email and reset-password end-to-end on dedicated users.
    const verifyUser = await registerUser(false);
    const verifyMsg = mailer.findLatest(verifyUser.email, 'verification');
    expect(
      (
        await api()
          .post('/v1/auth/verify-email')
          .send({ token: verifyMsg!.token })
      ).status,
    ).toBe(200);
    const resetUser = await registerUser(true);
    await api()
      .post('/v1/auth/forgot-password')
      .send({ email: resetUser.email });
    const resetMsg = mailer.findLatest(resetUser.email, 'password-reset');
    expect(resetMsg).toBeDefined();
    const reset = await api()
      .post('/v1/auth/reset-password')
      .send({ token: resetMsg!.token, newPassword: 'NewPass123!' });
    expect(reset.status).toBe(200);

    // Health is public and unaffected.
    expect((await api().get('/v1/health')).status).toBe(200);
    expect((await api().get('/v1/health/ready')).status).toBe(200);
  });
});
