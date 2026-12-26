import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { isURL } from 'class-validator';
import { DbService } from '../../db/db.service';
import { RedisService } from '../../redis/redis.service';
import { Prisma } from '../../../generated/prisma/client';
import type { UrlDetailsDto } from './dto/urls.dto';
import type { urlsModel } from 'generated/prisma/models/urls';
import { generateShortCode } from '../../common/short-code-utils';
import { hashPassword, verifyPassword } from '../../common/password-utils';
import { backoffDelay } from '../../common/retry';

const MAX_GENERATION_ATTEMPTS = 5;

export const VISIT_FLUSH_INTERVAL_MS = 10000;
const VISIT_FLUSH_MAX_CODES = 500;
/** Longest wait between flushes while they keep failing. */
export const VISIT_FLUSH_MAX_BACKOFF_MS = 5 * 60_000;
/**
 * Most short_codes held in memory, counting buffered ones and ones in a
 * flush that's running. While the DB is down nothing leaves the buffer, so
 * without a cap it would grow until the process runs out of memory. Once
 * full, visits to short_codes not already buffered are dropped (and counted).
 */
export const VISIT_BUFFER_MAX_CODES = 100_000;

export const REDIRECT_CACHE_PREFIX = 'redirect:';
const REDIRECT_CACHE_MAX_TTL_MS =
  Number(process.env.REDIRECT_CACHE_TTL_SECONDS ?? 86400) * 1000;

interface PendingVisits {
  count: number;
  lastAccessedAt: Date;
}

/** Who created a short link; their tier sets the link's redirect limit. */
export interface RedirectOwner {
  id: number | null;
  tier: string | null;
}

interface CachedRedirect {
  originalUrl: string;
  browserCacheable: boolean;
  // Cached so the redirect rate limit doesn't need a DB query per click.
  owner: RedirectOwner;
}

export interface RedirectResolution {
  originalUrl: string;
  cacheHit: boolean;
  browserCacheable: boolean;
}

export interface RedirectCacheStats {
  enabled: boolean;
  hits: number;
  misses: number;
  hitRatio: number;
  size: number;
}

export interface BatchShortenSuccess extends urlsModel {
  index: number;
}

export interface BatchShortenFailure {
  index: number;
  original_url: string;
  message: string;
}

export interface BatchShortenResult {
  total: number;
  successful: BatchShortenSuccess[];
  failed: BatchShortenFailure[];
}

// Password field is removed from urlsModel
export type PublicUrl = Omit<urlsModel, 'password'> & {
  has_password: boolean;
};

export const URLS_PAGE_SIZE = 10;

export interface PaginatedUrls {
  data: PublicUrl[];
  pagination: {
    page: number;
    page_size: number;
    total_items: number;
    total_pages: number;
    has_next_page: boolean;
    has_previous_page: boolean;
  };
}

