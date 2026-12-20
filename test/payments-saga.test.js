import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresCardCompany } from '../src/payments/internal/postgres.js';
import { ChargeStatus, RefundStatus } from '../src/payments/index.js';

function fakePool({ balance = 500, closed = false } = {}) {
  const state = {
    account: { balance, closed },
    charges: new Map(),
  };
  const client = {
    snapshot: null,
    async query(sql, params = []) {
      const text = sql.trim();
      if (text === 'BEGIN') {
        this.snapshot = {
          account: { ...state.account },
          charges: new Map([...state.charges].map(([key, row]) => [key, { ...row }])),
        };
        return {};
      }
      if (text === 'COMMIT') { this.snapshot = null; return {}; }
      if (text === 'ROLLBACK') {
        if (this.snapshot) {
          state.account = this.snapshot.account;
          state.charges = this.snapshot.charges;
          this.snapshot = null;
        }
        return {};
      }
      if (text.startsWith('SELECT kind FROM charges')) {
        const row = state.charges.get(params[0]);
        return { rows: row ? [{ kind: row.kind }] : [] };
      }
      if (text.startsWith('SELECT kind, guest_email, amount FROM charges')) {
        const row = state.charges.get(params[0]);
        return { rows: row ? [{ kind: row.kind, guest_email: row.guestEmail, amount: row.amount }] : [] };
      }
      if (text.startsWith('UPDATE accounts') && text.includes('balance = balance -')) {
        const [amount, email] = params;
        if (email === 'maya@example.com' && !state.account.closed && state.account.balance >= amount) {
          state.account.balance -= amount;
          return { rowCount: 1 };
        }
        return { rowCount: 0 };
      }
      if (text.startsWith('SELECT closed FROM accounts')) {
        return { rowCount: 1, rows: [{ closed: state.account.closed }] };
      }
      if (text.startsWith('UPDATE accounts') && text.includes('balance = balance +')) {
        state.account.balance += params[0];
        return { rowCount: 1 };
      }
      if (text.startsWith('INSERT INTO charges')) {
        const [requestId, reservationId, guestEmail, kind, amount] = text.includes("'void'")
          ? [params[0], params[1], params[2], 'void', 0]
          : params;
        if (state.charges.has(requestId)) {
          const error = new Error('duplicate request');
          error.code = '23505';
          throw error;
        }
        state.charges.set(requestId, { reservationId, guestEmail, kind, amount });
        return { rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${text}`);
    },
    release() {},
  };
  return {
    state,
    pool: {
      async connect() { return client; },
      async query(sql, params) { return client.query(sql, params); },
    },
  };
}

test('card-company charge and refund request IDs are replay-safe', async () => {
  const { pool, state } = fakePool();
  const card = new PostgresCardCompany(pool);
  assert.equal(await card.charge('c-R101', 'R101', 'maya@example.com', 240), ChargeStatus.Charged);
  assert.equal(await card.charge('c-R101', 'R101', 'maya@example.com', 240), ChargeStatus.Charged);
  assert.equal(state.account.balance, 260);

  assert.equal(await card.refund('r-R101', 'c-R101', 'R101', 'maya@example.com', 240), RefundStatus.Refunded);
  assert.equal(await card.refund('r-R101', 'c-R101', 'R101', 'maya@example.com', 240), RefundStatus.Refunded);
  assert.equal(state.account.balance, 500);
});

test('closed card refuses a refund without changing the balance', async () => {
  const { pool, state } = fakePool();
  const card = new PostgresCardCompany(pool);
  await card.charge('c-R101', 'R101', 'maya@example.com', 240);
  state.account.closed = true;

  assert.equal(await card.refund('r-R101', 'c-R101', 'R101', 'maya@example.com', 240), RefundStatus.Refused);
  assert.equal(state.account.balance, 260);
});
