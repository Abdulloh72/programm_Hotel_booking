// src/api.js
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DateRange, Guest } from './reservations/index.js';
import { Room } from './rooms/index.js';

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

export function createServer(bookingService, roomCatalog) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method;

    try {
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

        let freeRooms = await bookingService.findFreeRooms(stay);

        if (after) {
          freeRooms = freeRooms.filter(r => (r.number ?? r.id) > after);
        }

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
          return sendJson(res, 201, {
            id: result.reservationId,
            status: 'Confirmed',
          });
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
