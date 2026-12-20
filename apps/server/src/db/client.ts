import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
  db: Db;
  pool: pg.Pool;
}

export function createDb(connectionString: string): DbHandle {
  const pool = new pg.Pool({ connectionString, max: 10, keepAlive: true });
  // A dropped idle connection is replaced on the next query; unhandled it would end the process.
  pool.on('error', (err) => console.warn('database connection lost, reconnecting:', err.message));
  const db = drizzle(pool, { schema });
  return { db, pool };
}

export { schema };
