export class PostgresFrontDesk {
  #db;

  constructor(db) {
    this.#db = db;
  }

  async inService(room, { lock = false } = {}) {
    const { rows } = await this.#db.query(
      `SELECT in_service FROM rooms WHERE number = $1${lock ? ' FOR UPDATE' : ''}`,
      [room.number ?? room.id ?? room]
    );
    return rows.length > 0 && rows[0].in_service === true;
  }
}
