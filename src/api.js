// src/api.js
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DateRange, Guest } from './reservations/index.js';
import { Room } from './rooms/index.js';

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

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  const json = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

export function createServer(bookingService, roomCatalog, stats = new Stats(), cache = null) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method;

    try {
      // 0. GET /stats
      if (method === 'GET' && pathname === '/stats') {
        const { searches, databaseQueries, cacheHits, cacheMisses } = stats;
        return sendJson(res, 200, { searches, databaseQueries, cacheHits, cacheMisses });
      }

      // 1. GET /openapi.yaml
      if (method === 'GET' && (pathname === '/openapi.yaml' || pathname === '/openapi.yml')) {
        const specPath = path.resolve('docs/openapi.yaml');
        const content = await fs.readFile(specPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/yaml; charset=utf-8',
          'Content-Length': Buffer.byteLength(content),
        });
        return res.end(content);
      }

      // 2. GET /rooms/availability
      if (method === 'GET' && pathname === '/rooms/availability') {
        const checkInStr = url.searchParams.get('checkIn');
        const checkOutStr = url.searchParams.get('checkOut');
        const limitStr = url.searchParams.get('limit');
        const after = url.searchParams.get('after');

        if (!checkInStr || !checkOutStr) {
          return sendJson(res, 400, { error: 'InvalidDates' });
        }

        const checkIn = new Date(checkInStr);
        const checkOut = new Date(checkOutStr);
        const stay = new DateRange(checkIn, checkOut);

        if (!stay.isValid()) {
          return sendJson(res, 400, { error: 'InvalidDates' });
        }

        if (stats) stats.searches++;

        let allRooms = [];
        if (roomCatalog && typeof roomCatalog.all === 'function') {
          allRooms = await roomCatalog.all();
        } else if (Array.isArray(bookingService.rooms)) {
          allRooms = bookingService.rooms;
        } else if (typeof bookingService.rooms?.all === 'function') {
          allRooms = await bookingService.rooms.all();
        }

        let freeRooms;
        if (cache) {
          const key = await cache.key(checkInStr, checkOutStr);
          const cached = await cache.get(key);
          if (cached !== null && cached !== undefined) {
            if (stats) stats.cacheHits++;
            const numbers = cached.length ? cached.split(',') : [];
            freeRooms = allRooms.filter(r => numbers.includes(r.number ?? r.id));
          } else {
            if (stats) stats.cacheMisses++;
            freeRooms = await bookingService.findFreeRooms(stay);
            const numbers = freeRooms.map(r => r.number ?? r.id).sort().join(',');
            await cache.set(key, numbers);
          }
        } else {
          freeRooms = await bookingService.findFreeRooms(stay);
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
        return sendJson(res, 200, payload);
      }

      // 3. POST /reservations
      if (method === 'POST' && pathname === '/reservations') {
        let body;
        try {
          body = await parseBody(req);
        } catch {
          return sendJson(res, 400, { error: 'InvalidDates' });
        }

        const { guest: guestData, roomNumber, checkIn: inStr, checkOut: outStr } = body || {};
        if (!guestData || !roomNumber || !inStr || !outStr) {
          return sendJson(res, 400, { error: 'InvalidDates' });
        }

        const checkIn = new Date(inStr);
        const checkOut = new Date(outStr);
        const stay = new DateRange(checkIn, checkOut);

        if (!stay.isValid()) {
          return sendJson(res, 400, { error: 'InvalidDates' });
        }

        let allRooms = [];
        if (roomCatalog && typeof roomCatalog.all === 'function') {
          allRooms = await roomCatalog.all();
        } else if (Array.isArray(bookingService.rooms)) {
          allRooms = bookingService.rooms;
        } else if (typeof bookingService.rooms?.all === 'function') {
          allRooms = await bookingService.rooms.all();
        }

        const room = allRooms.find(r => (r.number ?? r.id) === roomNumber) || new Room(roomNumber, 'Standard');
        const guest = new Guest(guestData.name, guestData.email);

        const result = await bookingService.reserve(guest, room, stay);

        if (result.outcome === 'Accepted') {
          if (cache) await cache.invalidate();
          const responseBody = {
            id: result.reservationId,
            status: 'Confirmed',
          };
          if (result.notificationFailed) {
            responseBody.notificationFailed = true;
          }
          return sendJson(res, 201, responseBody);
        }
        if (result.outcome === 'Unavailable') {
          return sendJson(res, 409, { error: 'Unavailable' });
        }
        return sendJson(res, 400, { error: 'InvalidDates' });
      }

      // 4. DELETE /reservations/:id
      const deleteMatch = pathname.match(/^\/reservations\/([^/]+)$/);
      if (method === 'DELETE' && deleteMatch) {
        const id = decodeURIComponent(deleteMatch[1]);
        const cancelled = await bookingService.cancel(id);
        if (cancelled) {
          if (cache) await cache.invalidate();
          res.writeHead(204);
          return res.end();
        }
        return sendJson(res, 404, { error: 'NotFound' });
      }

      // Unknown route
      return sendJson(res, 404, { error: 'NotFound' });
    } catch (err) {
      console.error('API Error:', err);
      return sendJson(res, 500, { error: 'InternalServerError' });
    }
  });

  return server;
}
