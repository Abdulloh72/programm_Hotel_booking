// main.js — P07 Hotel booking web app & wiring
// main.js is the only application file allowed to import from internal/

import pg from 'pg';
import { Room } from './src/rooms/index.js';
import { InMemoryRoomCatalog } from './src/rooms/internal/catalog.js';
import { PostgresRoomCatalog } from './src/rooms/internal/postgres_catalog.js';
import { BookingService, Guest, DateRange } from './src/reservations/index.js';
import { InMemoryReservationStore } from './src/reservations/internal/store.js';
import { PostgresReservationStore } from './src/reservations/internal/postgres_store.js';
import { InMemoryIdempotencyStore } from './src/reservations/internal/idempotency-store.js';
import { PostgresIdempotencyStore } from './src/reservations/internal/postgres-idempotency-store.js';
import { InMemoryPaymentService } from './src/payments/internal/in-memory.js';
import { PostgresPaymentService } from './src/payments/internal/postgres.js';
import { EmailNotificationSender } from './src/notifications/internal/email.js';
import { ResilientNotificationSender } from './src/notifications/internal/resilient.js';
import { createServer, Stats, CountingReservationStore } from './src/api.js';
import { createClient } from 'redis';
import { AvailabilityCache, RedisKeyValueStore } from './src/api-cache.js';
import { ReadFrom, ReadYourWrites } from './src/api-reads.js';
import {
  PostgresDecisionLog,
  PostgresPreparedParticipant,
  TwoPhaseCommit,
} from './src/two-phase-commit.js';

const ROOMS = new InMemoryRoomCatalog([
  new Room('R7', 'Standard'),
  new Room('R8', 'Deluxe'),
]).all();

const MAYA = new Guest('Maya', 'maya@example.com');
const OMAR = new Guest('Omar', 'omar@example.com');
const NORA = new Guest('Nora', 'nora@example.com');

function nov(checkIn, checkOut) {
  return new DateRange(new Date(2026, 10, checkIn), new Date(2026, 10, checkOut));
}

function names(rooms) {
  return rooms.map(r => r.number ?? r.id).join(', ');
}

function runDemo() {
  const store         = new InMemoryReservationStore();
  const notifications = new EmailNotificationSender();
  const service       = new BookingService(ROOMS, store, new InMemoryPaymentService(), notifications);

  console.log(`Free rooms 12-14 Nov:          ${names(service.findFreeRooms(nov(12, 14)))}`);
  console.log(`Maya books R7  12-14 Nov:      ${service.reserve(MAYA, ROOMS[0], nov(12, 14))}`);
  console.log(`Omar books R7  13-15 Nov:      ${service.reserve(OMAR, ROOMS[0], nov(13, 15))}`);
  console.log(`Nora books R7  14-16 Nov:      ${service.reserve(NORA, ROOMS[0], nov(14, 16))}`);
  console.log(`Omar books R8  15-15 Nov:      ${service.reserve(OMAR, ROOMS[1], nov(15, 15))}`);
  console.log(`Free rooms 12-14 Nov:          ${names(service.findFreeRooms(nov(12, 14)))}`);
  console.log(`Maya cancels R101:             ${service.cancel('R101')}`);
  console.log(`Free rooms 12-14 Nov:          ${names(service.findFreeRooms(nov(12, 14)))}`);
  console.log(`Confirmation emails sent:      ${notifications.sent}`);
}

async function runRace() {
  const store   = new InMemoryReservationStore();
  const service = new BookingService(
    ROOMS, store, new InMemoryPaymentService(), new EmailNotificationSender()
  );
  const results = {};
  const stay    = nov(12, 14);

  console.log('Maya va Omar bir vaqtda R7 ni 12-14 Noyabr uchun bron qilmoqda...');

  function book(guest) {
    results[guest.name] = service.reserve(guest, ROOMS[0], stay);
  }

  await Promise.all([
    new Promise(resolve => setTimeout(() => { book(MAYA); resolve(); }, 0)),
    new Promise(resolve => setTimeout(() => { book(OMAR); resolve(); }, 0)),
  ]);

  console.log(`Maya: ${results['Maya']}`);
  console.log(`Omar: ${results['Omar']}`);

  const confirmed = store.countConfirmed(ROOMS[0], stay);
  console.log(`R7 uchun tasdiqlangan bronlar: ${confirmed}`);
  console.log(confirmed > 1 ? 'Double booking!' : 'Faqat bitta mehmon R7 ga ega.');
}

