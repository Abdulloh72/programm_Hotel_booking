// src/rooms/internal/postgres_catalog.js
import pg from 'pg';
import { Room } from '../index.js';

export class PostgresRoomCatalog {
  constructor(poolOrConfig) {
    if (poolOrConfig && typeof poolOrConfig.query === 'function') {
      this.pool = poolOrConfig;
    } else {
      this.pool = new pg.Pool(poolOrConfig || {
        host: process.env.PGHOST || 'localhost',
        port: Number(process.env.HOTEL_DB_PORT || process.env.PGPORT || 5435),
        database: process.env.PGDATABASE || 'hotel',
        user: process.env.PGUSER || 'hotel',
        password: process.env.PGPASSWORD || 'hotel',
      });
    }
  }

  async all() {
    const res = await this.pool.query('SELECT number, type FROM rooms ORDER BY number ASC;');
    return res.rows.map(row => new Room(row.number, row.type));
  }

  async close() {
    await this.pool.end();
  }
}
