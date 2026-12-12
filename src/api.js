// src/api.js
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { DateRange, Guest } from './reservations/index.js';
import { InMemoryIdempotencyStore } from './reservations/internal/idempotency-store.js';
import { Room } from './rooms/index.js';
import { ReadFrom, ReadYourWrites, READ_FROM_HEADER } from './api-reads.js';

// The four counters of GET /stats. Node.js runs one request's code at a time, so ++ is exact.
export class Stats {
  searches = 0;
  databaseQueries = 0;
  cacheHits = 0;
  cacheMisses = 0;
}

// Passes every call on to the real store and counts it: each call is one question to the database.
export class CountingReservationStore {
  #store;
  #stats;

  constructor(store, stats) {
    this.#store = store;
    this.#stats = stats;
  }

  get count() {
    this.#stats.databaseQueries++;
    return this.#store.count;
  }

  hasOverlap(room, stay) {
    this.#stats.databaseQueries++;
    return this.#store.hasOverlap(room, stay);
  }

  nextReservationId() {
    this.#stats.databaseQueries++;
    return this.#store.nextReservationId();
  }

  save(reservation) {
    this.#stats.databaseQueries++;
    return this.#store.save(reservation);
  }

  find(id) {
    this.#stats.databaseQueries++;
    return this.#store.find(id);
  }

  cancel(id) {
    if (typeof this.#store.cancel === 'function') {
      this.#stats.databaseQueries++;
      return this.#store.cancel(id);
    }
    const found = this.find(id);
    if (found instanceof Promise) {
      return found.then(r => (r ? r.cancel() : false));
    }
    return found ? found.cancel() : false;
  }

  countConfirmed(room, stay) {
    this.#stats.databaseQueries++;
    return this.#store.countConfirmed(room, stay);
  }
}

async function resolveAllRooms(roomCatalog, bookingService) {
  if (roomCatalog && typeof roomCatalog.all === 'function') {
    return roomCatalog.all();
  }
  if (Array.isArray(bookingService.rooms)) {
    return bookingService.rooms;
  }
  if (typeof bookingService.rooms?.all === 'function') {
    return bookingService.rooms.all();
  }
  return [];
}

function parseDateRange(checkInStr, checkOutStr) {
  if (!checkInStr || !checkOutStr) return null;
  const stay = new DateRange(new Date(checkInStr), new Date(checkOutStr));
  return stay.isValid() ? stay : null;
}

function requestHash(guestName, guestEmail, roomNumber, checkIn, checkOut) {
  return crypto
    .createHash('md5')
    .update(`${guestName}|${guestEmail}|${roomNumber}|${checkIn}|${checkOut}`)
    .digest('hex');
}

function jsonAnswer(status, body) {
  return { status, body, headers: {} };
}

function problemAnswer(status, title, detail) {
  return {
    status,
    body: { title, status, detail },
    headers: { 'Content-Type': 'application/problem+json' },
  };
}

function emptyAnswer(status) {
  return { status, body: undefined, headers: {} };
}

function sendAnswer(res, answer) {
  for (const [header, value] of Object.entries(answer.headers || {})) {
    res.setHeader(header, value);
  }
  if (answer.body === undefined) {
    return res.status(answer.status).end();
  }
  return res.status(answer.status).json(answer.body);
}

