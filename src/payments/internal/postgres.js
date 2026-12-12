import { PaymentStatus } from '../index.js';

const CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  '57P01',
  '57P02',
  '57P03',
]);

function isConnectionError(error) {
  if (!error) return false;
  if (CONNECTION_ERRORS.has(error.code)) return true;
  if (typeof error.code === 'string' && error.code.startsWith('08')) return true;
  if (/timeout exceeded when trying to connect/i.test(error.message || '')) return true;
  return Array.isArray(error.errors) && error.errors.some(isConnectionError);
}

export class PostgresPaymentService {
  #pool;
  #client = null;
  #takenFor = null;

  constructor(pool) {
    this.#pool = pool;
  }

  get takenFor() {
    return this.#takenFor;
  }

  get transactionClient() {
    return this.#client;
  }

  async takeDeposit(reservationId, email, amount) {
    try {
      this.#client = await this.#pool.connect();
      this.#client.on('error', () => {});
      await this.#client.query('BEGIN');
      const result = await this.#client.query(
        `UPDATE accounts
         SET balance = balance - $1
         WHERE guest_email = $2 AND balance >= $1
         RETURNING guest_email`,
        [amount, email]
      );
      if (result.rowCount === 0) return PaymentStatus.DECLINED;
      await this.#client.query(
        `INSERT INTO payments (reservation_id, guest_email, amount)
         VALUES ($1, $2, $3)`,
        [reservationId, email, amount]
      );
      this.#takenFor = reservationId;
      return PaymentStatus.PAID;
    } catch (error) {
      if (isConnectionError(error)) return PaymentStatus.UNAVAILABLE;
      throw error;
    }
  }

  async end() {
    if (!this.#client) return;
    const client = this.#client;
    this.#client = null;
    client.release(true);
  }
}
