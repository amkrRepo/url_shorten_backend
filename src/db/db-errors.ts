/**
 * Decides whether a database error is transient, meaning it will probably
 * succeed if tried again shortly. Lost connections, timeouts, deadlocks and
 * too many open connections are transient. Constraint violations, missing
 * records, bad input and auth failures are not: they fail the same way every
 * time.
 *
 * With the pg driver adapter (Prisma 7), the same failure can show up in more
 * than one form, so each of them is checked:
 *  - model queries: a Prisma code, e.g. P1001 when the server can't be reached
 *  - raw queries ($queryRaw, $executeRaw): P2010, with the reason in
 *    `meta.driverAdapterError.cause.kind` (e.g. "DatabaseNotReachable")
 *  - Postgres errors the adapter has no name for: P2039, with the SQLSTATE in
 *    `meta.driverAdapterError.cause.originalCode`
 *  - errors from node-postgres or the socket that arrive unwrapped
 */

/** Prisma error codes for transient failures. */
const TRANSIENT_PRISMA_CODES = new Set([
  'P1001', // can't reach database server
  'P1002', // database server reached but timed out
  'P1008', // operation timed out
  'P1017', // server closed the connection
  'P2024', // timed out waiting for a connection from the pool
  'P2034', // write conflict or deadlock, retry the transaction
  'P2037', // too many database connections open
]);

/** Driver adapter error kinds for transient failures (see @prisma/adapter-pg). */
const TRANSIENT_ADAPTER_KINDS = new Set([
  'DatabaseNotReachable',
  'SocketTimeout',
  'ConnectionClosed',
  'TransactionWriteConflict',
  'TooManyConnections',
]);

/** Postgres SQLSTATEs for transient failures. */
const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (server still starting up)
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
]);

/** Node socket error codes for transient failures. */
const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
]);

/** node-postgres throws these as plain Errors with no code. */
const TRANSIENT_PG_MESSAGES =
  /Connection terminated|timeout exceeded when trying to connect/i;

const TRANSIENT_CODES = new Set([
  ...TRANSIENT_PRISMA_CODES,
  ...TRANSIENT_SQLSTATES,
  ...TRANSIENT_SOCKET_CODES,
]);

interface ErrorLike {
  code?: unknown;
  kind?: unknown;
  originalCode?: unknown;
  message?: unknown;
  cause?: unknown;
  meta?: { driverAdapterError?: unknown };
}

const isObject = (value: unknown): value is ErrorLike =>
  typeof value === 'object' && value !== null;

const isTransientCode = (value: unknown) =>
  typeof value === 'string' && TRANSIENT_CODES.has(value);

/**
 * One-line summary for log messages. Prisma messages span several lines
 * ("Invalid `prisma.urls.findFirst()` invocation: ...") and the reason is on
 * the last one, so keep that line and the error code.
 */
export function describeDbError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const lines = error.message
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const reason = lines.at(-1) ?? error.name;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${code}: ${reason}` : reason;
}

/** True if `error` is a database failure that is worth retrying. */
export function isTransientDbError(error: unknown): boolean {
  // Walk the error and everything it wraps (`meta.driverAdapterError`,
  // `cause`), with a depth limit in case of cycles.
  const pending: unknown[] = [error];
  for (let seen = 0; pending.length > 0 && seen < 10; seen++) {
    const current = pending.shift();
    if (!isObject(current)) continue;

    if (
      isTransientCode(current.code) ||
      isTransientCode(current.originalCode) ||
      (typeof current.kind === 'string' &&
        TRANSIENT_ADAPTER_KINDS.has(current.kind)) ||
      (typeof current.message === 'string' &&
        TRANSIENT_PG_MESSAGES.test(current.message))
    ) {
      return true;
    }

    pending.push(current.meta?.driverAdapterError, current.cause);
  }
  return false;
}
