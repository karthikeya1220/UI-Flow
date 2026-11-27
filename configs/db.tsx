import { drizzle as drizzleNeon } from 'drizzle-orm/neon-http';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { neonConfig } from '@neondatabase/serverless';

declare global {
    // eslint-disable-next-line no-var
    var _postgresClient: ReturnType<typeof postgres> | undefined;
    // eslint-disable-next-line no-var
    var _drizzleDb: any | undefined;
}

function getDb() {
    if (!globalThis._drizzleDb) {
        const connectionString = process.env.DATABASE_URL || process.env.NEXT_PUBLIC_NEON_DB_CONNECTION_STRING;
        if (!connectionString) {
            throw new Error('Database connection string is not configured');
        }

        const isNeonHttp = connectionString.includes('.neon.tech') &&
            !connectionString.includes('supabase.com') &&
            !connectionString.includes(':6543');

        if (isNeonHttp) {
            neonConfig.fetchEndpoint = (host: string) => `https://${host}/sql`;
            globalThis._drizzleDb = drizzleNeon(connectionString);
        } else {
            // Supabase connection pooler / standard PostgreSQL
            // prepare: false is required for connection poolers (PgBouncer / Supavisor on port 6543)
            if (!globalThis._postgresClient) {
                globalThis._postgresClient = postgres(connectionString, {
                    prepare: false,
                    max: 10,
                    idle_timeout: 20,
                });
            }
            globalThis._drizzleDb = drizzlePostgres(globalThis._postgresClient);
        }
    }
    return globalThis._drizzleDb;
}

// Proxy so `import { db } from "@/configs/db"` keeps working unchanged
export const db = new Proxy({} as any, {
    get(_target, prop) {
        const instance = getDb();
        const value = (instance as any)[prop];
        if (typeof value === 'function') {
            return value.bind(instance);
        }
        return value;
    }
});

