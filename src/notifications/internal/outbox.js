import { Confirmation } from '../index.js';

export const CONFIRMED_EVENT = 'BookingConfirmed';

function dateText(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

export class OutboxNotificationSender {
  #db;

  constructor(db) {
    this.#db = db;
  }

  async sendConfirmation(confirmation) {
    const payload = {
      reservationId: confirmation.reservationId,
      guestEmail: confirmation.guestEmail,
      room: confirmation.roomNumber,
      checkIn: dateText(confirmation.checkIn),
      checkOut: dateText(confirmation.checkOut),
    };
    await this.#db.query(
      'INSERT INTO outbox (event, reservation_id, payload) VALUES ($1, $2, $3::jsonb)',
      [CONFIRMED_EVENT, confirmation.reservationId, JSON.stringify(payload)]
    );
  }
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export class OutboxRelay {
  #pool;
  #broker;
  #beforeMark;
  #stopping = false;

  constructor(pool, broker, beforeMark = async () => {}) {
    this.#pool = pool;
    this.#broker = broker;
    this.#beforeMark = beforeMark;
  }

  async passOnce() {
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT note_id, event, reservation_id, payload
         FROM outbox
         WHERE sent = false
         ORDER BY note_id
         LIMIT 1
         FOR UPDATE SKIP LOCKED`
      );
      if (rows.length === 0) {
        await client.query('COMMIT');
        return false;
      }

      const note = rows[0];
      await this.#broker.publish({
        id: note.note_id,
        event: note.event,
        reservationId: note.reservation_id,
        payload: note.payload,
      });
      await this.#beforeMark(note.note_id);
      const marked = await client.query(
        'UPDATE outbox SET sent = true WHERE note_id = $1',
        [note.note_id]
      );
      if (marked.rowCount !== 1) throw new Error(`Could not mark outbox note ${note.note_id} as sent.`);
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { broken = true; });
      throw error;
    } finally {
      client.release(broken);
    }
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
    while (!this.#stopping) {
      try {
        const published = await this.passOnce();
        if (failing) {
          console.log('Outbox relay qayta ishlayapti.');
          failing = false;
        }
        if (!published) await wait(200);
      } catch (error) {
        const firstFailure = !failing;
        if (firstFailure) console.error('Outbox relay xatosi, qayta urinmoqda:', error);
        failing = true;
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

export class PostgresEmailLog {
  #db;

  constructor(db) {
    this.#db = db;
  }

  async record(noteId, reservationId) {
    const result = await this.#db.query(
      `INSERT INTO emails (note_id, reservation_id) VALUES ($1, $2)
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
