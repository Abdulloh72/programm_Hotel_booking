// src/reservations/internal/postgres_store.js
import pg from 'pg';
import { DateRange, Guest, Reservation } from '../domain.js';

export class PostgresReservationStore {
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

  async hasOverlap(room, stay) {
    const roomNumber = room.number ?? room.id ?? room;
    // Overlap condition: check_in < stay.checkOut AND check_out > stay.checkIn
    const query = `
      SELECT 1 FROM reservations
      WHERE room = $1
        AND status = 'Confirmed'
        AND check_in < $3
        AND check_out > $2
      LIMIT 1;
    `;
    const res = await this.pool.query(query, [roomNumber, stay.checkIn, stay.checkOut]);
    return res.rows.length > 0;
  }

  async nextReservationId() {
    // nextval never returns the same number twice, even across concurrent transactions.
    const res = await this.pool.query("SELECT nextval('reservation_ids') AS id;");
    return `R${res.rows[0].id}`;
  }

  async save(reservation) {
    const query = `
      INSERT INTO reservations (id, guest_name, guest_email, room, check_in, check_out, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (id) DO UPDATE SET
        guest_name = EXCLUDED.guest_name,
        guest_email = EXCLUDED.guest_email,
        room = EXCLUDED.room,
        check_in = EXCLUDED.check_in,
        check_out = EXCLUDED.check_out,
        status = EXCLUDED.status;
    `;
    const roomNumber = reservation.room?.number ?? reservation.room?.id ?? reservation.room;
    try {
      await this.pool.query(query, [
        reservation.id,
        reservation.guest.name,
        reservation.guest.email,
        roomNumber,
        reservation.stay.checkIn,
        reservation.stay.checkOut,
        reservation.status ?? 'Confirmed',
      ]);
      return true;
    } catch (err) {
      // 23P01 = exclusion_violation (no_overlapping_confirmed_bookings)
      if (err.code === '23P01') {
        return false;
      }
      throw err;
    }
  }

  async find(id) {
    const query = `
      SELECT id, guest_name, guest_email, room, check_in, check_out, status
      FROM reservations
      WHERE id = $1;
    `;
    const res = await this.pool.query(query, [id]);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    const guest = new Guest(row.guest_name, row.guest_email);
    const stay = new DateRange(new Date(row.check_in), new Date(row.check_out));
    const reservation = new Reservation(row.id, guest, row.room, stay, row.status);

    reservation.cancel = async () => {
      if (reservation.status === 'Cancelled') return false;
      reservation.status = 'Cancelled';
      await this.pool.query("UPDATE reservations SET status = 'Cancelled' WHERE id = $1;", [id]);
      return true;
    };

    return reservation;
  }

  async cancel(id) {
    const query = `
      UPDATE reservations
      SET status = 'Cancelled'
      WHERE id = $1 AND status = 'Confirmed'
      RETURNING id;
    `;
    const res = await this.pool.query(query, [id]);
    return res.rows.length > 0;
  }

  async count() {
    const res = await this.pool.query('SELECT count(*) AS total FROM reservations;');
    return Number(res.rows[0].total);
  }

  async countConfirmed(room, stay) {
    const roomNumber = room.number ?? room.id ?? room;
    const query = `
      SELECT count(*) AS total FROM reservations
      WHERE room = $1
        AND status = 'Confirmed'
        AND check_in < $3
        AND check_out > $2;
    `;
    const res = await this.pool.query(query, [roomNumber, stay.checkIn, stay.checkOut]);
    return Number(res.rows[0].total);
  }

  async close() {
    await this.pool.end();
  }
}
