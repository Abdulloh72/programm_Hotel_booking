import { Confirmation, CONFIRMED_EVENT } from '../../notifications/index.js';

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
