/**
 * test/api.test.js
 * P07 – API tests: 4 tests through HTTP client (search 200, book 201 then 409, wrong dates 400, cancel 204 then 404)
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Stats, CountingReservationStore } from '../src/api.js';
import { AvailabilityCache } from '../src/api-cache.js';
import { Room } from '../src/rooms/index.js';
import { InMemoryRoomCatalog } from '../src/rooms/internal/catalog.js';
import { BookingService } from '../src/reservations/index.js';
import { InMemoryReservationStore } from '../src/reservations/internal/store.js';
import { EmailNotificationSender } from '../src/notifications/internal/email.js';
import { ResilientNotificationSender } from '../src/notifications/internal/resilient.js';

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

function setupApp(slowStepMs = 0, notifications = new EmailNotificationSender()) {
  const catalog = new InMemoryRoomCatalog([
    new Room('R7', 'Standard'),
    new Room('R8', 'Deluxe'),
  ]);
  const store = new InMemoryReservationStore();
  const stats = new Stats();
  const countingStore = new CountingReservationStore(store, stats);
  const service = new BookingService(catalog.all(), countingStore, notifications, slowStepMs);
  const cache = new AvailabilityCache(new InMemoryKeyValueStore());
  const server = createServer(service, catalog, stats, cache);
  return { server, service, store, stats, cache };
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
    const res = await fetch(`${baseUrl}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`);
    assert.strictEqual(res.status, 200);
    const rooms = await res.json();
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
    const res1 = await fetch(`${baseUrl}/reservations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body1),
    });
    assert.strictEqual(res1.status, 201);
    const booking1 = await res1.json();
    assert.strictEqual(booking1.status, 'Confirmed');
    assert.strictEqual(booking1.id, 'R101');

    // Clashing booking
    const body2 = {
      guest: { name: 'Omar', email: 'omar@example.com' },
      roomNumber: 'R7',
      checkIn: '2026-11-13',
      checkOut: '2026-11-15',
    };
    const res2 = await fetch(`${baseUrl}/reservations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body2),
    });
    assert.strictEqual(res2.status, 409);
    const err = await res2.json();
    assert.strictEqual(err.error, 'Unavailable');
  });

  test('wrong dates 400: checkOut must be after checkIn', async () => {
    // 1. GET with invalid dates
    const resGet = await fetch(`${baseUrl}/rooms/availability?checkIn=2026-11-15&checkOut=2026-11-15`);
    assert.strictEqual(resGet.status, 400);
    const errGet = await resGet.json();
    assert.strictEqual(errGet.error, 'InvalidDates');

    // 2. POST with invalid dates
    const body = {
      guest: { name: 'Omar', email: 'omar@example.com' },
      roomNumber: 'R8',
      checkIn: '2026-11-15',
      checkOut: '2026-11-15',
    };
    const resPost = await fetch(`${baseUrl}/reservations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.strictEqual(resPost.status, 400);
    const errPost = await resPost.json();
    assert.strictEqual(errPost.error, 'InvalidDates');
  });

  test('cancel 204 then 404', async () => {
    // First cancel existing R101 from previous test
    const res1 = await fetch(`${baseUrl}/reservations/R101`, {
      method: 'DELETE',
    });
    assert.strictEqual(res1.status, 204);

    // Cancel again -> 404
    const res2 = await fetch(`${baseUrl}/reservations/R101`, {
      method: 'DELETE',
    });
    assert.strictEqual(res2.status, 404);
    const err = await res2.json();
    assert.strictEqual(err.error, 'NotFound');
  });

  test('the second search is answered by the cache', async () => {
    const app = setupApp();
    const srv = app.server;
    await new Promise(resolve => srv.listen(0, resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      const searchUrl = `${url}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`;
      const res1 = await fetch(searchUrl);
      const first = await res1.text();

      const res2 = await fetch(searchUrl);
      const second = await res2.text();
      assert.strictEqual(second, first);

      const statsRes = await fetch(`${url}/stats`);
      const statsJson = await statsRes.json();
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
      const res1 = await fetch(searchUrl);
      const rooms1 = await res1.json();
      assert.strictEqual(rooms1.length, 2);

      const mayaRes = await fetch(`${url}/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guest: { name: 'Maya', email: 'maya@example.com' },
          roomNumber: 'R7',
          checkIn: '2026-11-12',
          checkOut: '2026-11-14',
        }),
      });
      assert.strictEqual(mayaRes.status, 201);

      const res2 = await fetch(searchUrl);
      const rooms2 = await res2.json();
      assert.strictEqual(rooms2.length, 1);
      assert.strictEqual(rooms2[0].number, 'R8');

      const delRes = await fetch(`${url}/reservations/R101`, { method: 'DELETE' });
      assert.strictEqual(delRes.status, 204);

      const res3 = await fetch(searchUrl);
      const rooms3 = await res3.json();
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
      const book = (name, email) => fetch(`${url}/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guest: { name, email },
          roomNumber: 'R7',
          checkIn: '2026-11-12',
          checkOut: '2026-11-14',
        }),
      });

      const [res1, res2] = await Promise.all([
        book('Maya', 'maya@example.com'),
        book('Omar', 'omar@example.com'),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      assert.deepStrictEqual(statuses, [201, 409]);

      const searchRes = await fetch(`${url}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`);
      const freeRooms = await searchRes.json();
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
      const res = await fetch(`${url}/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guest: { name: 'Maya', email: 'maya@example.com' },
          roomNumber: 'R7',
          checkIn: '2026-11-12',
          checkOut: '2026-11-14',
        }),
      });

      assert.strictEqual(res.status, 201);
      const body = await res.json();
      assert.strictEqual(body.id, 'R101');
      assert.strictEqual(body.status, 'Confirmed');
      assert.strictEqual(body.notificationFailed, true);
      assert.strictEqual(failingSender.failed, 1);

      const searchRes = await fetch(`${url}/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14`);
      const freeRooms = await searchRes.json();
      assert.deepStrictEqual(freeRooms.map(r => r.number), ['R8']);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });
});
