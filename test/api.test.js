/**
 * test/api.test.js
 * P07 – API tests: 4 tests through HTTP client (search 200, book 201 then 409, wrong dates 400, cancel 204 then 404)
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { createServer, Stats, CountingReservationStore } from '../src/api.js';
import { withBackoff } from '../src/api-retry.js';

const client = axios.create({ validateStatus: () => true });
import { AvailabilityCache } from '../src/api-cache.js';
import { Room } from '../src/rooms/index.js';
import { InMemoryRoomCatalog } from '../src/rooms/internal/catalog.js';
import { BookingService } from '../src/reservations/index.js';
import { InMemoryReservationStore } from '../src/reservations/internal/store.js';
import { EmailNotificationSender } from '../src/notifications/internal/email.js';
import { ResilientNotificationSender } from '../src/notifications/internal/resilient.js';
import { ReadFrom, ReadYourWrites, READ_FROM_HEADER } from '../src/api-reads.js';
import { InMemoryIdempotencyStore } from '../src/reservations/internal/idempotency-store.js';
import { InMemoryPaymentService } from '../src/payments/internal/in-memory.js';
import { PaymentStatus } from '../src/payments/index.js';

class InMemoryKeyValueStore {
  #values = new Map();

  get(key) {
    return this.#values.get(key) ?? null;
  }

  set(key, value) {
    this.#values.set(key, value);
  }

  increment(key) {
    this.#values.set(key, String(Number(this.#values.get(key) ?? '0') + 1));
  }
}

function setupApp(slowStepMs = 0, notifications = new EmailNotificationSender(), {
  replicaIsBehind = false,
  now = Date.now,
  payments = new InMemoryPaymentService(),
} = {}) {
  const catalog = new InMemoryRoomCatalog([
    new Room('R7', 'Standard'),
    new Room('R8', 'Deluxe'),
  ]);
  const store = new InMemoryReservationStore();
  const stats = new Stats();
  const countingStore = new CountingReservationStore(store, stats);
  const service = new BookingService(catalog.all(), countingStore, payments, notifications, slowStepMs);
  const replica = replicaIsBehind
    ? new BookingService(catalog.all(), new CountingReservationStore(
      new InMemoryReservationStore(), stats), new InMemoryPaymentService(), notifications)
    : service;
  const cache = new AvailabilityCache(new InMemoryKeyValueStore());
  const reads = async (wanted, work) =>
    ({ answer: await work(wanted === ReadFrom.Primary ? service : replica), from: wanted });
  const ownWrites = new ReadYourWrites(now, 5);
  const server = createServer(service, catalog, stats, cache,
    new InMemoryIdempotencyStore(), reads, ownWrites);
  return { server, service, store, stats, cache, payments };
}

describe('Hotel Booking API', () => {
  let server;
  let baseUrl;

  before(async () => {
    const app = setupApp();
    server = app.server;
    await new Promise(resolve => server.listen(0, resolve));
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  test('search 200: finds available rooms', async () => {
    const res = await client.get(`${baseUrl}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers[READ_FROM_HEADER.toLowerCase()], 'replica');
    const rooms = res.data;
    assert.strictEqual(rooms.length, 2);
    assert.deepStrictEqual(rooms.map(r => r.number), ['R7', 'R8']);
  });

  test('book 201 then 409: clash detected', async () => {
    const body1 = {
      guest: { name: 'Maya', email: 'maya@example.com' },
      roomNumber: 'R7',
      checkIn: '2026-11-12',
      checkOut: '2026-11-14',
    };
    const res1 = await client.post(`${baseUrl}/reservations`, body1);
    assert.strictEqual(res1.status, 201);
    const booking1 = res1.data;
    assert.strictEqual(booking1.status, 'Confirmed');
    assert.strictEqual(booking1.id, 'R101');

    // Clashing booking
    const body2 = {
      guest: { name: 'Omar', email: 'omar@example.com' },
      roomNumber: 'R7',
      checkIn: '2026-11-13',
      checkOut: '2026-11-15',
    };
    const res2 = await client.post(`${baseUrl}/reservations`, body2);
    assert.strictEqual(res2.status, 409);
    const err = res2.data;
    assert.strictEqual(err.error, 'Unavailable');
  });

  test('a deposit shortfall returns 402 without saving the reservation', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const res = await client.post(`${url}/reservations`, {
        guest: { name: 'Ali', email: 'ali@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });

      assert.strictEqual(res.status, 402);
      assert.strictEqual(res.data.title, 'DepositDeclined');
      assert.strictEqual(res.data.status, 402);
      assert.strictEqual(app.store.count(), 0);
      assert.strictEqual(app.payments.balances.get('ali@example.com'), 100);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('an unavailable payments database returns 503 and does not book', async () => {
    const payments = {
      takeDeposit: () => PaymentStatus.UNAVAILABLE,
    };
    const app = setupApp(0, undefined, { payments });
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const res = await client.post(`${url}/reservations`, {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });

      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.data.title, 'NotBooked');
      assert.strictEqual(res.data.status, 503);
      assert.strictEqual(app.store.count(), 0);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('wrong dates 400: checkOut must be after checkIn', async () => {
    // 1. GET with invalid dates
    const resGet = await client.get(`${baseUrl}/rooms/availability?checkIn=2026-11-15&checkOut=2026-11-15`);
    assert.strictEqual(resGet.status, 400);
    const errGet = resGet.data;
    assert.strictEqual(errGet.error, 'InvalidDates');

    // 2. POST with invalid dates
    const body = {
      guest: { name: 'Omar', email: 'omar@example.com' },
      roomNumber: 'R8',
      checkIn: '2026-11-15',
      checkOut: '2026-11-15',
    };
    const resPost = await client.post(`${baseUrl}/reservations`, body);
    assert.strictEqual(resPost.status, 400);
    const errPost = resPost.data;
    assert.strictEqual(errPost.error, 'InvalidDates');
  });

  test('cancel 204 then 404', async () => {
    // First cancel existing R101 from previous test
    const res1 = await client.delete(`${baseUrl}/reservations/R101`);
    assert.strictEqual(res1.status, 204);
    assert.ok(res1.headers['set-cookie'][0].startsWith('hotel-wrote-at='));

    // Cancel again -> 404
    const res2 = await client.delete(`${baseUrl}/reservations/R101`);
    assert.strictEqual(res2.status, 404);
    const err = res2.data;
    assert.strictEqual(err.error, 'NotFound');
  });

  test('the second search is answered by the cache', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const searchUrl = `${url}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`;
      const res1 = await client.get(searchUrl);
      const first = res1.data;

      const res2 = await client.get(searchUrl);
      const second = res2.data;
      assert.deepStrictEqual(second, first);
      assert.strictEqual(res2.headers[READ_FROM_HEADER.toLowerCase()], undefined);

      const statsRes = await client.get(`${url}/stats`);
      const statsJson = statsRes.data;
      assert.deepStrictEqual(statsJson, { searches: 2, databaseQueries: 2, cacheHits: 1, cacheMisses: 1 });
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('a booking and a cancel make the next search fresh', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const searchUrl = `${url}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`;
      const res1 = await client.get(searchUrl);
      const rooms1 = res1.data;
      assert.strictEqual(rooms1.length, 2);

      const mayaRes = await client.post(`${url}/reservations`, {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });
      assert.strictEqual(mayaRes.status, 201);

      const res2 = await client.get(searchUrl);
      const rooms2 = res2.data;
      assert.strictEqual(rooms2.length, 1);
      assert.strictEqual(rooms2[0].number, 'R8');

      const delRes = await client.delete(`${url}/reservations/R101`);
      assert.strictEqual(delRes.status, 204);

      const res3 = await client.get(searchUrl);
      const rooms3 = res3.data;
      assert.strictEqual(rooms3.length, 2);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('concurrent bookings for the same room: one 201, one 409', async () => {
    const app = setupApp(50);
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const book = (name, email) => client.post(`${url}/reservations`, {
        guest: { name, email },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });

      const [res1, res2] = await Promise.all([
        book('Maya', 'maya@example.com'),
        book('Omar', 'omar@example.com'),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      assert.deepStrictEqual(statuses, [201, 409]);

      const searchRes = await client.get(`${url}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`);
      const freeRooms = searchRes.data;
      assert.deepStrictEqual(freeRooms.map(r => r.number), ['R8']);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('failed notification still returns 201 Confirmed and reports notificationFailed', async () => {
    const failingSender = new ResilientNotificationSender(
      new EmailNotificationSender({ fail: true, delayMs: 0 }),
      { timeoutMs: 50 }
    );
    const app = setupApp(0, failingSender);
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const res = await client.post(`${url}/reservations`, {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });

      assert.strictEqual(res.status, 201);
      const body = res.data;
      assert.strictEqual(body.id, 'R101');
      assert.strictEqual(body.status, 'Confirmed');
      assert.strictEqual(body.notificationFailed, true);
      assert.strictEqual(failingSender.failed, 1);

      const searchRes = await client.get(`${url}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`);
      const freeRooms = searchRes.data;
      assert.deepStrictEqual(freeRooms.map(r => r.number), ['R8']);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P12: a booking can be read back and R999 returns 404', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const booked = await client.post(`${url}/reservations`, {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });
      assert.strictEqual(booked.status, 201);

      const page = await client.get(`${url}/reservations/R101`);
      assert.strictEqual(page.status, 200);
      assert.strictEqual(page.headers[READ_FROM_HEADER.toLowerCase()], 'replica');
      assert.deepStrictEqual(page.data, {
        id: 'R101',
        room: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
        status: 'Confirmed',
        specialRequest: null,
        version: {},
      });

      const missing = await client.get(`${url}/reservations/R999`);
      assert.strictEqual(missing.status, 404);
      assert.strictEqual(missing.data.error, undefined);
      assert.strictEqual(missing.data.title, 'NotFound');
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P12: a guest sees her own booking while the replica is behind', async () => {
    const app = setupApp(0, new EmailNotificationSender(), { replicaIsBehind: true });
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const booked = await client.post(`${url}/reservations`, {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });
      const cookie = booked.headers['set-cookie'][0].split(';')[0];
      const page = await client.get(`${url}/reservations/R101`, {
        headers: { Cookie: cookie },
      });

      assert.strictEqual(page.status, 200);
      assert.strictEqual(page.headers[READ_FROM_HEADER.toLowerCase()], 'primary');
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P12: someone who has not written reads the replica', async () => {
    const app = setupApp(0, new EmailNotificationSender(), { replicaIsBehind: true });
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      await client.post(`${url}/reservations`, {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });
      const page = await client.get(`${url}/reservations/R101`);

      assert.strictEqual(page.status, 404);
      assert.strictEqual(page.headers[READ_FROM_HEADER.toLowerCase()], 'replica');
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P12: reads return to the replica when the window ends', async () => {
    let ms = Date.UTC(2026, 10, 12, 9, 0, 0);
    const app = setupApp(0, new EmailNotificationSender(), {
      replicaIsBehind: true,
      now: () => ms,
    });
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const booked = await client.post(`${url}/reservations`, {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      });
      const cookie = booked.headers['set-cookie'][0].split(';')[0];

      ms += 4900;
      const within = await client.get(`${url}/reservations/R101`, {
        headers: { Cookie: cookie },
      });
      assert.strictEqual(within.headers[READ_FROM_HEADER.toLowerCase()], 'primary');

      ms += 200;
      const expired = await client.get(`${url}/reservations/R101`, {
        headers: { Cookie: cookie },
      });
      assert.strictEqual(expired.status, 404);
      assert.strictEqual(expired.headers[READ_FROM_HEADER.toLowerCase()], 'replica');
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P11 Step 1: the same key twice makes one booking and returns the same id', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const body = {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      };
      const headers = { 'Idempotency-Key': 'k-7f3a' };

      const first = await client.post(`${url}/reservations`, body, { headers });
      const retry = await client.post(`${url}/reservations`, body, { headers });

      assert.strictEqual(first.status, 201);
      assert.strictEqual(retry.status, 201);
      assert.deepStrictEqual(retry.data, first.data);
      assert.strictEqual(app.store.count(), 1, 'the retry did not book again');
      assert.strictEqual(app.payments.balances.get('maya@example.com'), 260);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P11 Step 5: reusing a key for a different room returns 422', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const mayaR7 = {
        guest: { name: 'Maya', email: 'maya@example.com' },
        roomNumber: 'R7',
        checkIn: '2026-11-12',
        checkOut: '2026-11-14',
      };
      const mayaR8 = {
        ...mayaR7,
        roomNumber: 'R8',
      };
      const headers = { 'Idempotency-Key': 'k-7f3a' };

      const first = await client.post(`${url}/reservations`, mayaR7, { headers });
      const reused = await client.post(`${url}/reservations`, mayaR8, { headers });

      assert.strictEqual(first.status, 201);
      assert.strictEqual(reused.status, 422);
      assert.ok(reused.headers['content-type'].includes('application/problem+json'));
      assert.deepStrictEqual(reused.data, {
        title: 'IdempotencyKeyReused',
        status: 422,
        detail: 'This key was used for a different request.',
      });
      assert.strictEqual(app.store.count(), 1);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P11: two different keys make two bookings', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const first = await client.post(
        `${url}/reservations`,
        {
          guest: { name: 'Maya', email: 'maya@example.com' },
          roomNumber: 'R7',
          checkIn: '2026-11-12',
          checkOut: '2026-11-14',
        },
        { headers: { 'Idempotency-Key': 'k-maya' } }
      );
      const second = await client.post(
        `${url}/reservations`,
        {
          guest: { name: 'Omar', email: 'omar@example.com' },
          roomNumber: 'R8',
          checkIn: '2026-11-12',
          checkOut: '2026-11-14',
        },
        { headers: { 'Idempotency-Key': 'k-omar' } }
      );

      assert.strictEqual(first.status, 201);
      assert.strictEqual(second.status, 201);
      assert.notStrictEqual(first.data.id, second.data.id);
      assert.strictEqual(app.store.count(), 2);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  test('P11 Step 6: the retry helper stops at its deadline', async () => {
    let attempts = 0;
    let slept = 0;
    let clock = 0;
    const fakeTime = {
      wait: ceiling => ceiling,
      sleep: milliseconds => {
        slept += milliseconds;
        clock += milliseconds;
      },
      now: () => clock,
    };

    await assert.rejects(
      withBackoff(() => {
        attempts += 1;
        throw new Error('the server never answered');
      }, 1000, fakeTime),
      { message: 'the server never answered' }
    );
    assert.strictEqual(attempts, 4, 'waits of 100, 200, 400 fit in 1000 ms; 800 does not');
    assert.strictEqual(slept, 700, '100 + 200 + 400, and then it stopped');

    // Each attempt takes 300 ms to fail -> clock advances during attempts too
    attempts = 0;
    slept = 0;
    clock = 0;
    await assert.rejects(
      withBackoff(() => {
        attempts += 1;
        clock += 300;
        throw new Error('the server never answered');
      }, 1000, fakeTime),
      { message: 'the server never answered' }
    );
    assert.strictEqual(attempts, 3, 'ends at 300, 700, 1200; at 1200 the 400 ms wait would pass 1000 ms');
    assert.strictEqual(slept, 300, '100 + 200, and then it stopped');
  });
});
