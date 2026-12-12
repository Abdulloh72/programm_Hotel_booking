/**
 * test/concurrency.test.js
 * P09 – Concurrency & S2 data integrity tests: zero double bookings under race conditions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BookingService, Guest, DateRange } from '../src/reservations/index.js';
import { Room } from '../src/rooms/index.js';
import { InMemoryReservationStore } from '../src/reservations/internal/store.js';
import { PostgresReservationStore } from '../src/reservations/internal/postgres_store.js';
import { PostgresIdempotencyStore } from '../src/reservations/internal/postgres-idempotency-store.js';
import { InMemoryPaymentService } from '../src/payments/internal/in-memory.js';

class FakeNotificationSender {
  constructor() {
    this.sent = [];
  }

  sendConfirmation(confirmation) {
    this.sent.push(confirmation.reservationId);
  }
}

test('S2: 100 concurrent guest pairs produce 100 confirmed bookings and 0 double bookings', async () => {
  const rooms = Array.from({ length: 100 }, (_, i) => new Room(`R${i + 1}`, 'Standard'));
  const store = new InMemoryReservationStore();
  const sender = new FakeNotificationSender();
  const balances = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [
      [`a${i}@example.com`, 500],
      [`b${i}@example.com`, 500],
    ]).flat()
  );
  const service = new BookingService(rooms, store, new InMemoryPaymentService(balances), sender, 15);
  const stay = new DateRange(new Date(2026, 10, 12), new Date(2026, 10, 14));

  const pairPromises = rooms.map((room, i) => {
    const guestA = new Guest(`GuestA-${i}`, `a${i}@example.com`);
    const guestB = new Guest(`GuestB-${i}`, `b${i}@example.com`);
    return Promise.all([
      service.reserve(guestA, room, stay),
      service.reserve(guestB, room, stay),
    ]);
  });

  const pairResults = await Promise.all(pairPromises);

  for (let i = 0; i < rooms.length; i++) {
    const outcomes = pairResults[i].map(r => r.outcome).sort();
    assert.deepStrictEqual(outcomes, ['Accepted', 'Unavailable']);
    assert.strictEqual(store.countConfirmed(rooms[i], stay), 1);
  }

  assert.strictEqual(sender.sent.length, 100);
});

test('PostgresReservationStore turns exclusion_violation (23P01) into Unavailable without extra email', async () => {
  let seq = 101;
  let inserted = false;

  const mockPool = {
    async query(sql) {
      if (sql.includes('SELECT 1 FROM reservations')) {
        // Simulate both concurrent requests reading before either inserts
        return { rows: [] };
      }
      if (sql.includes("nextval('reservation_ids')")) {
        return { rows: [{ id: seq++ }] };
      }
      if (sql.includes('INSERT INTO reservations')) {
        if (!inserted) {
          inserted = true;
          return { rows: [] };
        }
        const err = new Error('conflicting key value violates exclusion constraint "no_overlapping_confirmed_bookings"');
        err.code = '23P01';
        throw err;
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const store = new PostgresReservationStore(mockPool);
  const sender = new FakeNotificationSender();
  const room = new Room('R7', 'Standard');
  const service = new BookingService(
    [room], store, new InMemoryPaymentService(), sender, 10
  );
  const stay = new DateRange(new Date(2026, 10, 12), new Date(2026, 10, 14));

  const [maya, omar] = await Promise.all([
    service.reserve(new Guest('Maya', 'maya@example.com'), room, stay),
    service.reserve(new Guest('Omar', 'omar@example.com'), room, stay),
  ]);

  assert.strictEqual(String(maya), 'Accepted R101');
  assert.strictEqual(String(omar), 'Unavailable');
  assert.deepStrictEqual(sender.sent, ['R101']);
});

test('PostgresReservationStore rethrows non-conflict database errors', async () => {
  const mockPool = {
    async query(sql) {
      if (sql.includes('SELECT 1 FROM reservations')) return { rows: [] };
      if (sql.includes("nextval('reservation_ids')")) return { rows: [{ id: 101 }] };
      if (sql.includes('INSERT INTO reservations')) {
        const err = new Error('connection terminated unexpectedly');
        err.code = '57P01';
        throw err;
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const store = new PostgresReservationStore(mockPool);
  const service = new BookingService(
    [new Room('R7', 'Standard')], store, new InMemoryPaymentService(), new FakeNotificationSender()
  );
  const stay = new DateRange(new Date(2026, 10, 12), new Date(2026, 10, 14));

  await assert.rejects(
    () => service.reserve(new Guest('Maya', 'maya@example.com'), new Room('R7', 'Standard'), stay),
    { code: '57P01' }
  );
});

test('P11: PostgresIdempotencyStore catches 23505 after ROLLBACK TO SAVEPOINT and returns stored claim', async () => {
  const queries = [];
  const mockClient = {
    async query(sql, params) {
      queries.push(sql);
      if (sql.startsWith('INSERT INTO idempotency_keys')) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      if (sql.startsWith('SELECT request_hash, reservation_id')) {
        return { rows: [{ request_hash: 'abc123', reservation_id: 'R101' }] };
      }
      return { rows: [] };
    },
  };

  const store = new PostgresIdempotencyStore(mockClient);
  const claim = await store.claim('k-7f3a', 'abc123');

  assert.strictEqual(claim.claimed, false);
  assert.strictEqual(claim.storedHash, 'abc123');
  assert.strictEqual(claim.storedReservationId, 'R101');
  assert.ok(queries.includes('SAVEPOINT claim_key'));
  assert.ok(queries.includes('ROLLBACK TO SAVEPOINT claim_key'));
});

test('P11: PostgresReservationStore retries deadlock (40P01) once inside transaction using SAVEPOINT', async () => {
  let insertAttempts = 0;
  const mockClient = {
    async query(sql) {
      if (sql === 'SAVEPOINT save_reservation;' || sql === 'ROLLBACK TO SAVEPOINT save_reservation;' || sql === 'RELEASE SAVEPOINT save_reservation;') {
        return { rows: [] };
      }
      if (sql.includes('SELECT 1 FROM reservations')) return { rows: [] };
      if (sql.includes("nextval('reservation_ids')")) return { rows: [{ id: 101 }] };
      if (sql.includes('INSERT INTO reservations')) {
        insertAttempts += 1;
        if (insertAttempts === 1) {
          const err = new Error('deadlock detected');
          err.code = '40P01';
          throw err;
        }
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const store = new PostgresReservationStore(mockClient, { inTransaction: true });
  const service = new BookingService(
    [new Room('R7', 'Standard')], store, new InMemoryPaymentService(), new FakeNotificationSender()
  );
  const stay = new DateRange(new Date(2026, 10, 12), new Date(2026, 10, 14));

  const res = await service.reserve(new Guest('Maya', 'maya@example.com'), new Room('R7', 'Standard'), stay);
  assert.strictEqual(String(res), 'Accepted R101');
  assert.strictEqual(insertAttempts, 2);
});
