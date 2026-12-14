import {defineConfig} from 'drizzle-kit';

function resolveDrizzleDatabaseUrl(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const explicit = (env.DATABASE_URL ?? env.SQL_DSN ?? '').trim();
  if (explicit) {
    return explicit;
  }
  const host = (env.POSTGRES_HOST ?? '').trim();
  const db = (env.POSTGRES_DB ?? '').trim();
  if (!host || !db) {
    return '';
  }
  const port = (env.POSTGRES_PORT ?? '').trim() || '5432';
  const user = (env.POSTGRES_USER ?? '').trim();
  const password = env.POSTGRES_PASSWORD ?? '';
  const auth = user
    ? password !== ''
      ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}@`
      : `${encodeURIComponent(user)}@`
    : '';
  const formattedHost =
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `postgres://${auth}${formattedHost}:${port}/${encodeURIComponent(db)}`;
}

if (!process.env.DATABASE_URL && !process.env.POSTGRES_HOST) {
  try {
    process.loadEnvFile('.env.development');
  } catch {
    // Generating migrations works without .env.development or PostgreSQL credentials.
  }
}

// Drizzle Kit reads this file's default export. It collects the PostgreSQL
// table schemas from every domain service into the centralized migrations
// directory and applies them using the resolved PostgreSQL connection URL.
export default defineConfig({
  dialect: 'postgresql',
  schema: './services/*_service/domain/*.ts',
  out: './services/user_service/migrations',
  dbCredentials: {
    // Drizzle Kit reports a missing URL itself when a command needs the
    // database, so generating migrations works without one.
    url: resolveDrizzleDatabaseUrl(process.env),
  },
});
