import { Confirmation, CONFIRMED_EVENT } from '../index.js';

export class PostgresEmailLog {
  #db;

  constructor(db) {
    this.#db = db;
  }

  async record(noteId, reservationId) {
    const result = await this.#db.query(
      `INSERT INTO notifications.emails (note_id, reservation_id) VALUES ($1, $2)
       ON CONFLICT (note_id) DO NOTHING RETURNING note_id`,
      [noteId, reservationId]
    );
    return result.rowCount === 1;
  }
}

export async function handleDelivery(delivery, emailLog, sender) {
  if (delivery.event !== CONFIRMED_EVENT) {
    throw new Error(`Unsupported outbox event: ${delivery.event}`);
  }
  const { noteId, reservationId, payload } = delivery;
  if (!(await emailLog.record(noteId, reservationId))) {
    console.log(`Xabar ${noteId} oldin qayta ishlangan; email takror yuborilmadi.`);
    return false;
  }
  await sender.sendConfirmation(new Confirmation(
    payload.reservationId,
    payload.guestEmail,
    payload.room,
    new Date(`${payload.checkIn}T00:00:00.000Z`),
    new Date(`${payload.checkOut}T00:00:00.000Z`)
  ));
  return true;
}

export class EmailService {
  #pool;
  #broker;
  #sender;
  #stopping = false;

  constructor(pool, broker, sender) {
    this.#pool = pool;
    this.#broker = broker;
    this.#sender = sender;
  }

  async passOnce() {
    const deliveries = await this.#broker.read();
    for (const delivery of deliveries) {
      const client = await this.#pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        await handleDelivery(delivery, new PostgresEmailLog(client), this.#sender);
        await client.query('COMMIT');
        await this.#broker.acknowledge(delivery);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => { broken = true; });
        throw error;
      } finally {
        client.release(broken);
      }
    }
    return deliveries.length;
  }

  start() {
    this.#stopping = false;
    void this.#run();
  }

  stop() {
    this.#stopping = true;
  }

  async #run() {
    let failing = false;
    let ready = false;
    while (!this.#stopping) {
      try {
        if (!ready) {
          await this.#broker.ensureGroup();
          ready = true;
        }
        const handled = await this.passOnce();
        if (failing) {
          console.log('Email xizmati qayta ishlayapti.');
          failing = false;
        }
        if (handled === 0) await wait(200);
      } catch (error) {
        const firstFailure = !failing;
        if (firstFailure) console.error('Email xizmati xatosi, qayta urinmoqda:', error);
        failing = true;
        ready = false;
        try {
          await this.#broker.reconnect();
        } catch (reconnectError) {
          if (firstFailure) console.error('Brokerga qayta ulanish muvaffaqiyatsiz:', reconnectError);
        }
        await wait(1000);
      }
    }
  }
}
