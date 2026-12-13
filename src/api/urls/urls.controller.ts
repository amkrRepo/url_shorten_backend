import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  BatchShortenDto,
  DeleteShortCode,
  ListUrlsQueryDto,
  UpdateShortCodeDto,
  UrlDetailsDto,
} from './dto/urls.dto';
import { UrlsService } from './urls.service';
import type { Response } from 'express';
import { APIKeyGuard } from '../../auth/guards/api-key.guard';
import type { AuthenticatedRequest } from '../../auth/guards/api-key.guard';
import { TierGuard } from '../../auth/guards/tier.guard';
import {
  RedirectRateLimitGuard,
  ShortenRateLimitGuard,
} from './rate-limit.guard';

const BROWSER_CACHE_MAX_AGE_SECONDS =
  Number(process.env.BROWSER_CACHE_MAX_AGE_SECONDS) || 300;

@Injectable()
abstract class UrlsController {
  constructor(readonly urlsService: UrlsService) {}

  requireShortCode(short_code: string | string[]): string {
    if (typeof short_code !== 'string' || short_code.length === 0) {
      throw new BadRequestException('short_code query parameter is required');
    }

    return short_code;
  }

  private optionalPassword(
    password: string | string[] | undefined,
  ): string | undefined {
    return typeof password === 'string' && password.length > 0
      ? password
      : undefined;
  }

  @Get('details')
  @HttpCode(HttpStatus.ACCEPTED)
  getUrlDetails(@Query('short_code') short_code: string | string[]) {
    return this.urlsService.getUrlDetails(this.requireShortCode(short_code));
  }

  @Get('redirect')
  @UseGuards(RedirectRateLimitGuard)
  async redirect(
    @Query('short_code') short_code: string | string[],
    @Query('password') password: string | string[] | undefined,
    @Res() res: Response,
  ) {
    const code = this.requireShortCode(short_code);

    const { originalUrl, cacheHit, browserCacheable } =
      await this.urlsService.resolveRedirectUrl(
        code,
        this.optionalPassword(password),
      );

    res.setHeader('X-Cache', cacheHit ? 'HIT' : 'MISS');
    res.setHeader(
      'Cache-Control',
      browserCacheable
        ? `private, max-age=${BROWSER_CACHE_MAX_AGE_SECONDS}`
        : 'no-store',
    );
    res.redirect(HttpStatus.FOUND, originalUrl);
  }

  @Get('cache-stats')
  async cacheStats() {
    return this.urlsService.getRedirectCacheStats();
  }

  @Post('cache-stats/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetCacheStats() {
    await this.urlsService.resetRedirectCacheStats();
  }
}

// Controller for v1.
@Controller({ path: 'urls', version: '1' })
export class UrlsV1Controller extends UrlsController {
  @Post('shorten')
  @HttpCode(HttpStatus.CREATED)
  async shorten(@Body() dto: UrlDetailsDto) {
    return this.urlsService.createShortUrl(dto);
  }

  // Unpaginated: v1 keeps its original response shape until it is removed.
  @Get('list')
  @UseGuards(APIKeyGuard)
  list(@Req() req: AuthenticatedRequest) {
    return this.urlsService.listUserUrls(req.user.id);
  }
}

// Controller for v2.

@Controller({ path: 'urls', version: '2' })
export class UrlsV2Controller extends UrlsController {
  @Post('shorten')
  @UseGuards(APIKeyGuard, ShortenRateLimitGuard)
  @HttpCode(HttpStatus.CREATED)
  shorten(@Body() dto: UrlDetailsDto, @Req() req: AuthenticatedRequest) {
    return this.urlsService.createShortUrl(dto, req.user.id);
  }

  @Get('list')
  @UseGuards(APIKeyGuard)
  list(@Query() query: ListUrlsQueryDto, @Req() req: AuthenticatedRequest) {
    return this.urlsService.listUserUrlsPaginated(req.user.id, query.page);
  }

  @Post('shorten/batch')
  @UseGuards(APIKeyGuard, TierGuard, ShortenRateLimitGuard)
  @HttpCode(207)
  shortenBatch(@Body() dto: BatchShortenDto, @Req() req: AuthenticatedRequest) {
    return this.urlsService.createShortUrlsBatch(dto.urls, req.user.id);
  }

  @Delete('delete')
  @UseGuards(APIKeyGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(
    @Query('short_code') short_code: string | string[],
    @Body() dto: DeleteShortCode,
    @Req() req: AuthenticatedRequest,
  ) {
    const code = this.requireShortCode(short_code);

    await this.urlsService.deleteByShortCode({
      short_code: code,
      userId: req.user.id,
      password: dto?.password,
    });
  }

  @Patch('update')
  @UseGuards(APIKeyGuard)
  @HttpCode(HttpStatus.OK)
  async update(
    @Query('short_code') short_code: string | string[],
    @Body() dto: UpdateShortCodeDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const code = this.requireShortCode(short_code);

    return this.urlsService.updateShortCode({
      short_code: code,
      new_short_code: dto.new_short_code,
      userId: req.user.id,
      password: dto.password,
      clearPassword: dto.clearPassword,
    });
  }
}
