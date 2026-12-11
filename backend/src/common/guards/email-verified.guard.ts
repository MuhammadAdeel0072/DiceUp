import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_EMAIL_VERIFIED_KEY } from '../decorators/skip-email-verified.decorator';
import { ErrorCode } from '../errors/error-codes';
import type { RequestUser } from './request-user';

/**
 * EmailVerifiedGuard (FR-03, NFR-17). Deny-by-default: unverified
 * users can log in and resend verification (they need a session for
 * that), but are refused every online-guarded route with 403
 * EMAIL_NOT_VERIFIED. Registered globally (APP_GUARD in AuthModule,
 * after JwtAuthGuard + AccountStatusGuard, before RateLimitGuard):
 * JwtAuthGuard attaches the principal first (via JwtStrategy, which
 * re-derives `emailVerified` from a fresh DB load on every request —
 * the JWT's `email_verified` claim is informational only and never
 * trusted here), AccountStatusGuard decides suspended/blocked first,
 * and RateLimitGuard never sees an unverified request, so the
 * per-user budget is not consumed by refused calls. The single
 * exemption is @SkipEmailVerified() (POST /auth/logout only); @Public()
 * routes are safe because they carry no principal and pass through
 * below, exactly as JwtAuthGuard decides them.
 */
@Injectable()
export class EmailVerifiedGuard implements CanActivate {
  constructor(@Optional() private readonly reflector?: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ user?: RequestUser }>();
    const user = req.user;
    if (!user) return true; // No principal: JwtAuthGuard decides.
    if (
      this.reflector?.getAllAndOverride<boolean>(SKIP_EMAIL_VERIFIED_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }
    if (!user.emailVerified) {
      throw new ForbiddenException({
        code: ErrorCode.EmailNotVerified,
        message: 'Verify your email to use online features.',
      });
    }
    return true;
  }
}
