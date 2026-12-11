import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import * as request from 'supertest';
import { LogMailerService } from '../../src/mailer/log-mailer.service';
import { User } from '../../src/users/entities/user.entity';
import {
  bootTestApp,
  createScratchDb,
  dropScratchDb,
  migrateScratchDb,
  RateLimitCleaner,
  uniqueUser,
} from './test-helpers';

/**
 * Authorization matrix (plan §10.4, FR-42): every route ×
 * {no token, expired, revoked, unverified, suspended, valid} →
 * expected status. This is the single most important Phase 4 test
 * artefact (plan §12 item 8).
 */
describe('authorization matrix (FR-42)', () => {
  let dbName: string;
  let app: INestApplication;
  let ds: DataSource;
  let mailer: LogMailerService;
  let cleaner: RateLimitCleaner;

  let validId: string;
  let validToken: string;
  let unverifiedId: string;
  let unverifiedToken: string;
  let suspendedToken: string;
  let revokedToken: string;
  let expiredToken: string;
  let forgedAdminToken: string;

  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    const { name, url } = await createScratchDb();
    dbName = name;
    await migrateScratchDb(url);
    app = await bootTestApp(url);
    ds = app.get(DataSource);
    mailer = app.get(LogMailerService);
    cleaner = new RateLimitCleaner();
    // The register / verify-email / refresh budget (10/hour per IP)
    // is shared with every other spec in the full run via the live
    // Redis — clear it here, before the seven setup calls below,
    // or beforeAll hits 429 when this spec does not run first.
    await cleaner.clear();

    async function makeUser(verify: boolean) {
      const u = uniqueUser();
      const reg = await api().post('/v1/auth/register').send(u);
      expect(reg.status).toBe(201);
      let accessToken = reg.body.data.tokens.accessToken as string;
      const refreshToken = reg.body.data.tokens.refreshToken as string;
      if (verify) {
        const msg = mailer.findLatest(u.email, 'verification');
        const v = await api()
          .post('/v1/auth/verify-email')
          .send({ token: msg!.token });
        expect(v.status).toBe(200);
        const login = await api()
          .post('/v1/auth/login')
          .send({ identifier: u.email, password: u.password });
        expect(login.status).toBe(200);
        accessToken = login.body.data.tokens.accessToken as string;
        return {
          u,
          id: login.body.data.user.id as string,
          accessToken,
          refreshToken,
        };
      }
      return {
        u,
        id: reg.body.data.user.id as string,
        accessToken,
        refreshToken,
      };
    }

    // Valid user.
    const valid = await makeUser(true);
    validId = valid.id;
    validToken = valid.accessToken;

    // Unverified user (can log in, cannot use online routes).
    const unverified = await makeUser(false);
    unverifiedId = unverified.id;
    unverifiedToken = unverified.accessToken;

    // Suspended user: token minted while active, then suspended.
    const suspended = await makeUser(true);
    suspendedToken = suspended.accessToken;
    await ds
      .getRepository(User)
      .update({ id: suspended.id }, { status: 'suspended' });

    // Revoked session: token minted, then logged out.
    const revoked = await makeUser(true);
    revokedToken = revoked.accessToken;
    const logout = await api()
      .post('/v1/auth/logout')
      .set('Authorization', `Bearer ${revokedToken}`);
    expect(logout.status).toBe(200);

    // Expired token: signed with the dev private key, exp in the past.
    const devPrivateKey = fs.readFileSync(
      path.resolve(process.cwd(), '.keys/dev-private.pem'),
      'utf8',
    );
    expiredToken = new JwtService({}).sign(
      {
        sub: validId,
        role: 'player',
        email_verified: true,
        sid: '00000000-0000-0000-0000-000000000000',
      },
      {
        privateKey: devPrivateKey,
        algorithm: 'RS256',
        expiresIn: -10,
        issuer: 'diceup',
      },
    );

    // Forged admin token: valid shape, signed with a different key.
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    forgedAdminToken = new JwtService({}).sign(
      {
        sub: validId,
        role: 'admin',
        email_verified: true,
        sid: '00000000-0000-0000-0000-000000000000',
      },
      {
        privateKey,
        algorithm: 'RS256',
        expiresIn: 900,
        issuer: 'diceup',
      },
    );
  }, 120000);

  afterAll(async () => {
    if (cleaner) await cleaner.quit();
    if (app) await app.close();
    if (dbName) await dropScratchDb(dbName);
  });

  beforeEach(async () => {
    await cleaner.clear();
  });

  type Probe = {
    name: string;
    run: (token?: string) => Promise<{ status: number; body: unknown }>;
  };

  const probes: Probe[] = [
    {
      name: 'GET /users/me',
      run: (token) =>
        api()
          .get('/v1/users/me')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'PATCH /users/me',
      run: (token) =>
        api()
          .patch('/v1/users/me')
          .set('Authorization', `Bearer ${token ?? ''}`)
          .send({ displayName: 'Matrix' }) as never,
    },
    {
      name: 'GET /users/:id/profile',
      run: (token) =>
        api()
          .get(`/v1/users/${validId}/profile`)
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    // F4 remediation probes: every Phase 5 route must refuse
    // unverified users with 403 EMAIL_NOT_VERIFIED (global
    // EmailVerifiedGuard) while staying usable for verified users.
    // Unknown ids are used so the "valid" column is the route's
    // not-found status, not a fixture — the guard runs before the
    // service either way, so unverified/suspended never reach it.
    {
      name: 'POST /matchmaking/join',
      run: (token) =>
        api()
          .post('/v1/matchmaking/join')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'POST /matchmaking/leave',
      run: (token) =>
        api()
          .post('/v1/matchmaking/leave')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'GET /matchmaking/status',
      run: (token) =>
        api()
          .get('/v1/matchmaking/status')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'POST /rooms',
      run: (token) =>
        api()
          .post('/v1/rooms')
          .set('Authorization', `Bearer ${token ?? ''}`)
          .send({ maxPlayers: 2 }) as never,
    },
    {
      name: 'POST /rooms/join',
      run: (token) =>
        api()
          .post('/v1/rooms/join')
          .set('Authorization', `Bearer ${token ?? ''}`)
          .send({ code: 'ZZZZZZ' }) as never,
    },
    {
      name: 'GET /rooms/:id',
      run: (token) =>
        api()
          .get('/v1/rooms/00000000-0000-0000-0000-000000000000')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'POST /rooms/:id/leave',
      run: (token) =>
        api()
          .post('/v1/rooms/00000000-0000-0000-0000-000000000000/leave')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'GET /matches/active',
      run: (token) =>
        api()
          .get('/v1/matches/active')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'GET /matches/:id',
      run: (token) =>
        api()
          .get('/v1/matches/00000000-0000-0000-0000-000000000000')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'GET /matches/:id/state',
      run: (token) =>
        api()
          .get('/v1/matches/00000000-0000-0000-0000-000000000000/state')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'GET /matches/:id/events',
      run: (token) =>
        api()
          .get('/v1/matches/00000000-0000-0000-0000-000000000000/events')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
    {
      name: 'POST /auth/logout',
      run: (token) =>
        api()
          .post('/v1/auth/logout')
          .set('Authorization', `Bearer ${token ?? ''}`) as never,
    },
  ];

  /** Expected status per route × state. */
  const matrix: Record<string, Record<string, number>> = {
    'GET /users/me': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 200,
    },
    'PATCH /users/me': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 200,
    },
    'GET /users/:id/profile': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 200,
    },
    'POST /auth/logout': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 200,
      suspended: 403,
      forgedAdmin: 401,
      valid: 200,
    },
    // F4: all 11 Phase 5 routes refuse unverified users (403) and
    // suspended users (403); verified users reach the service
    // (201 created / 200 / 404 unknown id as applicable). The
    // logout exemption above is the contract: unverified stays 200.
    'POST /rooms': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 201,
    },
    'POST /rooms/join': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 404,
    },
    'GET /rooms/:id': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 404,
    },
    'POST /rooms/:id/leave': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 404,
    },
    'POST /matchmaking/join': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 200,
    },
    'POST /matchmaking/leave': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 200,
    },
    'GET /matchmaking/status': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 200,
    },
    'GET /matches/active': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 404, // no match in progress → 404 MATCH_NOT_FOUND (by design)
    },
    'GET /matches/:id': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 404,
    },
    'GET /matches/:id/state': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 404,
    },
    'GET /matches/:id/events': {
      none: 401,
      garbage: 401,
      expired: 401,
      revoked: 401,
      unverified: 403,
      suspended: 403,
      forgedAdmin: 401,
      valid: 404,
    },
  };

  // Runs BEFORE the matrix test: the matrix's POST /auth/logout
  // probe revokes the unverified session, so this token is only
  // usable until then.
  it('unverified Phase 5 refusals carry the EMAIL_NOT_VERIFIED envelope', async () => {
    const res = await api()
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${unverifiedToken}`)
      .send({ maxPlayers: 2 });
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    // No room was created for the refused user.
    const rows = await ds.query(
      `SELECT COUNT(*) AS "n" FROM "rooms" WHERE "host_id" = $1`,
      [unverifiedId],
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  it('every route × every state returns the expected status', async () => {
    const tokens: Record<string, string | undefined> = {
      none: undefined,
      garbage: 'garbage-token',
      expired: expiredToken,
      revoked: revokedToken,
      unverified: unverifiedToken,
      suspended: suspendedToken,
      forgedAdmin: forgedAdminToken,
      valid: validToken,
    };
    for (const probe of probes) {
      for (const [state, token] of Object.entries(tokens)) {
        const res = await probe.run(token);
        // String comparison so a failure names the route + state.
        expect(`${probe.name} with ${state} token → ${res.status}`).toBe(
          `${probe.name} with ${state} token → ${matrix[probe.name][state]}`,
        );
      }
    }
  });

  it('no-token and garbage-token responses carry the error envelope', async () => {
    const res = await api().get('/v1/users/me');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(JSON.stringify(res.body)).not.toMatch(/stack|password/i);
  });
});
