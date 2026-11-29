/**
 * test/api.test.js
 * P07 – API tests: 4 tests through HTTP client (search 200, book 201 then 409, wrong dates 400, cancel 204 then 404)
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/api.js';
import { Room } from '../src/rooms/index.js';
import { InMemoryRoomCatalog } from '../src/rooms/internal/catalog.js';
import { BookingService } from '../src/reservations/index.js';
import { InMemoryReservationStore } from '../src/reservations/internal/store.js';
import { EmailNotificationSender } from '../src/notifications/internal/email.js';

function setupApp() {
  const catalog = new InMemoryRoomCatalog([
    new Room('R7', 'Standard'),
    new Room('R8', 'Deluxe'),
  ]);
  const store = new InMemoryReservationStore();
  const notifications = new EmailNotificationSender();
  const service = new BookingService(catalog.all(), store, notifications);
  const server = createServer(service, catalog);
  return { server, service, store };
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
});