async function startServer() {
  const useInMemory = process.argv.includes('--in-memory');
  const slowStepSeconds = Number(process.env.HOTEL_SLOW_STEP || 0);
  const slowStepMs = slowStepSeconds * 1000;

  const stats = new Stats();
  const emailSender = new EmailNotificationSender({
    fail: process.env.HOTEL_EMAIL_FAIL === 'true',
    delayMs: Number(process.env.HOTEL_EMAIL_DELAY_MS || 0),
  });
  const notifications = new ResilientNotificationSender(emailSender, {
    timeoutMs: Number(process.env.HOTEL_EMAIL_TIMEOUT_MS || 2000),
  });

  let roomCatalog;
  let cache = null;
  let unitOfWork;
  let reads;
  const ownWrites = new ReadYourWrites(
    Date.now,
    Number(process.env.HOTEL_READ_YOUR_WRITES_SECONDS ?? 5)
  );

  if (useInMemory) {
    roomCatalog = new InMemoryRoomCatalog([
      new Room('R7', 'Standard'),
      new Room('R8', 'Deluxe'),
    ]);
    const reservationStore = new InMemoryReservationStore();
    const keys = new InMemoryIdempotencyStore();
    const service = new BookingService(
      roomCatalog,
      new CountingReservationStore(reservationStore, stats),
      new InMemoryPaymentService(),
      notifications,
      slowStepMs
    );
    unitOfWork = work => work(service, keys);
    reads = async (wanted, work) => ({
      answer: await work(service),
      from: wanted,
    });
  } else {
    const hotelDatabase = {
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.HOTEL_DB_PORT || process.env.PGPORT || 5435),
      database: process.env.PGDATABASE || 'hotel',
      user: process.env.PGUSER || 'hotel',
      password: process.env.PGPASSWORD || 'hotel',
    };
    const pool = new pg.Pool(hotelDatabase);
    pool.on('error', error => console.error('Hotel database pool error:', error));
    const paymentsPool = new pg.Pool({
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.HOTEL_PAYMENTS_PORT || 5434),
      database: 'payments',
      user: process.env.PGUSER || 'hotel',
      password: process.env.PGPASSWORD || 'hotel',
      connectionTimeoutMillis: 2000,
    });
    paymentsPool.on('error', error => console.error('Payments database pool error:', error));
    const hotelRecoveryPool = new pg.Pool({
      ...hotelDatabase,
      max: 2,
      maxUses: 1,
      connectionTimeoutMillis: 2000,
    });
    const paymentsRecoveryPool = new pg.Pool({
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.HOTEL_PAYMENTS_PORT || 5434),
      database: 'payments',
      user: process.env.PGUSER || 'hotel',
      password: process.env.PGPASSWORD || 'hotel',
      max: 2,
      maxUses: 1,
      connectionTimeoutMillis: 2000,
    });
    hotelRecoveryPool.on('error', error => console.error('Hotel recovery pool error:', error));
    paymentsRecoveryPool.on('error', error => console.error('Payments recovery pool error:', error));
    const coordinator = new TwoPhaseCommit(
      new PostgresDecisionLog(hotelRecoveryPool),
      async () => {
        if (process.env.HOTEL_CRASH_BETWEEN_PHASES === '1') {
          console.error('Commit qarori yozildi. COMMIT PREPARED yuborilishidan oldin ilova to‘xtatilmoqda.');
          process.exit(1);
        }
      }
    );
    roomCatalog = new PostgresRoomCatalog(pool);
    const replica = new pg.Pool({
      host: 'localhost',
      port: Number(process.env.HOTEL_REPLICA_PORT || 5436),
      database: process.env.PGDATABASE || 'hotel',
      user: process.env.PGUSER || 'hotel',
      password: process.env.PGPASSWORD || 'hotel',
      connectionTimeoutMillis: 1000,
    });
    replica.on('error', () => {});

    const redis = await createClient({ socket: { host: 'localhost', port: Number(process.env.HOTEL_REDIS_PORT ?? 6380) } })
      .on('error', error => console.error('Redis error:', error))
      .connect();
    cache = new AvailabilityCache(new RedisKeyValueStore(redis));

    // P11: one explicit transaction per request shared by reservations and idempotency keys.
    // Commits only when the answer is 2xx; any non-2xx or thrown error rolls back both writes.
    unitOfWork = async work => {
      const client = await pool.connect();
      const payments = new PostgresPaymentService(paymentsPool);
      let broken = false;
      try {
        await client.query('BEGIN');
        const store = new PostgresReservationStore(client, { inTransaction: true });
        const keys = new PostgresIdempotencyStore(client);
        const service = new BookingService(
          roomCatalog,
          new CountingReservationStore(store, stats),
          payments,
          notifications,
          slowStepMs
        );
        let answer = await work(service, keys);
        if (answer.status === 201 && payments.takenFor) {
          const reservationId = payments.takenFor;
          const participants = [
            new PostgresPreparedParticipant(
              'booking', reservationId, client, hotelRecoveryPool
            ),
            new PostgresPreparedParticipant(
              'payment', reservationId, payments.transactionClient, paymentsRecoveryPool
            ),
          ];
          const result = await coordinator.commit(reservationId, participants);
          if (result === 'Aborted') {
            await client.query('ROLLBACK');
            answer = {
              status: 503,
              body: {
                title: 'NotBooked',
                status: 503,
                detail: 'Bronni commit qilib bo‘lmadi; bron saqlanmadi.',
              },
              headers: { 'Content-Type': 'application/problem+json' },
            };
          } else if (result === 'CommitPending') {
            answer = {
              status: 503,
              body: {
                title: 'CommitPending',
                status: 503,
                detail: 'Commit qarori yozilgan, ammo bazalardan biri ishni yakunlamadi. Qayta urinishdan oldin qarorlar jurnalini tekshiring.',
              },
              headers: { 'Content-Type': 'application/problem+json' },
            };
          }
        } else {
          await client.query(answer.status >= 200 && answer.status < 300 ? 'COMMIT' : 'ROLLBACK');
        }
        return answer;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => { broken = true; });
        throw error;
      } finally {
        await payments.end();
        client.release(broken);
      }
    };

    const readOn = (database, work) => {
      const store = new PostgresReservationStore(database);
      const catalog = database === replica
        ? new PostgresRoomCatalog(database)
        : roomCatalog;
      const service = new BookingService(
        catalog,
        new CountingReservationStore(store, stats),
        new InMemoryPaymentService(),
        notifications
      );
      return work(service);
    };

    reads = async (wanted, work) => {
      if (wanted === ReadFrom.Replica) {
        try {
          return { answer: await readOn(replica, work), from: ReadFrom.Replica };
        } catch (error) {
          const code = error?.code;
          const connectionError = code === 'ECONNREFUSED' ||
            code === 'ETIMEDOUT' ||
            code === '57P01' ||
            (typeof code === 'string' && code.startsWith('08'));
          if (!connectionError) throw error;
          console.log(
            `The replica did not answer (${error.message || error.code}); reading from the primary.`
          );
        }
      }
      return { answer: await readOn(pool, work), from: ReadFrom.Primary };
    };
  }

  const server = createServer(unitOfWork, roomCatalog, stats, cache,
    new InMemoryIdempotencyStore(), reads, ownWrites);

  const PORT = Number(process.env.HOTEL_PORT || process.env.PORT || 5080);
  server.listen(PORT, () => {
    console.log(`Hotel booking app listening on http://localhost:${PORT}`);
  });
}

if (process.argv.includes('--demo')) {
  runDemo();
} else if (process.argv.includes('--race')) {
  runRace();
} else {
  startServer();
}
