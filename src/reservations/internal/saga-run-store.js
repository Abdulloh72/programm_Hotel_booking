import { SagaRun } from '../saga-run.js';

const RUN_COLUMNS = `
  reservation_id, state, guest_email, amount, charge_request,
  refund_request, outcome, note
`;

function runFromRow(row) {
  if (!row) return null;
  return new SagaRun({
    reservationId: row.reservation_id,
    state: row.state,
    guestEmail: row.guest_email,
    amount: Number(row.amount),
    chargeRequest: row.charge_request,
    refundRequest: row.refund_request,
    outcome: row.outcome,
    note: row.note,
  });
}

export class PostgresSagaRunStore {
  #db;

  constructor(db) {
    this.#db = db;
  }

  async start(run) {
    await this.#db.query(
      `INSERT INTO saga_runs (${RUN_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [run.reservationId, run.state, run.guestEmail, run.amount, run.chargeRequest,
        run.refundRequest, run.outcome, run.note]
    );
  }

  async find(reservationId) {
    const { rows } = await this.#db.query(
      `SELECT ${RUN_COLUMNS} FROM saga_runs WHERE reservation_id = $1`,
      [reservationId]
    );
    return runFromRow(rows[0]);
  }

  async unfinished() {
    const { rows } = await this.#db.query(
      `SELECT ${RUN_COLUMNS} FROM saga_runs
       WHERE state IN ('room_reserved', 'charged', 'compensating')
       ORDER BY reservation_id`
    );
    return rows.map(runFromRow);
  }

  async move(run, fromState) {
    const { rowCount } = await this.#db.query(
      `UPDATE saga_runs
       SET state = $2, refund_request = $3, outcome = $4, note = $5, updated_at = now()
       WHERE reservation_id = $1 AND state = $6`,
      [run.reservationId, run.state, run.refundRequest, run.outcome, run.note, fromState]
    );
    return rowCount === 1;
  }
}

export class InMemorySagaRunStore {
  #runs = new Map();

  start(run) {
    this.#runs.set(run.reservationId, run);
  }

  find(reservationId) {
    return this.#runs.get(reservationId) ?? null;
  }

  unfinished() {
    return [...this.#runs.values()]
      .filter(run => ['room_reserved', 'charged', 'compensating'].includes(run.state))
      .sort((left, right) => left.reservationId.localeCompare(right.reservationId));
  }

  move(run, fromState) {
    const current = this.find(run.reservationId);
    if (!current || current.state !== fromState) return false;
    this.#runs.set(run.reservationId, run);
    return true;
  }
}
