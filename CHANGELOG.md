# Changelog

All notable changes of the project written down here.

## [Unreleased]

### Added

- Retries with exponential backoff and jitter for transient database errors (connection lost or refused, timeouts, full connection pool, deadlocks). Only reads are retried: looking up an API key, resolving a redirect, listing urls, and the lookups before an update or delete. Writes are never retried, since a write that failed after committing would be applied twice. Defaults are 3 attempts with waits of up to 50ms then 100ms, configurable with `DB_RETRY_MAX_ATTEMPTS`, `DB_RETRY_BASE_DELAY_MS` and `DB_RETRY_MAX_DELAY_MS`. Each retry logs a warning and adds a Sentry breadcrumb
- On startup the app pings the database with backoff (up to `DB_STARTUP_MAX_ATTEMPTS`, about 8s) so it waits for a database that is still starting. If the database is still unreachable it starts anyway and logs an error, same as before
- Circuit breaker for database calls. After 3 calls in a row fail with a transient error, the app stops calling the database for 10 seconds and answers **503 Service Unavailable** with a `Retry-After` header instead of a slow 500. After the cooldown, one trial call goes through: if it succeeds the circuit closes, if it fails it stays open for another 10 seconds. Reads and writes both go through it; a read counts once, after its retries. Errors like a duplicate key mean the database answered, so they don't count. `/health`, the startup ping and the visit flush skip the breaker. Each app instance has its own breaker. Configurable with `DB_CIRCUIT_FAILURE_THRESHOLD` and `DB_CIRCUIT_COOLDOWN_MS`. Opening the circuit logs an error and sends one Sentry event

### Changed

- While the database circuit is open, request logs are skipped instead of each request waiting for a log write that will fail
- Visit count flushes back off after a failure: instead of retrying every 10s, the wait doubles (about 20s, 40s, 80s ... up to 5 minutes) and goes back to 10s after the next successful flush
- The in-memory visit buffer now holds at most 100,000 short_codes. While flushes are failing and the buffer is full, visits to short_codes that aren't already buffered are dropped, and the number dropped is logged once a flush succeeds. Previously the buffer could grow without limit during a long database outage

## [4.0.0] - 2026-12-14

### Added

- Feature flags with gradual rollouts. Each flag has a rollout percentage (0-100) stored in Redis under `feature:<flag>:rollout`, and a user is always in or out of the same percentage (bucketed by user id). Change it without a deploy with `npm run flag -- <flag> <percent>`, `0` is the kill switch. A missing value, or Redis being down before any value was read, means off
- `X-Feature-Paginated-List: on|off` response header on `GET /api/v2/urls/list`, and a `feature.paginated_url_list` Sentry tag, to tell the two groups apart

### Changed

- **Breaking:** `GET /api/v2/urls/list` is now paginated, 10 urls per page, newest first. Use `?page=N` to pick a page (default 1). Pagination is being rolled out gradually behind the `paginated_url_list` flag: users outside the rollout get all their urls on page 1 (`page_size` = `total_items`, later pages are empty) until the flag reaches 100%
- **Breaking:** The v2 list response changed from a plain array to `{ data: [...], pagination: {...} }` for every user, in or out of the rollout. The `pagination` object has `page`, `page_size`, `total_items`, `total_pages`, `has_next_page` and `has_previous_page`
- **Breaking:** The v2 list endpoint now returns 400 for an invalid `page` (not a whole number or less than 1) and for unknown query params like `?limit=50`
- `GET /api/v1/urls/list` is unchanged and still returns every url as a plain array

## [3.0.0] - 2026-10-25

### Added

- Upgraded the codebase into 2 versions, v1 for legacy routes and v2 for new ones

## [2.6.0] - 2026-10-18

### Added

- Created a custom decorator for timed middleware (Getting idea about the time taken by a req res cycle)
- Implemented sentry and created observability middleware

## [2.5.1] - 2026-10-17

### Changed

- Simplified the blacklist middleware logic

## [2.5.0] - 2026-10-17

### Added

- Implemented multiple middlewares
- Implemented Request log middleware by creating a new schema for it
- Implemented a middleware for blacklisting the user

## [2.4.1] - 2026-10-08

### Changed

- Refactored the test file of the url

## [2.4.0] - 2026-10-08

### Added

- Implemented adding passwords for updating or deleting short_codes
- Implemented creation and fetch of list of urls specific to a user
- Created an endpoint "/health"

## [2.3.0] - 2026-10-06

### Added

- Implemented few new updates with respect to short_codes.

## [2.2.0] - 2026-10-04

### Added

- Implemented features like adding expiry date and multiple short_codes in batches.
- Created feature of tier, Which can be upgraded from free to enterprise.
- Wrote tests for all features

## [2.1.0] - 2026-10-03

### Added

- Implemented user module
- Implemented new feature of auth using api-key for multiple url operations
- Altered the urls table with expiry_date column.
- Wrote tests for above features

## [2.0.0] - 2026-09-30

### Added

- Created v2
- Implemented Users Schema, Joined with Urls Schema.

## [1.1.0] - 2026-09-28

### Added

- Implemented features like visit_count and last_accessed_at
- Did schema changes
- Removed the unique constraint from original_url
- Built feature of multiple short_codes for single url

## [1.0.1] - 2026-09-22

### Changed

- Fixed module import of the prisma client
- Fixed module imports of generate short_code function

## [1.0.0] - 2026-09-22

### Added

- Created v1
