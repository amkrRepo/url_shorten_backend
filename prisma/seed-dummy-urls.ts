// Seeds a small set of dummy rows into `urls`, all owned by one known user.
// Unlike seed.ts (bulk load with random users), this is for manual testing
// with a fixed API key.
//
// Run:   npm run db:seed:dummy
// Count: DUMMY_URL_COUNT=250 npm run db:seed:dummy   (default 100)
//
// Each run inserts a fresh set of rows; it does not remove earlier ones.
import 'dotenv/config';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { generateShortCode } from '../src/common/short-code-utils';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
});
const prisma = new PrismaClient({ adapter });

const SEED_USER = {
  id: 1,
  email: 'aman@example.com',
  name: 'aman',
  tier: 'enterprise',
  api_key: 'aman54',
};

const URL_COUNT = Number(process.env.DUMMY_URL_COUNT ?? 100);
const DAY_MS = 24 * 60 * 60 * 1000;

const SITES = [
  'https://github.com',
  'https://developer.mozilla.org/en-US/docs',
  'https://www.postgresql.org/docs',
  'https://docs.nestjs.com',
  'https://www.prisma.io/docs',
  'https://news.ycombinator.com',
  'https://en.wikipedia.org/wiki',
  'https://www.youtube.com/watch',
];

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * DAY_MS);
}

async function ensureSeedUser(): Promise<number> {
  const existing = await prisma.users.findUnique({
    where: { email: SEED_USER.email },
  });

  if (existing) {
    if (existing.id !== SEED_USER.id) {
      throw new Error(
        `${SEED_USER.email} exists with id ${existing.id}, expected ${SEED_USER.id}. Refusing to continue.`,
      );
    }
    console.log(`Using existing user id ${existing.id} (${existing.email}).`);
    return existing.id;
  }

  // Insert with an explicit id, then move the sequence past it so the
  // next autoincrement insert doesn't collide with id 1.
  const created = await prisma.users.create({ data: SEED_USER });
  await prisma.$executeRaw`
    SELECT setval(pg_get_serial_sequence('users', 'id'), (SELECT MAX(id) FROM users))
  `;
  console.log(`Created user id ${created.id} (${created.email}).`);
  return created.id;
}

function buildRows(userId: number) {
  return Array.from({ length: URL_COUNT }, (_, i) => {
    const createdAt = daysAgo(randomInt(0, 60));
    const visits = randomInt(0, 500);

    // ~10% soft-deleted so `WHERE deleted_at IS NULL` has something to filter.
    const isDeleted = Math.random() < 0.1;

    // ~20% get an expiry date: half already expired, half in the future.
    let expiryDate: Date | null = null;
    if (Math.random() < 0.2) {
      expiryDate =
        Math.random() < 0.5
          ? daysAgo(randomInt(1, 30))
          : new Date(Date.now() + randomInt(1, 90) * DAY_MS);
    }

    return {
      original_url: `${SITES[i % SITES.length]}/dummy-${Date.now()}-${i}`,
      short_code: generateShortCode(),
      user_id: userId,
      created_at: createdAt,
      updated_at: createdAt,
      visit_count: visits,
      last_accessed_at:
        visits > 0
          ? new Date(createdAt.getTime() + randomInt(0, DAY_MS))
          : null,
      deleted_at: isDeleted ? true : null,
      expiry_date: expiryDate,
    };
  });
}

async function main() {
  const userId = await ensureSeedUser();
  const rows = buildRows(userId);

  // skipDuplicates guards against a rare short_code collision; the count
  // below reports how many rows were actually inserted.
  const result = await prisma.urls.createMany({
    data: rows,
    skipDuplicates: true,
  });

  const deleted = rows.filter((r) => r.deleted_at).length;
  const withExpiry = rows.filter((r) => r.expiry_date).length;
  console.log(
    `Inserted ${result.count}/${URL_COUNT} urls for user ${userId} ` +
      `(~${deleted} soft-deleted, ~${withExpiry} with expiry_date).`,
  );
}

main()
  .catch((error) => {
    console.error('Dummy URL seed failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
