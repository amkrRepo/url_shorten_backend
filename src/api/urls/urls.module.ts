import { Module } from '@nestjs/common';
import { UrlsV1Controller, UrlsV2Controller } from './urls.controller';
import { UrlsService } from './urls.service';
import { UserModule } from '../user/user.module';
import {
  RATE_LIMIT_OPTIONS,
  RateLimitService,
  rateLimitOptionsFromEnv,
} from '../../common/rate-limit.service';
import {
  RedirectRateLimitGuard,
  ShortenRateLimitGuard,
} from './rate-limit.guard';

@Module({
  imports: [UserModule],
  controllers: [UrlsV1Controller, UrlsV2Controller],
  providers: [
    UrlsService,
    { provide: RATE_LIMIT_OPTIONS, useFactory: rateLimitOptionsFromEnv },
    RateLimitService,
    ShortenRateLimitGuard,
    RedirectRateLimitGuard,
  ],
})
export class UrlsModule {}
