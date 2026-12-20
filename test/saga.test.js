import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { BookingSaga, SagaOutcome, SagaState } from '../src/api-saga.js';
import { createServer } from '../src/api.js';
import { InMemorySagaRunStore } from '../src/reservations/internal/saga-run-store.js';
import { InMemoryIdempotencyStore } from '../src/reservations/internal/idempotency-store.js';
import { InMemoryReservationStore } from '../src/reservations/internal/store.js';
import { BookingService, DateRange, Guest } from '../src/reservations/index.js';
import { Room } from '../src/rooms/index.js';
import { InMemoryFrontDesk } from '../src/rooms/internal/front-desk.js';
import { InMemoryCardCompany } from '../src/payments/internal/in-memory.js';
import { InMemoryRoomCatalog } from '../src/rooms/internal/catalog.js';

const client = axios.create({ validateStatus: () => true });
function fixture({ balances, afterCharge } = {}) {
  const room = new Room('R7', 'Standard');
  const guest = new Guest('Maya', 'maya@example.com');
  const stay = new DateRange(new Date('2026-11-12'), new Date('2026-11-14'));
  const store = new InMemoryReservationStore();
  const keys = new InMemoryIdempotencyStore();
  const runs = new InMemorySagaRunStore();
  const frontDesk = new InMemoryFrontDesk();
  const sent = [];
  const service = new BookingService(
    [room], store, {}, { sendConfirmation: async message => sent.push(message) }, 0, frontDesk
  );
  const card = new InMemoryCardCompany(
    balances ?? { 'maya@example.com': 500 }
  );
  const hotel = work => work({ service, keys, runs });
  const saga = new BookingSaga(hotel, card, { afterCharge });
  return { room, guest, stay, store, keys, runs, frontDesk, sent, service, card, hotel, saga };
}

test('saga confirms the hold and replaying its key charges once', async () => {
  const app = fixture();
  const first = await app.saga.book(app.guest, app.room, app.stay, {
    key: 'booking-1',
    requestHash: 'same-request',
  });
  const replay = await app.saga.book(app.guest, app.room, app.stay, {
    key: 'booking-1',
    requestHash: 'same-request',
  });

  assert.equal(first.outcome, SagaOutcome.Booked);
  assert.equal(replay.reservationId, first.reservationId);
  assert.equal(app.store.find(first.reservationId).status, 'Confirmed');
  assert.equal(app.runs.find(first.reservationId).state, SagaState.Done);
  assert.deepEqual(app.card.calls, ['charge c-R101']);
  assert.equal(app.sent.length, 1);
});

test('a card decline releases the hold and makes the idempotency key reusable', async () => {
  const app = fixture({ balances: { 'maya@example.com': 0 } });
  const declined = await app.saga.book(app.guest, app.room, app.stay, {
    key: 'booking-2',
    requestHash: 'same-request',
  });
  assert.equal(declined.outcome, SagaOutcome.DepositDeclined);
  assert.equal(app.store.find('R101').status, 'Cancelled');

  app.card.balances.set(app.guest.email, 500);
  const retry = await app.saga.book(app.guest, app.room, app.stay, {
    key: 'booking-2',
    requestHash: 'same-request',
  });
  assert.equal(retry.outcome, SagaOutcome.Booked);
  assert.equal(retry.reservationId, 'R102');
});

test('recovery after a charge replays the card request without a second debit', async () => {
  const app = fixture({
    afterCharge: async () => { throw new Error('simulated process crash'); },
  });
  await assert.rejects(app.saga.book(app.guest, app.room, app.stay), /simulated process crash/);
  assert.equal(app.card.balances.get(app.guest.email), 260);

  const recovery = new BookingSaga(app.hotel, app.card);
  const resumed = await recovery.resumeUnfinished();
  assert.deepEqual(resumed, [{
    reservationId: 'R101',
    found: SagaState.RoomReserved,
    ended: SagaState.Done,
  }]);
  assert.equal(app.card.balances.get(app.guest.email), 260);
  assert.equal(app.store.find('R101').status, 'Confirmed');
});

test('a withdrawn room is released and its charge is refunded', async () => {
  let app;
  app = fixture({
    afterCharge: async () => app.frontDesk.outOfService.add('R7'),
  });
  const result = await app.saga.book(app.guest, app.room, app.stay);

  assert.equal(result.outcome, SagaOutcome.RoomWithdrawn);
  assert.equal(app.store.find('R101').status, 'Cancelled');
  assert.equal(app.card.balances.get(app.guest.email), 500);
  assert.equal(app.runs.find('R101').state, SagaState.Compensated);
  assert.equal(app.sent.length, 0);
});

test('a refused refund leaves the saga in the in-tray state', async () => {
  let app;
  app = fixture({
    afterCharge: async () => {
      app.frontDesk.outOfService.add('R7');
      app.card.closeCard(app.guest.email);
    },
  });
  await app.saga.book(app.guest, app.room, app.stay);

  assert.equal(app.runs.find('R101').state, SagaState.Stuck);
  assert.match(app.runs.find('R101').note, /refund r-R101 refused/);
  assert.equal(app.store.find('R101').status, 'Cancelled');
});

test('availability does not advertise an out-of-service room', async () => {
  const app = fixture();
  app.frontDesk.outOfService.add('R7');
  assert.deepEqual(await app.service.findFreeRooms(app.stay), []);
});

test('HTTP booking route runs the saga and returns its completed result', async () => {
  const app = fixture();
  const catalog = new InMemoryRoomCatalog([app.room]);
  const server = createServer(app.service, catalog, undefined, null, app.keys, null, undefined, app.saga);
  await new Promise(resolve => server.listen(0, resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  try {
    const response = await client.post(`${url}/reservations`, {
      guest: { name: app.guest.name, email: app.guest.email },
      roomNumber: 'R7',
      checkIn: '2026-11-12',
      checkOut: '2026-11-14',
    });
    assert.equal(response.status, 201);
    assert.deepEqual(response.data, { id: 'R101', status: 'Confirmed' });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
