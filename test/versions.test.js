import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { compare, Comparison, advance } from '../src/reservations/versions.js';
import { createServer } from '../src/api.js';
import { Room } from '../src/rooms/index.js';
import { InMemoryRoomCatalog } from '../src/rooms/internal/catalog.js';
import { BookingService } from '../src/reservations/index.js';
import { InMemoryReservationStore } from '../src/reservations/internal/store.js';
import { InMemoryPaymentService } from '../src/payments/internal/in-memory.js';

const client = axios.create({ validateStatus: () => true });

test('version vectors distinguish older and incomparable edits deterministically', () => {
  assert.equal(compare({ A: 1 }, { A: 2 }), Comparison.Older);
  assert.equal(compare({ A: 2 }, { A: 1 }), Comparison.Newer);
  assert.equal(compare({ A: 1 }, { B: 1 }), Comparison.Clash);
  assert.deepEqual(advance({ Z: 1 }, { A: 2 }), { A: 3, Z: 1 });
});

test('special-request endpoint accepts an edit and preserves an incomparable clash', async () => {
  const catalog = new InMemoryRoomCatalog([new Room('R7', 'Standard')]);
  const store = new InMemoryReservationStore();
  const service = new BookingService(
    catalog.all(), store, new InMemoryPaymentService(), { sendConfirmation: async () => {} }
  );
  const server = createServer(service, catalog);
  await new Promise(resolve => server.listen(0, resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  try {
    const booked = await client.post(`${url}/reservations`, {
      guest: { name: 'Maya', email: 'maya@example.com' },
      roomNumber: 'R7',
      checkIn: '2026-11-12',
      checkOut: '2026-11-14',
    });
    assert.equal(booked.status, 201);

    const applied = await client.put(`${url}/reservations/R101/special-request`, {
      specialRequest: 'Baby cot',
      basedOn: {},
    });
    assert.equal(applied.status, 200);
    assert.deepEqual(applied.data.version, { A: 1 });

    const retry = await client.put(`${url}/reservations/R101/special-request`, {
      specialRequest: 'Baby cot',
      basedOn: {},
    });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.data.version, { A: 1 });

    const stale = await client.put(`${url}/reservations/R101/special-request`, {
      specialRequest: 'Quiet room',
      basedOn: {},
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.title, 'VersionStale');

    const ahead = await client.put(`${url}/reservations/R101/special-request`, {
      specialRequest: 'Late checkout',
      basedOn: { A: 2 },
    });
    assert.equal(ahead.status, 400);

    const clash = await client.put(`${url}/reservations/R101/special-request`, {
      specialRequest: 'Quiet room',
      basedOn: { B: 1 },
    });
    assert.equal(clash.status, 409);
    assert.equal(clash.data.title, 'EditClash');
    assert.equal(store.clashes.size, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
