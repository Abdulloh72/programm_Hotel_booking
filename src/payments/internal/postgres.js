import { ChargeStatus, RefundStatus } from '../index.js';

const CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  '57P01',
  '57P02',
  '57P03',
  '57014',
]);

function isConnectionError(error) {
  if (!error) return false;
  if (CONNECTION_ERRORS.has(error.code)) return true;
  if (typeof error.code === 'string' && error.code.startsWith('08')) return true;
  if (/timeout exceeded when trying to connect/i.test(error.message || '')) return true;
  return Array.isArray(error.errors) && error.errors.some(isConnectionError);
}

function chargeStatus(kind) {
  return kind === 'charge' ? ChargeStatus.Charged : ChargeStatus.Declined;
}

export class PostgresCardCompany {
  #pool;

  constructor(pool) {
    this.#pool = pool;
  }

  async charge(requestId, reservationId, guestEmail, amount) {
    let client;
    let broken = false;
    try {
      client = await this.#pool.connect();
      await client.query('BEGIN');
      const existing = await client.query(
        'SELECT kind FROM charges WHERE request_id = $1',
        [requestId]
      );
      if (existing.rows.length) {
        await client.query('COMMIT');
        return chargeStatus(existing.rows[0].kind);
      }

      const debit = await client.query(
        `UPDATE accounts
         SET balance = balance - $1
         WHERE guest_email = $2 AND balance >= $1 AND closed = false
         RETURNING guest_email`,
        [amount, guestEmail]
      );
      const kind = debit.rowCount === 1 ? 'charge' : 'declined';
      await client.query(
        `INSERT INTO charges (request_id, reservation_id, guest_email, kind, amount)
         VALUES ($1, $2, $3, $4, $5)`,
        [requestId, reservationId, guestEmail, kind, kind === 'charge' ? amount : 0]
      );
      await client.query('COMMIT');
      return chargeStatus(kind);
    } catch (error) {
      broken = isConnectionError(error);
      if (client) await client.query('ROLLBACK').catch(() => { broken = true; });
      if (error?.code === '23505') {
        const recorded = await this.#findKind(requestId, client);
        if (recorded) return chargeStatus(recorded);
      }
      if (isConnectionError(error)) return ChargeStatus.Unavailable;
      throw error;
    } finally {
      if (client) client.release(broken);
    }
  }

  async refund(requestId, chargeRequest, reservationId, guestEmail, amount) {
    let client;
    let broken = false;
    try {
      client = await this.#pool.connect();
      await client.query('BEGIN');

      const previousRefund = await client.query(
        'SELECT kind FROM charges WHERE request_id = $1',
        [requestId]
      );
      if (previousRefund.rows.length) {
        await client.query('COMMIT');
        return RefundStatus.Refunded;
      }

      const charge = await client.query(
        'SELECT kind, guest_email, amount FROM charges WHERE request_id = $1 FOR UPDATE',
        [chargeRequest]
      );
      if (charge.rows.length === 0) {
        await client.query(
          `INSERT INTO charges (request_id, reservation_id, guest_email, kind, amount)
           VALUES ($1, $2, $3, 'void', 0)`,
          [chargeRequest, reservationId, guestEmail]
        );
        await client.query('COMMIT');
        return RefundStatus.Refunded;
      }
      if (charge.rows[0].kind !== 'charge') {
        await client.query('COMMIT');
        return RefundStatus.Refunded;
      }

      const chargeEmail = charge.rows[0].guest_email;
      const chargeAmount = Number(charge.rows[0].amount);
      const account = await client.query(
        'SELECT closed FROM accounts WHERE guest_email = $1 FOR UPDATE',
        [chargeEmail]
      );
      if (account.rowCount !== 1) throw new Error(`Card account ${chargeEmail} does not exist.`);
      if (account.rows[0].closed) {
        await client.query('ROLLBACK');
        return RefundStatus.Refused;
      }

      await client.query(
        'UPDATE accounts SET balance = balance + $1 WHERE guest_email = $2',
        [chargeAmount, chargeEmail]
      );
      await client.query(
        `INSERT INTO charges (request_id, reservation_id, guest_email, kind, amount)
         VALUES ($1, $2, $3, 'refund', $4)`,
        [requestId, reservationId, chargeEmail, chargeAmount]
      );
      await client.query('COMMIT');
      return RefundStatus.Refunded;
    } catch (error) {
      broken = isConnectionError(error);
      if (client) await client.query('ROLLBACK').catch(() => { broken = true; });
      if (error?.code === '23505') {
        const recorded = await this.#findKind(requestId, client);
        if (recorded === 'refund' || recorded === 'void') return RefundStatus.Refunded;
        const recordedCharge = await this.#findKind(chargeRequest, client);
        if (recordedCharge) return RefundStatus.Unavailable;
      }
      if (isConnectionError(error)) return RefundStatus.Unavailable;
      throw error;
    } finally {
      if (client) client.release(broken);
    }
  }

  async #findKind(requestId, client = this.#pool) {
    const { rows } = await client.query(
      'SELECT kind FROM charges WHERE request_id = $1',
      [requestId]
    );
    return rows[0]?.kind ?? null;
  }
}
