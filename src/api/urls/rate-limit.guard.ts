import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { AuthenticatedRequest } from '../../auth/guards/api-key.guard';
import { RateLimitService, toTier } from '../../common/rate-limit.service';
import { UrlsService } from './urls.service';

async function enforceLimit(
  rateLimit: RateLimitService,
  res: Response,
  key: string,
  limit: number,
): Promise<void> {
  const result = await rateLimit.hit(key, limit);
  if (!result) return;

  // Limit = bucket capacity, Reset = when the bucket is full again.
  res.setHeader('X-RateLimit-Limit', result.limit);
  res.setHeader('X-RateLimit-Remaining', result.remaining);
  res.setHeader('X-RateLimit-Reset', Math.ceil(result.resetAt / 1000));

  if (!result.allowed) {
    // Only one token is needed to retry, not a full bucket.
    const retryAfter = Math.max(
      1,
      Math.ceil((result.retryAt - Date.now()) / 1000),
    );
    res.setHeader('Retry-After', retryAfter);
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: `Too many requests, try again in ${retryAfter} seconds`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

@Injectable()
export class ShortenRateLimitGuard implements CanActivate {
  constructor(private readonly rateLimit: RateLimitService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const { user } = http.getRequest<AuthenticatedRequest>();
    const tier = toTier(user.tier);

    await enforceLimit(
      this.rateLimit,
      http.getResponse<Response>(),
      `shorten:user:${user.id}`,
      this.rateLimit.limitFor('shorten', tier),
    );
    return true;
  }
}

/**
 * Redirect limit per visitor IP, using the tier of the link's owner (a
 * browser following a short link sends no API key). Each owner's links get
 * their own counter per visitor, so a free owner's links can't use up the
 * budget of an enterprise owner's links. Ownerless and unknown links count
 * as free.
 */
@Injectable()
export class RedirectRateLimitGuard implements CanActivate {
  constructor(
    private readonly rateLimit: RateLimitService,
    private readonly urlsService: UrlsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const shortCode = req.query.short_code;

    // Missing or repeated short_code: let the handler return its 400.
    if (typeof shortCode !== 'string' || shortCode.length === 0) {
      return true;
    }

    const owner = await this.urlsService.getRedirectOwner(shortCode);
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';

    await enforceLimit(
      this.rateLimit,
      http.getResponse<Response>(),
      `redirect:owner:${owner.id ?? 'none'}:ip:${ip}`,
      this.rateLimit.limitFor('redirect', toTier(owner.tier)),
    );
    return true;
  }
}