@Injectable()
export class UrlsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UrlsService.name);

  private readonly redirectCacheEnabled =
    process.env.REDIRECT_CACHE_ENABLED !== 'false';

  private cacheHits = 0;
  private cacheMisses = 0;

  /** short_code -> visits not yet written to the DB. */
  private visitBuffer = new Map<string, PendingVisits>();
  private flushTimer?: NodeJS.Timeout;
  private inFlightFlush: Promise<void> | null = null;
  /** Size of the batch inFlightFlush is writing (0 when none is running). */
  private inFlightCodes = 0;
  private consecutiveFlushFailures = 0;
  /** Visits dropped because the buffer was full, since the last good flush. */
  private droppedVisits = 0;
  private stopped = false;

  constructor(
    private readonly dbService: DbService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit() {
    this.scheduleNextFlush();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.flushTimer);

    await this.inFlightFlush;
    await this.flushVisits();

    if (this.visitBuffer.size > 0) {
      this.logger.error(
        `Shutting down with ${this.visitBuffer.size} short_code(s) of unflushed visits`,
      );
    }
  }

  async getUrlDetails(short_code: string) {
    const urlDetails = await this.dbService.retryRead('getUrlDetails', () =>
      this.dbService.urls.findUnique({
        where: { short_code },
      }),
    );

    if (!urlDetails || urlDetails.deleted_at) {
      throw new NotFoundException('URL not found');
    }

    if (this.isExpired(urlDetails.expiry_date)) {
      throw new GoneException('This URL has expired');
    }

    return urlDetails;
  }

  private toPublicUrl({ password, ...url }: urlsModel): PublicUrl {
    return { ...url, has_password: password !== null };
  }

  /** v1: every URL in one response. Kept unpaginated for v1 compatibility. */
  async listUserUrls(userId: number): Promise<PublicUrl[]> {
    const urls = await this.dbService.retryRead('listUserUrls', () =>
      this.dbService.urls.findMany({
        where: { user_id: userId, deleted_at: null },
        orderBy: { created_at: 'desc' },
      }),
    );

    return urls.map((url) => this.toPublicUrl(url));
  }

  /** v2: one page of the user's URLs, newest first, URLS_PAGE_SIZE per page. */
  async listUserUrlsPaginated(
    userId: number,
    page: number,
  ): Promise<PaginatedUrls> {
    const where = { user_id: userId, deleted_at: null };

    // Count and page read in one transaction so the totals match the page.
    // A retry reruns the whole transaction, never one query inside it.
    const [totalItems, urls] = await this.dbService.retryRead(
      'listUserUrlsPaginated',
      () =>
        this.dbService.$transaction([
          this.dbService.urls.count({ where }),
          this.dbService.urls.findMany({
            where,
            // id breaks ties between equal created_at values, so a row can't
            // show up on two pages or be skipped between requests.
            orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * URLS_PAGE_SIZE,
            take: URLS_PAGE_SIZE,
          }),
        ]),
    );

    const totalPages = Math.ceil(totalItems / URLS_PAGE_SIZE);

    return {
      data: urls.map((url) => this.toPublicUrl(url)),
      pagination: {
        page,
        page_size: URLS_PAGE_SIZE,
        total_items: totalItems,
        total_pages: totalPages,
        has_next_page: page < totalPages,
        has_previous_page: page > 1,
      },
    };
  }

  /**
   * v2 for users outside the pagination rollout: the same response shape as
   * listUserUrlsPaginated, but every URL is on page 1 (later pages are empty),
   * so clients handle one shape whichever cohort they are in.
   */
  async listUserUrlsSinglePage(
    userId: number,
    page: number,
  ): Promise<PaginatedUrls> {
    const urls = await this.listUserUrls(userId);
    const totalPages = urls.length === 0 ? 0 : 1;

    return {
      data: page === 1 ? urls : [],
      pagination: {
        page,
        page_size: urls.length,
        total_items: urls.length,
        total_pages: totalPages,
        has_next_page: page < totalPages,
        has_previous_page: page > 1,
      },
    };
  }

  async createShortUrl(
    dto: UrlDetailsDto,
    userId?: number,
  ): Promise<urlsModel> {
    if (this.isExpired(dto.expiry_date)) {
      throw new GoneException('This URL has expired');
    }

    const expiry_date = dto.expiry_date ? new Date(dto.expiry_date) : null;

    const custom_code = dto.custom_code;
    if (custom_code) {
      try {
        return await this.dbService.guard('createShortUrl', () =>
          this.dbService.urls.create({
            data: {
              original_url: dto.original_url,
              short_code: custom_code,
              user_id: userId ?? null,
              expiry_date,
            },
          }),
        );
      } catch (error) {
        if (this.isUniqueConstraintViolation(error)) {
          throw new ConflictException(
            `custom_code "${custom_code}" is already taken`,
          );
        }
        throw error;
      }
    }

    return this.createGeneratedUrl(dto.original_url, userId, expiry_date);
  }

  async createShortUrlsBatch(
    urls: string[],
    userId?: number,
  ): Promise<BatchShortenResult> {
    const successful: BatchShortenSuccess[] = [];
    const failed: BatchShortenFailure[] = [];

    for (const [index, original_url] of urls.entries()) {
      if (!isURL(original_url)) {
        failed.push({
          index,
          original_url,
          message: 'original_url is not a valid URL',
        });
        continue;
      }

      try {
        const url = await this.createGeneratedUrl(original_url, userId, null);
        successful.push({ index, ...url });
      } catch (error) {
        failed.push({
          index,
          original_url,
          message: this.failureMessage(error),
        });
      }
    }

    return { total: urls.length, successful, failed };
  }

  private async createGeneratedUrl(
    original_url: string,
    userId?: number,
    expiry_date: Date | null = null,
  ): Promise<urlsModel> {
    let lastError: unknown;

    for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt++) {
      const short_code = generateShortCode();
      try {
        return await this.dbService.guard('createGeneratedUrl', () =>
          this.dbService.urls.create({
            data: {
              original_url,
              short_code,
              user_id: userId ?? null,
              expiry_date,
            },
          }),
        );
      } catch (error) {
        if (!this.isUniqueConstraintViolation(error)) {
          // Not a collision: a real DB error (500) or an open circuit (503).
          throw error;
        }

        lastError = error;
      }
    }

    throw lastError;
  }

  private failureMessage(error: unknown): string {
    return error instanceof HttpException
      ? error.message
      : 'Failed to shorten the URL';
  }

  async findByShortCode(short_code: string, password?: string) {
    const url = await this.dbService.retryRead('findByShortCode', () =>
      this.dbService.urls.findFirst({
        where: { short_code, deleted_at: null },
        include: { user: { select: { tier: true } } },
      }),
    );

    if (!url) {
      throw new NotFoundException(
        `No URL found for short_code "${short_code}"`,
      );
    }

    if (this.isExpired(url.expiry_date)) {
      throw new GoneException('This URL has expired');
    }

    await this.assertPasswordMatches(url, password);

    this.recordVisit(short_code);

    return url;
  }

  async resolveRedirectUrl(
    short_code: string,
    password?: string,
  ): Promise<RedirectResolution> {
    if (this.redirectCacheEnabled) {
      const cached = await this.readCachedRedirect(short_code);
      if (cached) {
        this.cacheHits++;
        this.recordVisit(short_code);
        return { ...cached, cacheHit: true };
      }
    }

    this.cacheMisses++;
    const url = await this.findByShortCode(short_code, password);

    const browserCacheable = !url.password && !url.expiry_date;

    if (this.redirectCacheEnabled && !url.password) {
      await this.writeCachedRedirect(
        short_code,
        {
          originalUrl: url.original_url,
          browserCacheable,
          owner: { id: url.user_id, tier: url.user?.tier ?? null },
        },
        url.expiry_date,
      );
    }

    return {
      originalUrl: url.original_url,
      cacheHit: false,
      browserCacheable,
    };
  }

  /**
   * Owner of a short link, for the redirect rate limit. Reads the redirect
   * cache first and only queries the DB on a miss. Doesn't touch hit/miss
   * stats or visit counts. Unknown links return an ownerless result (free
   * tier), so requests for missing codes are rate limited too.
   */
  async getRedirectOwner(short_code: string): Promise<RedirectOwner> {
    if (this.redirectCacheEnabled) {
      const cached = await this.readCachedRedirect(short_code);
      if (cached) {
        return cached.owner;
      }
    }

    const url = await this.dbService.retryRead('getRedirectOwner', () =>
      this.dbService.urls.findFirst({
        where: { short_code, deleted_at: null },
        select: { user_id: true, user: { select: { tier: true } } },
      }),
    );
    return { id: url?.user_id ?? null, tier: url?.user?.tier ?? null };
  }

  async getRedirectCacheStats(): Promise<RedirectCacheStats> {
    const total = this.cacheHits + this.cacheMisses;
    return {
      enabled: this.redirectCacheEnabled,
      hits: this.cacheHits,
      misses: this.cacheMisses,
      hitRatio: total === 0 ? 0 : this.cacheHits / total,
      size: (await this.scanRedirectCacheKeys()).length,
    };
  }

  async resetRedirectCacheStats(): Promise<void> {
    this.cacheHits = 0;
    this.cacheMisses = 0;

    const keys = await this.scanRedirectCacheKeys();
    if (keys.length > 0) {
      await this.redis.unlink(...keys);
    }
  }

  private async readCachedRedirect(
    short_code: string,
  ): Promise<CachedRedirect | null> {
    try {
      const raw = await this.redis.get(REDIRECT_CACHE_PREFIX + short_code);
      if (!raw) return null;
      const entry = JSON.parse(raw) as Partial<CachedRedirect>;
      // Entries cached before owners were stored have no owner: treat them
      // as a miss so they're rewritten with one.
      return entry.owner ? (entry as CachedRedirect) : null;
    } catch (error) {
      this.logger.warn(
        `Redirect cache read failed for "${short_code}": ${this.errorMessage(error)}`,
      );
      return null;
    }
  }

  private async writeCachedRedirect(
    short_code: string,
    entry: CachedRedirect,
    expiry_date: Date | string | null,
  ): Promise<void> {
    const expiresAt = this.expiresAt(expiry_date);
    const ttlMs = Math.min(
      REDIRECT_CACHE_MAX_TTL_MS,
      expiresAt === null ? Infinity : expiresAt.getTime() - Date.now(),
    );

    if (ttlMs <= 0) {
      return;
    }

    try {
      await this.redis.set(
        REDIRECT_CACHE_PREFIX + short_code,
        JSON.stringify(entry),
        'PX',
        ttlMs,
      );
    } catch (error) {
      this.logger.warn(
        `Redirect cache write failed for "${short_code}": ${this.errorMessage(error)}`,
      );
    }
  }

  private async invalidateCachedRedirect(short_code: string): Promise<void> {
    try {
      await this.redis.del(REDIRECT_CACHE_PREFIX + short_code);
    } catch (error) {
      this.logger.error(
        `Could not invalidate cached redirect for "${short_code}"; it may be served until its TTL ends`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private async scanRedirectCacheKeys(): Promise<string[]> {
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await this.redis.scan(
        cursor,
        'MATCH',
        `${REDIRECT_CACHE_PREFIX}*`,
        'COUNT',
        1000,
      );
      keys.push(...batch);
      cursor = next;
    } while (cursor !== '0');
    return keys;
  }

  private recordVisit(short_code: string): void {
    if (
      !this.visitBuffer.has(short_code) &&
      this.visitBuffer.size + this.inFlightCodes >= VISIT_BUFFER_MAX_CODES
    ) {
      if (this.droppedVisits === 0) {
        this.logger.warn(
          `Visit buffer is full (${VISIT_BUFFER_MAX_CODES} short_codes) while flushes are failing; dropping visits to new short_codes until a flush succeeds`,
        );
      }
      this.droppedVisits++;
      return;
    }

    this.addVisits(short_code, 1, new Date());

    // Size-triggered flushes only while the DB is healthy. After a failure,
    // the backoff in scheduleNextFlush decides when to try again.
    if (
      this.visitBuffer.size >= VISIT_FLUSH_MAX_CODES &&
      !this.inFlightFlush &&
      this.consecutiveFlushFailures === 0
    ) {
      void this.flushVisits();
    }
  }

  /**
   * Flushes every VISIT_FLUSH_INTERVAL_MS while flushes succeed. After a
   * failure the wait doubles each time (about 20s, 40s, 80s ... up to
   * VISIT_FLUSH_MAX_BACKOFF_MS). It's jittered so instances don't all retry
   * together, and the next success resets it. That way a struggling DB isn't
   * sent the same ever-growing UPDATE every 10 seconds.
   */
  private scheduleNextFlush(): void {
    if (this.stopped) {
      return;
    }

    const delay =
      this.consecutiveFlushFailures === 0
        ? VISIT_FLUSH_INTERVAL_MS
        : backoffDelay(this.consecutiveFlushFailures, {
            baseDelayMs: VISIT_FLUSH_INTERVAL_MS * 2,
            maxDelayMs: VISIT_FLUSH_MAX_BACKOFF_MS,
            jitter: 'equal',
          });

    this.flushTimer = setTimeout(() => {
      void this.flushVisits().finally(() => this.scheduleNextFlush());
    }, delay);
    // Don't keep the process alive just for the flush timer.
    this.flushTimer.unref();
  }

  private addVisits(short_code: string, count: number, at: Date): void {
    const pending = this.visitBuffer.get(short_code);

    if (!pending) {
      this.visitBuffer.set(short_code, { count, lastAccessedAt: at });
      return;
    }

    pending.count += count;
    if (at > pending.lastAccessedAt) {
      pending.lastAccessedAt = at;
    }
  }

  flushVisits(): Promise<void> {
    if (this.inFlightFlush) {
      return this.inFlightFlush;
    }
    if (this.visitBuffer.size === 0) {
      return Promise.resolve();
    }

    const batch = this.visitBuffer;
    this.visitBuffer = new Map();
    this.inFlightCodes = batch.size;

    this.inFlightFlush = this.writeVisits(batch)
      .then(() => {
        this.consecutiveFlushFailures = 0;
        if (this.droppedVisits > 0) {
          this.logger.error(
            `Dropped ${this.droppedVisits} visit(s) while the visit buffer was full`,
          );
          this.droppedVisits = 0;
        }
      })
      .catch((error: unknown) => {
        this.consecutiveFlushFailures++;
        // Not capped: these codes were already counted against
        // VISIT_BUFFER_MAX_CODES while in flight.
        for (const [code, { count, lastAccessedAt }] of batch) {
          this.addVisits(code, count, lastAccessedAt);
        }
        this.logger.error(
          `Visit flush failed for ${batch.size} short_code(s) (${this.consecutiveFlushFailures} in a row); will retry with backoff`,
          error instanceof Error ? error.stack : String(error),
        );
      })
      .finally(() => {
        this.inFlightFlush = null;
        this.inFlightCodes = 0;
      });

    return this.inFlightFlush;
  }

  private async writeVisits(batch: Map<string, PendingVisits>): Promise<void> {
    const rows = Prisma.join(
      [...batch].map(
        ([code, { count, lastAccessedAt }]) =>
          Prisma.sql`(${code}::varchar, ${count}::int, (${lastAccessedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC'))`,
      ),
    );

    await this.dbService.$executeRaw`
      UPDATE urls AS u
      SET visit_count = u.visit_count + v.visits,
          last_accessed_at = GREATEST(u.last_accessed_at, v.last_accessed_at)
      FROM (VALUES ${rows}) AS v(short_code, visits, last_accessed_at)
      WHERE u.short_code = v.short_code
        AND u.deleted_at IS NULL
    `;
  }

  private async assertPasswordMatches(
    url: Pick<urlsModel, 'short_code' | 'password'>,
    password?: string,
  ): Promise<void> {
    if (!url.password) {
      return;
    }

    if (!password) {
      throw new ForbiddenException(
        `short_code "${url.short_code}" is password protected`,
      );
    }

    const matches = await verifyPassword(password, url.password);
    if (!matches) {
      throw new ForbiddenException('Incorrect password');
    }
  }

  async deleteByShortCode({
    short_code,
    userId,
    password,
  }: {
    short_code: string;
    userId: number;
    password?: string;
  }): Promise<void> {
    // Only this lookup is retried; the update below is a write.
    const url = await this.dbService.retryRead('deleteByShortCode', () =>
      this.dbService.urls.findFirst({
        where: { short_code, deleted_at: null },
      }),
    );

    if (!url) {
      throw new NotFoundException(
        `No URL found for short_code "${short_code}"`,
      );
    }

    if (url.user_id !== userId) {
      throw new ForbiddenException('You are not allowed to delete this URL');
    }

    await this.assertPasswordMatches(url, password);

    try {
      await this.dbService.guard('deleteByShortCode', () =>
        this.dbService.urls.update({
          where: { id: url.id },
          data: { deleted_at: true },
        }),
      );
    } catch (error) {
      if (this.isRecordNotFoundError(error)) {
        throw new NotFoundException(
          `No URL found for short_code "${short_code}"`,
        );
      }
      throw error;
    }

    await this.invalidateCachedRedirect(short_code);
  }

  async updateShortCode({
    short_code,
    new_short_code,
    userId,
    password,
    clearPassword,
  }: {
    short_code: string;
    new_short_code: string;
    userId: number;
    password?: string;
    clearPassword?: boolean;
  }): Promise<urlsModel> {
    // Only this lookup is retried; the update below is a write.
    const url = await this.dbService.retryRead('updateShortCode', () =>
      this.dbService.urls.findFirst({
        where: { short_code, deleted_at: null },
      }),
    );

    if (!url) {
      throw new NotFoundException(
        `No URL found for short_code "${short_code}"`,
      );
    }

    if (url.user_id !== userId) {
      throw new ForbiddenException('You are not allowed to update this URL');
    }

    if (password && clearPassword) {
      throw new BadRequestException(
        'password and clearPassword cannot be used together',
      );
    }

    const changesCode = url.short_code !== new_short_code;
    const changesPassword = Boolean(password) || clearPassword === true;

    if (!changesCode && !changesPassword) {
      return url;
    }

    const data: {
      short_code?: string;
      password?: string | null;
      updated_at: Date;
    } = { updated_at: new Date() };

    if (changesCode) {
      data.short_code = new_short_code;
    }

    if (clearPassword) {
      data.password = null;
    } else if (password) {
      data.password = await hashPassword(password);
    }

    try {
      const updated = await this.dbService.guard('updateShortCode', () =>
        this.dbService.urls.update({
          where: { id: url.id },
          data,
        }),
      );

      // The old code may now be renamed or newly password protected.
      await this.invalidateCachedRedirect(short_code);

      return updated;
    } catch (error) {
      if (this.isUniqueConstraintViolation(error)) {
        throw new ConflictException(
          `custom_code "${new_short_code}" is already taken`,
        );
      }
      if (this.isRecordNotFoundError(error)) {
        throw new NotFoundException(
          `No URL found for short_code "${short_code}"`,
        );
      }
      throw error;
    }
  }

  private isExpired(expiry_date?: Date | string | null): boolean {
    const expiresAt = this.expiresAt(expiry_date);
    return expiresAt !== null && Date.now() >= expiresAt.getTime();
  }

  private expiresAt(expiry_date?: Date | string | null): Date | null {
    if (!expiry_date) {
      return null;
    }

    const expiry =
      typeof expiry_date === 'string' ? new Date(expiry_date) : expiry_date;

    if (Number.isNaN(expiry.getTime())) {
      return null;
    }

    const endOfExpiryDay = new Date(expiry);
    endOfExpiryDay.setHours(0, 0, 0, 0);
    endOfExpiryDay.setDate(endOfExpiryDay.getDate() + 1);
    return endOfExpiryDay;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private isUniqueConstraintViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    );
  }

  private isRecordNotFoundError(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2025'
    );
  }
}