export function createServer(
  bookingServiceOrUnitOfWork,
  roomCatalog,
  stats = new Stats(),
  cache = null,
  idempotencyStore = new InMemoryIdempotencyStore(),
  reads = null,
  ownWrites = new ReadYourWrites(Date.now, 5)
) {
  const runInUnitOfWork = typeof bookingServiceOrUnitOfWork === 'function'
    ? bookingServiceOrUnitOfWork
    : (work => work(bookingServiceOrUnitOfWork, idempotencyStore));
  const readRouter = reads ?? (async (wanted, work) => {
    if (typeof bookingServiceOrUnitOfWork === 'function') {
      return {
        answer: await runInUnitOfWork(async service => work(service)),
        from: ReadFrom.Primary,
      };
    }
    return { answer: await work(bookingServiceOrUnitOfWork), from: ReadFrom.Primary };
  });

  const app = express();
  app.use(express.json());

  // 0. GET /stats
  app.get('/stats', (req, res) => {
    const { searches, databaseQueries, cacheHits, cacheMisses } = stats;
    res.status(200).json({ searches, databaseQueries, cacheHits, cacheMisses });
  });

  // 1. GET /openapi.yaml
  app.get(['/openapi.yaml', '/openapi.yml'], async (req, res) => {
    const specPath = path.resolve('docs/openapi.yaml');
    const content = await fs.readFile(specPath, 'utf8');
    res.status(200).type('application/yaml; charset=utf-8').send(content);
  });

  // 2. GET /rooms/availability
  app.get('/rooms/availability', async (req, res) => {
    const { checkIn: checkInStr, checkOut: checkOutStr, limit: limitStr, after } = req.query;
    const stay = parseDateRange(checkInStr, checkOutStr);
    if (!stay) {
      return res.status(400).json({ error: 'InvalidDates' });
    }

    if (stats) stats.searches++;

    let freeRooms;
    let readFrom;
    if (cache) {
      const key = await cache.key(checkInStr, checkOutStr);
      const cached = await cache.get(key);
      if (cached !== null && cached !== undefined) {
        if (stats) stats.cacheHits++;
        const allRooms = await resolveAllRooms(
          roomCatalog,
          typeof bookingServiceOrUnitOfWork === 'function' ? null : bookingServiceOrUnitOfWork
        );
        const numbers = cached.length ? cached.split(',') : [];
        freeRooms = allRooms.filter(r => numbers.includes(r.number ?? r.id));
      } else {
        if (stats) stats.cacheMisses++;
        const result = await readRouter(ownWrites.choose(req), service =>
          service.findFreeRooms(stay)
        );
        freeRooms = await result.answer;
        readFrom = result.from;
        const numbers = freeRooms.map(r => r.number ?? r.id).sort().join(',');
        await cache.set(key, numbers);
      }
    } else {
      const result = await readRouter(ownWrites.choose(req), service =>
        service.findFreeRooms(stay)
      );
      freeRooms = await result.answer;
      readFrom = result.from;
    }

    if (after) {
      freeRooms = freeRooms.filter(r => (r.number ?? r.id) > after);
    }

    freeRooms.sort((a, b) => ((a.number ?? a.id) < (b.number ?? b.id) ? -1 : 1));

    if (limitStr) {
      const limit = parseInt(limitStr, 10);
      if (!isNaN(limit) && limit >= 0) {
        freeRooms = freeRooms.slice(0, limit);
      }
    }

    const payload = freeRooms.map(r => ({
      number: r.number ?? r.id,
      type: r.type,
    }));
    const answer = jsonAnswer(200, payload);
    if (readFrom) answer.headers[READ_FROM_HEADER] = readFrom;
    return sendAnswer(res, answer);
  });

  // 3. POST /reservations
  app.post('/reservations', async (req, res) => {
    const { guest: guestData, roomNumber, checkIn: inStr, checkOut: outStr } = req.body || {};
    if (!guestData || !guestData.name || !guestData.email || !roomNumber || !inStr || !outStr) {
      return res.status(400).json({ error: 'InvalidDates' });
    }

    const stay = parseDateRange(inStr, outStr);
    if (!stay) {
      return res.status(400).json({ error: 'InvalidDates' });
    }

    const key = req.get('Idempotency-Key');
    const hash = requestHash(guestData.name, guestData.email, roomNumber, inStr, outStr);

    const answer = await runInUnitOfWork(async (bookingService, keys) => {
      const allRooms = await resolveAllRooms(roomCatalog, bookingService);
      const room = allRooms.find(r => (r.number ?? r.id) === roomNumber) || new Room(roomNumber, 'Standard');
      const guest = new Guest(guestData.name, guestData.email);

      const toAnswer = result => {
        if (result.outcome === 'Accepted') {
          const responseBody = {
            id: result.reservationId,
            status: 'Confirmed',
          };
          if (result.notificationFailed) {
            responseBody.notificationFailed = true;
          }
          return jsonAnswer(201, responseBody);
        }
        if (result.outcome === 'Unavailable') {
          return jsonAnswer(409, { error: 'Unavailable' });
        }
        if (result.outcome === 'DepositDeclined') {
          return problemAnswer(402, 'DepositDeclined', 'The deposit for this stay was declined.');
        }
        if (result.outcome === 'PaymentsUnavailable') {
          return problemAnswer(503, 'NotBooked', 'The payments database did not answer; the reservation was not made.');
        }
        return jsonAnswer(400, { error: 'InvalidDates' });
      };

      // P11: no Idempotency-Key header keeps exact P10 behaviour.
      if (key === undefined) {
        return toAnswer(await bookingService.reserve(guest, room, stay));
      }

      // 1. Claim the key. Database primary key (or in-memory Map) decides who was first.
      const claim = await keys.claim(key, hash);
      if (!claim.claimed) {
        if (claim.storedHash !== hash) {
          return problemAnswer(422, 'IdempotencyKeyReused', 'This key was used for a different request.');
        }
        return jsonAnswer(201, {
          id: claim.storedReservationId,
          status: 'Confirmed',
        });
      }

      // 2. New key: make the booking, then remember the reservation id or release the key.
      const booking = await bookingService.reserve(guest, room, stay);
      if (booking.outcome === 'Accepted') {
        await keys.complete(key, booking.reservationId);
      } else {
        await keys.release(key);
      }
      return toAnswer(booking);
    });

    if (answer.status === 201 && cache) {
      await cache.invalidate();
    }
    if (answer.status === 201) {
      ownWrites.remember(res);
    }
    return sendAnswer(res, answer);
  });

  // P12: booking page. Reads are routed to the replica except for the writer's
  // own reads during the read-your-writes window.
  app.get('/reservations/:id', async (req, res) => {
    const routed = await readRouter(ownWrites.choose(req), async bookingService => {
      const found = await bookingService.findReservation(req.params.id);
      if (!found) {
        return problemAnswer(404, 'NotFound', `There is no reservation ${req.params.id}.`);
      }
      return jsonAnswer(200, {
        id: found.id,
        room: found.room.number ?? found.room.id ?? found.room,
        checkIn: found.stay.checkIn.toISOString().slice(0, 10),
        checkOut: found.stay.checkOut.toISOString().slice(0, 10),
        status: found.status,
      });
    });
    routed.answer.headers[READ_FROM_HEADER] = routed.from;
    return sendAnswer(res, routed.answer);
  });

  // 4. DELETE /reservations/:id
  app.delete('/reservations/:id', async (req, res) => {
    const answer = await runInUnitOfWork(async bookingService => {
      const cancelled = await bookingService.cancel(req.params.id);
      if (cancelled) {
        return emptyAnswer(204);
      }
      return jsonAnswer(404, { error: 'NotFound' });
    });

    if (answer.status === 204 && cache) {
      await cache.invalidate();
    }
    if (answer.status === 204) {
      ownWrites.remember(res);
    }
    return sendAnswer(res, answer);
  });

  // Unknown route
  app.use((req, res) => {
    res.status(404).json({ error: 'NotFound' });
  });

  // Error handler
  app.use((err, req, res, _next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'InvalidDates' });
    }
    console.error('API Error:', err);
    return res.status(500).json({ error: 'InternalServerError' });
  });

  return http.createServer(app);
}
