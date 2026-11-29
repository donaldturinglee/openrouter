import {defineConfig} from 'drizzle-kit';

// Drizzle Kit reads this file's default export. It collects the PostgreSQL
// table schemas from every domain service into the centralized migrations
// directory and applies them to DATABASE_URL without named prepared statements.
export default defineConfig({
  dialect: 'postgresql',
  schema: './services/*_service/domain/*.ts',
  out: './services/user_service/migrations',
  dbCredentials: {
    // Drizzle Kit reports a missing URL itself when a command needs the
    // database, so generating migrations works without one.
    url: process.env.DATABASE_URL!,
  },
});
