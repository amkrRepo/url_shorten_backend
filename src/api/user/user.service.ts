import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DbService } from '../../db/db.service';
import { RedisService } from '../../redis/redis.service';
import { REDIRECT_CACHE_PREFIX } from '../urls/urls.service';
import { UsersDto } from './dto/user.dto';

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    private readonly dbService: DbService,
    private readonly redis: RedisService,
  ) {}

  async findUserByApiKey(key: string) {
    // Runs on every authenticated request (APIKeyGuard).
    return this.dbService.retryRead('findUserByApiKey', () =>
      this.dbService.users.findUnique({
        where: { api_key: key },
      }),
    );
  }

  createNewUser(dto: UsersDto) {
    // Explicit field pick: the global ValidationPipe in main.ts does not
    // enable `whitelist`, so unknown body keys would otherwise survive
    // validation and reach Prisma. Tier can only be assigned via
    // updateUserTier, never at signup.
    return this.dbService.guard('createNewUser', () =>
      this.dbService.users.create({
        data: {
          email: dto.email,
          name: dto.name,
          api_key: dto.api_key,
        },
      }),
    );
  }

  async updateUserTier(email: string, tier: 'enterprise') {
    if (tier !== 'enterprise') {
      throw new BadRequestException(
        'Only free to enterprise upgrades are supported',
      );
    }

    const user = await this.dbService.retryRead('updateUserTier', () =>
      this.dbService.users.findUnique({ where: { email } }),
    );
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.tier === 'enterprise') {
      return user;
    }

    const updated = await this.dbService.guard('updateUserTier', () =>
      this.dbService.users.update({
        where: { email },
        data: { tier: 'enterprise' },
      }),
    );

    await this.invalidateCachedRedirects(updated.id);
    return updated;
  }

  /**
   * Cached redirects store the owner's tier for the redirect rate limit.
   * Drop this user's entries so the new tier applies on the next click
   * instead of after the cache TTL.
   */
  private async invalidateCachedRedirects(userId: number): Promise<void> {
    try {
      const urls = await this.dbService.retryRead(
        'invalidateCachedRedirects',
        () =>
          this.dbService.urls.findMany({
            where: { user_id: userId },
            select: { short_code: true },
          }),
      );
      if (urls.length > 0) {
        await this.redis.unlink(
          ...urls.map((url) => REDIRECT_CACHE_PREFIX + url.short_code),
        );
      }
    } catch (error) {
      this.logger.warn(
        `Could not invalidate cached redirects for user ${userId}; the old tier applies to redirects until the cache TTL ends: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
