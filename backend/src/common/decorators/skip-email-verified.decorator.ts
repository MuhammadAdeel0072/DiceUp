import { SetMetadata } from '@nestjs/common';

export const SKIP_EMAIL_VERIFIED_KEY = 'skipEmailVerified';

/**
 * Marks a route as exempt from the global EmailVerifiedGuard
 * (NFR-17, deny-by-default). The ONLY exemption is POST /auth/logout:
 * an unverified user must be able to end their session. Every other
 * authenticated route requires a verified email; @Public() routes
 * never reach the guard's principal check anyway (no user attached).
 */
export const SkipEmailVerified = (): MethodDecorator & ClassDecorator =>
  SetMetadata(SKIP_EMAIL_VERIFIED_KEY, true);
