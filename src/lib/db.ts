import { PrismaClient } from '@prisma/client';

declare global {
  var prisma: PrismaClient | undefined;
}

function getPrismaClient(): PrismaClient {
  // Builds may run without database credentials (for example Vercel previews).
  // Match the generated PostgreSQL client; the placeholder is never a real database.
  const dbUrl = process.env.DATABASE_URL_POOLED || process.env.DATABASE_URL || 'postgresql://build:build@localhost:5432/build';

  if (dbUrl.startsWith('postgresql:') || dbUrl.startsWith('postgres:')) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PrismaNeon } = require('@prisma/adapter-neon');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { neonConfig } = require('@neondatabase/serverless');
    if (typeof WebSocket === 'undefined') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      neonConfig.webSocketConstructor = require('ws');
    }
    const adapter = new PrismaNeon({ connectionString: dbUrl });
    return new PrismaClient({ adapter, transactionOptions: { maxWait: 30000, timeout: 30000 } });
  }

  // SQLite / Local using LibSQL adapter
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PrismaLibSql } = require('@prisma/adapter-libsql');
  const adapter = new PrismaLibSql({ url: dbUrl });
  return new PrismaClient({ adapter });
}

export const prisma: PrismaClient = globalThis.prisma ?? getPrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalThis.prisma = prisma;
}
