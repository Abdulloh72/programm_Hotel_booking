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

const SPECIAL_REQUEST_LIMIT = 200;
const MAX_COUNTER = 2147483647;
const EDIT_DETAIL = 'specialRequest must be null or a non-empty string of at most 200 characters, and basedOn must be an object of non-negative int32 counters.';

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

  lockSpecialRequest(reservationId) {
    this.#stats.databaseQueries++;
    return this.#store.lockSpecialRequest(reservationId);
  }

  writeSpecialRequest(reservationId, text, version) {
    this.#stats.databaseQueries++;
    return this.#store.writeSpecialRequest(reservationId, text, version);
  }

  keepClash(reservationId, kept, otherText, otherVersion) {
    this.#stats.databaseQueries++;
    return this.#store.keepClash(reservationId, kept, otherText, otherVersion);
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

function parseEdit(body) {
  if (
    typeof body !== 'object' ||
    body === null ||
    !Object.hasOwn(body, 'specialRequest') ||
    !Object.hasOwn(body, 'basedOn')
  ) return null;

  const { specialRequest, basedOn } = body;
  if (
    specialRequest !== null &&
    (typeof specialRequest !== 'string' || specialRequest.length === 0 || [...specialRequest].length > SPECIAL_REQUEST_LIMIT)
  ) return null;
  if (
    typeof basedOn !== 'object' ||
    basedOn === null ||
    Array.isArray(basedOn) ||
    !Object.values(basedOn).every(
      count => Number.isInteger(count) && count >= 0 && count <= MAX_COUNTER
    )
  ) return null;
  return { text: specialRequest, basedOn };
}

function editToHttp(edit, reservationId) {
  if (edit.outcome === 'Applied') {
    return jsonAnswer(200, {
      id: reservationId,
      specialRequest: edit.text,
      version: edit.version,
    });
  }
  if (edit.outcome === 'Stale') {
    return problemAnswer(409, 'VersionStale', 'Your copy is older than the reservation: read it again, then make your change.');
  }
  if (edit.outcome === 'Clash') {
    return problemAnswer(409, 'EditClash', 'This change and the reservation were edited independently. Both are kept for the front desk to resolve.');
  }
  if (edit.outcome === 'Ahead') {
    return problemAnswer(400, 'InvalidRequest', 'basedOn counts changes on machine A that machine A never made.');
  }
  return problemAnswer(404, 'NotFound', `There is no confirmed reservation ${reservationId}.`);
}

function sagaAnswerToHttp(result) {
  if (result.keyReused) {
    return problemAnswer(422, 'IdempotencyKeyReused', 'This key was used for a different request.');
  }
  if (result.inProgress) {
    const answer = problemAnswer(409, 'BookingInProgress', 'This booking is still being processed. Try again shortly.');
    answer.headers['Retry-After'] = '1';
    return answer;
  }
  if (result.refused === 'InvalidDates') return jsonAnswer(400, { error: 'InvalidDates' });
  if (result.refused === 'Unavailable') return jsonAnswer(409, { error: 'Unavailable' });
  if (result.outcome === 'Booked') {
    return jsonAnswer(201, { id: result.reservationId, status: 'Confirmed' });
  }
  if (result.outcome === 'DepositDeclined') {
    return problemAnswer(402, 'DepositDeclined', 'The card company declined the deposit for this stay. Nothing was taken.');
  }
  if (result.outcome === 'RoomWithdrawn') {
    return problemAnswer(409, 'RoomWithdrawn', 'The room was taken out of service after the deposit was charged; the charge was refunded or needs attention.');
  }
  if (result.outcome === 'DepositUnconfirmed') {
    return problemAnswer(503, 'DepositUnconfirmed', 'The card company did not confirm the charge; the booking was released and compensation is being retried.');
  }
  return problemAnswer(503, 'NotBooked', 'The booking could not be completed.');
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
  ownWrites = new ReadYourWrites(Date.now, 5),
  saga = null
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
    const allRooms = await resolveAllRooms(roomCatalog, null);
    const room = allRooms.find(r => (r.number ?? r.id) === roomNumber) || new Room(roomNumber, 'Standard');
    const guest = new Guest(guestData.name, guestData.email);

    let answer;
    if (saga) {
      const result = await saga.book(
        guest,
        room,
        stay,
        { key: key ?? null, requestHash: hash }
      );
      answer = sagaAnswerToHttp(result);
    } else {
      answer = await runInUnitOfWork(async (bookingService, keys) => {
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
    }

    if (answer.status === 201 && cache && !saga) {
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
        specialRequest: found.specialRequest ?? null,
        version: found.version ?? {},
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

  app.put('/reservations/:id/special-request', async (req, res) => {
    const edit = parseEdit(req.body);
    if (edit === null) return sendAnswer(res, problemAnswer(400, 'InvalidRequest', EDIT_DETAIL));
    const answer = await runInUnitOfWork(async bookingService =>
      editToHttp(
        await bookingService.editSpecialRequest(req.params.id, edit.text, edit.basedOn),
        req.params.id
      )
    );
    if (answer.status === 200) ownWrites.remember(res);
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
