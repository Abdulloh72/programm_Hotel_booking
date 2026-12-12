/**
 * test/resilience.test.js
 * P10 – Availability (S3): bookings stay Accepted and saved when the email provider stops answering;
 * every failed message is counted, circuit breaker fails fast, and queued messages can be retried.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BookingService, Guest, DateRange } from '../src/reservations/index.js';
import { Room } from '../src/rooms/index.js';
import { InMemoryReservationStore } from '../src/reservations/internal/store.js';
import { EmailNotificationSender } from '../src/notifications/internal/email.js';
import { ResilientNotificationSender, CircuitState } from '../src/notifications/internal/resilient.js';
import { InMemoryPaymentService } from '../src/payments/internal/in-memory.js';

function nov(checkIn, checkOut) {
  return new DateRange(new Date(2026, 10, checkIn), new Date(2026, 10, checkOut));
}

test('S3: hanging email provider times out quickly without losing the booking', async () => {
  const hangingSender = {
    sent: 0,
    sendConfirmation() {
      // Never resolves (simulates provider stopping answering)
      return new Promise(() => {});
    },
  };

  const resilient = new ResilientNotificationSender(hangingSender, { timeoutMs: 25 });
  const store = new InMemoryReservationStore();
  const service = new BookingService(
    [new Room('R7', 'Standard')], store, new InMemoryPaymentService(), resilient
  );

  const result = await service.reserve(
    new Guest('Maya', 'maya@example.com'),
    new Room('R7', 'Standard'),
    nov(12, 14)
  );

  assert.strictEqual(result.outcome, 'Accepted');
  assert.strictEqual(result.reservationId, 'R101');
  assert.strictEqual(result.notificationFailed, true);
  assert.strictEqual(store.count(), 1);
  assert.strictEqual(resilient.sent, 0);
  assert.strictEqual(resilient.failed, 1);
  assert.strictEqual(resilient.pending.length, 1);
});

test('S3: circuit breaker opens during outage, keeps 0 lost bookings, and counts all failed messages', async () => {
  let innerAttempts = 0;
  const downProvider = {
    sendConfirmation() {
      innerAttempts += 1;
      throw new Error('503 Service Unavailable');
    },
  };

  let currentTime = 1000;
  const resilient = new ResilientNotificationSender(downProvider, {
    timeoutMs: 50,
    failureThreshold: 3,
    resetTimeoutMs: 600000, // 10 minutes
    now: () => currentTime,
  });

  const rooms = Array.from({ length: 20 }, (_, i) => new Room(`R${i + 1}`, 'Standard'));
  const store = new InMemoryReservationStore();
  const balances = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [`guest${i}@example.com`, 500])
  );
  const service = new BookingService(rooms, store, new InMemoryPaymentService(balances), resilient);

  for (let i = 0; i < 20; i++) {
    const result = await service.reserve(
      new Guest(`Guest${i}`, `guest${i}@example.com`),
      rooms[i],
      nov(12, 14)
    );
    assert.strictEqual(result.outcome, 'Accepted');
    assert.strictEqual(result.notificationFailed, true);
  }

  assert.strictEqual(resilient.state, CircuitState.OPEN);
  // Only first 3 attempts hit the down provider; the remaining 17 failed fast via circuit breaker.
  assert.strictEqual(innerAttempts, 3);
  assert.strictEqual(store.count(), 20);
  assert.strictEqual(resilient.failed, 20);
  assert.strictEqual(resilient.sent, 0);
  assert.strictEqual(resilient.pending.length, 20);
});

test('S3: circuit recovers after cooldown and retryFailed() delivers queued confirmations', async () => {
  let providerUp = false;
  const flakyProvider = new EmailNotificationSender();
  const controlledProvider = {
    sendConfirmation(confirmation) {
      if (!providerUp) {
        throw new Error('Provider down');
      }
      return flakyProvider.sendConfirmation(confirmation);
    },
  };

  let currentTime = 0;
  const resilient = new ResilientNotificationSender(controlledProvider, {
    timeoutMs: 50,
    failureThreshold: 2,
    resetTimeoutMs: 10000,
    now: () => currentTime,
  });

  const r7 = new Room('R7', 'Standard');
  const r8 = new Room('R8', 'Deluxe');
  const store = new InMemoryReservationStore();
  const service = new BookingService([r7, r8], store, new InMemoryPaymentService(), resilient);

  // Two failures trip the circuit to OPEN
  await service.reserve(new Guest('Maya', 'maya@example.com'), r7, nov(12, 14));
  await service.reserve(new Guest('Omar', 'omar@example.com'), r8, nov(12, 14));
  assert.strictEqual(resilient.state, CircuitState.OPEN);
  assert.strictEqual(resilient.pending.length, 2);

  // Advance clock past cooldown -> HALF_OPEN, provider comes back up
  currentTime += 10000;
  assert.strictEqual(resilient.state, CircuitState.HALF_OPEN);
  providerUp = true;

  const r9 = new Room('R9', 'Suite');
  const recoveredResult = await service.reserve(new Guest('Nora', 'nora@example.com'), r9, nov(12, 14));
  assert.strictEqual(recoveredResult.outcome, 'Accepted');
  assert.strictEqual(recoveredResult.notificationFailed, false);
  assert.strictEqual(resilient.state, CircuitState.CLOSED);

  // Retry previously queued failed confirmations
  const retryReport = await resilient.retryFailed();
  assert.deepStrictEqual(retryReport, { retriedSent: 2, remaining: 0 });
  assert.strictEqual(resilient.sent, 3);
  assert.strictEqual(flakyProvider.sent, 3);
});
