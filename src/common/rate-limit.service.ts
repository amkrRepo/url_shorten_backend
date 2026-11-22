import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';

export interface RateLimitOptions {
  limit: number;
  windowMs: number;
}

export const RATE_LIMIT_OPTIONS = Symbol('RATE_LIMIT_OPTIONS');

export const rateLimitOptionsFromEnv = (): RateLimitOptions => ({
  limit: Number(process.env.RATE_LIMIT_MAX) || 100,
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
});

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

interface Window {
  count: number;
  start: number;
}

@Injectable()
export class RateLimitService implements OnModuleDestroy {
  private readonly windows = new Map<string, Window>();
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(
    @Inject(RATE_LIMIT_OPTIONS) private readonly options: RateLimitOptions,
  ) {
    this.cleanupTimer = setInterval(() => this.cleanup(), options.windowMs);
    this.cleanupTimer.unref();
  }

  hit(key: string): RateLimitResult {
    const now = Date.now();
    const { limit, windowMs } = this.options;

    let window = this.windows.get(key);
    if (!window || now - window.start >= windowMs) {
      window = { count: 0, start: now };
      this.windows.set(key, window);
    }

    const resetAt = window.start + windowMs;

    if (window.count >= limit) {
      return { allowed: false, limit, remaining: 0, resetAt };
    }

    window.count++;
    return { allowed: true, limit, remaining: limit - window.count, resetAt };
  }

  cleanup() {
    const now = Date.now();
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.options.windowMs) {
        this.windows.delete(key);
      }
    }
  }

  get size() {
    return this.windows.size;
  }

  onModuleDestroy() {
    clearInterval(this.cleanupTimer);
  }
}
