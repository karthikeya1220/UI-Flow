import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-http';
import { neonConfig } from '@neondatabase/serverless';
import postgres from 'postgres';

let dbInstance: any = null;

function getDb() {
    if (!dbInstance) {
        const connectionString = process.env.DATABASE_URL || process.env.NEXT_PUBLIC_NEON_DB_CONNECTION_STRING;
        if (!connectionString) {
            throw new Error('Database connection string is not configured');
        }

        // If explicitly pointing to Neon serverless HTTP host, use neon-http driver
        if (connectionString.includes('neon.tech')) {
            neonConfig.fetchEndpoint = (host: string) => `https://${host}/sql`;
            dbInstance = drizzleNeon(connectionString);
        } else {
            // Standard PostgreSQL connection (e.g. Supabase pooler, AWS RDS, local Postgres)
            // { prepare: false } is required for Supabase transaction mode pooler (port 6543)
            const client = postgres(connectionString, { 
                prepare: false,
                ssl: 'require',
                max: 10
            });
            dbInstance = drizzlePostgres(client);
        }
    }
    return dbInstance;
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
