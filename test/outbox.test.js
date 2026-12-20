import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OutboxRelay } from '../src/reservations/internal/outbox.js';
import { handleDelivery } from '../src/notifications/internal/email-service.js';
import { RedisStreamBroker } from '../src/broker.js';

test('email inbox deduplicates a redelivered outbox note', async () => {
  const seen = new Set();
  const sent = [];
  const inbox = {
    async record(noteId) {
      if (seen.has(noteId)) return false;
      seen.add(noteId);
      return true;
    },
  };
  const sender = { async sendConfirmation(message) { sent.push(message); } };
  const delivery = {
    noteId: 9001,
    event: 'BookingConfirmed',
    reservationId: 'R101',
    payload: {
      reservationId: 'R101',
      guestEmail: 'maya@example.com',
      room: 'R7',
      checkIn: '2026-11-12',
      checkOut: '2026-11-14',
    },
  };

  assert.equal(await handleDelivery(delivery, inbox, sender), true);
  assert.equal(await handleDelivery(delivery, inbox, sender), false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].roomNumber, 'R7');
});

test('relay publishes before marking the outbox row sent', async () => {
  const order = [];
  const client = {
    async query(sql) {
      if (sql === 'BEGIN') return {};
      if (sql.includes('SELECT note_id')) {
        return { rows: [{ note_id: 9001, event: 'BookingConfirmed', reservation_id: 'R101', payload: {} }] };
      }
      if (sql.includes('UPDATE outbox SET sent')) {
        order.push('mark-sent');
        return { rowCount: 1 };
      }
      if (sql === 'COMMIT') { order.push('commit'); return {}; }
      if (sql === 'ROLLBACK') { order.push('rollback'); return {}; }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {},
  };
  const pool = { async connect() { return client; } };
  const broker = { async publish() { order.push('publish'); } };
  const relay = new OutboxRelay(pool, broker);

  assert.equal(await relay.passOnce(), true);
  assert.deepEqual(order, ['publish', 'mark-sent', 'commit']);
});

test('relay leaves a published row unmarked when the process fails before marking', async () => {
  const order = [];
  const client = {
    async query(sql) {
      if (sql === 'BEGIN') return {};
      if (sql.includes('SELECT note_id')) {
        return { rows: [{ note_id: 9001, event: 'BookingConfirmed', reservation_id: 'R101', payload: {} }] };
      }
      if (sql === 'ROLLBACK') { order.push('rollback'); return {}; }
      if (sql.includes('UPDATE outbox SET sent')) order.push('mark-sent');
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {},
  };
  const relay = new OutboxRelay(
    { async connect() { return client; } },
    { async publish() { order.push('publish'); } },
    async () => { throw new Error('simulated crash'); }
  );

  await assert.rejects(relay.passOnce(), /simulated crash/);
  assert.deepEqual(order, ['publish', 'rollback']);
});

test('Redis stream broker encodes notes and decodes consumer deliveries', async () => {
  const commands = [];
  const redis = {
    isOpen: true,
    async sendCommand(command) {
      commands.push(command);
      if (command[0] === 'XAUTOCLAIM') {
        return ['0-0', [['42-0', ['noteId', '9001', 'event', 'BookingConfirmed', 'reservationId', 'R101', 'payload', '{"room":"R7"}']]], []];
      }
      return '42-0';
    },
  };
  const broker = new RedisStreamBroker(redis, 'consumer-1');
  await broker.publish({
    id: 9001,
    event: 'BookingConfirmed',
    reservationId: 'R101',
    payload: { room: 'R7' },
  });
  const [delivery] = await broker.read();
  await broker.acknowledge(delivery);

  assert.equal(commands[0][0], 'XADD');
  assert.equal(delivery.noteId, '9001');
  assert.equal(delivery.event, 'BookingConfirmed');
  assert.equal(delivery.streamId, '42-0');
  assert.deepEqual(delivery.payload, { room: 'R7' });
  assert.equal(commands[2][0], 'XACK');
});

test('Redis RESP3 stream maps decode to the same delivery shape', async () => {
  const redis = {
    isOpen: true,
    async sendCommand(command) {
      if (command[0] === 'XAUTOCLAIM') return ['0-0', [], []];
      return new Map([['notes', [{
        id: '43-0',
        message: new Map([
          ['noteId', '9002'],
          ['event', 'BookingConfirmed'],
          ['reservationId', 'R102'],
          ['payload', '{"room":"R8"}'],
        ]),
      }]]]);
    },
  };
  const broker = new RedisStreamBroker(redis, 'consumer-2');

  assert.deepEqual(await broker.read(), [{
    streamId: '43-0',
    noteId: '9002',
    event: 'BookingConfirmed',
    reservationId: 'R102',
    payload: { room: 'R8' },
  }]);
});
