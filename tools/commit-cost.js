import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import pg from 'pg';

const WARM_UPS = 20;
const SAMPLES = 200;
const runId = crypto.randomUUID();
const reservationIds = [];

const hotelConfig = {
  host: process.env.PGHOST || 'localhost',
  port: Number(process.env.HOTEL_DB_PORT || 5435),
  database: process.env.PGDATABASE || 'hotel',
  user: process.env.PGUSER || 'hotel',
  password: process.env.PGPASSWORD || 'hotel',
};
const paymentConfig = {
  host: process.env.PGHOST || 'localhost',
  port: Number(process.env.HOTEL_PAYMENTS_PORT || 5434),
  database: 'payments',
  user: process.env.PGUSER || 'hotel',
  password: process.env.PGPASSWORD || 'hotel',
};

const hotelPool = new pg.Pool(hotelConfig);
const paymentPool = new pg.Pool(paymentConfig);
const hotelRecoveryPool = new pg.Pool({
  ...hotelConfig,
  max: 2,
  maxUses: 1,
  connectionTimeoutMillis: 2000,
});
const paymentRecoveryPool = new pg.Pool({
  ...paymentConfig,
  max: 2,
  maxUses: 1,
  connectionTimeoutMillis: 2000,
});

function quoteGid(gid) {
  if (!/^[a-zA-Z0-9_-]+$/.test(gid)) {
    throw new Error('Tayyorlangan tranzaksiya identifikatori noto‘g‘ri.');
  }
  return `'${gid}'`;
}

async function rollbackPrepared(pool, gid) {
  try {
    await pool.query(`ROLLBACK PREPARED ${quoteGid(gid)}`);
  } catch (error) {
    if (error.code !== '42704') throw error;
  }
}

async function runOne(mode, index, accountBalance) {
  const reservationId = `cost-${runId}-${mode}-${index}`;
  const bookingGid = `booking-${reservationId}`;
  const paymentGid = `payment-${reservationId}`;
  reservationIds.push(reservationId);
  let hotelClient;
  let paymentClient;
  let hotelPrepared = false;
  let paymentPrepared = false;
  const start = performance.now();

  try {
    hotelClient = await hotelPool.connect();
    paymentClient = await paymentPool.connect();
    await hotelClient.query('BEGIN');
    await paymentClient.query('BEGIN');
    await hotelClient.query(
      `INSERT INTO reservations
       (id, guest_name, guest_email, room, check_in, check_out, status)
       VALUES ($1, 'Cost benchmark', 'maya@example.com', $2, '2040-01-01', '2040-01-02', 'Confirmed')`,
      [reservationId, reservationId]
    );
    const updated = await paymentClient.query(
      `UPDATE accounts SET balance = balance - 1
       WHERE guest_email = 'maya@example.com' AND balance >= 1`
    );
    if (updated.rowCount !== 1) {
      throw new Error('Benchmarkni bajarish uchun hisobda kamida 220 EUR bo‘lishi kerak.');
    }
    await paymentClient.query(
      'INSERT INTO payments (reservation_id, guest_email, amount) VALUES ($1, $2, 1)',
      [reservationId, 'maya@example.com']
    );

    if (mode === 'two-phase') {
      await hotelClient.query(`PREPARE TRANSACTION ${quoteGid(bookingGid)}`);
      hotelPrepared = true;
      await paymentClient.query(`PREPARE TRANSACTION ${quoteGid(paymentGid)}`);
      paymentPrepared = true;
      hotelClient.release(true);
      hotelClient = null;
      paymentClient.release(true);
      paymentClient = null;
      await hotelRecoveryPool.query(
        'INSERT INTO decisions (reservation_id, decision) VALUES ($1, $2)',
        [reservationId, 'commit']
      );
      await Promise.all([
        hotelRecoveryPool.query(`COMMIT PREPARED ${quoteGid(bookingGid)}`),
        paymentRecoveryPool.query(`COMMIT PREPARED ${quoteGid(paymentGid)}`),
      ]);
      hotelPrepared = false;
      paymentPrepared = false;
    } else {
      await hotelClient.query('COMMIT');
      await paymentClient.query('COMMIT');
    }

    return performance.now() - start;
  } catch (error) {
    if (hotelPrepared) await rollbackPrepared(hotelRecoveryPool, bookingGid);
    if (paymentPrepared) await rollbackPrepared(paymentRecoveryPool, paymentGid);
    if (hotelClient) await hotelClient.query('ROLLBACK').catch(() => {});
    if (paymentClient) await paymentClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (hotelClient) hotelClient.release();
    if (paymentClient) paymentClient.release();
    if (hotelPrepared) await rollbackPrepared(hotelRecoveryPool, bookingGid);
    if (paymentPrepared) await rollbackPrepared(paymentRecoveryPool, paymentGid);
  }
}

function percentile(samples, value) {
  const sorted = [...samples].sort((a, b) => a - b);
  const position = (sorted.length - 1) * value;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

async function measure(mode, accountBalance) {
  for (let i = 0; i < WARM_UPS; i++) {
    await runOne(mode, `warm-${i}`, accountBalance);
  }
  const samples = [];
  for (let i = 0; i < SAMPLES; i++) {
    samples.push(await runOne(mode, i, accountBalance));
  }
  return {
    samples: samples.length,
    medianMs: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
  };
}

async function clean(accountBalance) {
  if (reservationIds.length === 0) return;
  await Promise.all([
    hotelPool.query('DELETE FROM reservations WHERE id = ANY($1)', [reservationIds]),
    hotelPool.query('DELETE FROM decisions WHERE reservation_id = ANY($1)', [reservationIds]),
    paymentPool.query('DELETE FROM payments WHERE reservation_id = ANY($1)', [reservationIds]),
    paymentPool.query(
      'UPDATE accounts SET balance = $1 WHERE guest_email = $2',
      [accountBalance, 'maya@example.com']
    ),
  ]);
}

async function main() {
  const result = {};
  let accountBalance;
  try {
    const account = await paymentPool.query(
      'SELECT balance FROM accounts WHERE guest_email = $1',
      ['maya@example.com']
    );
    if (account.rowCount !== 1) throw new Error('Benchmark uchun Maya hisobi topilmadi.');
    accountBalance = Number(account.rows[0].balance);
    if (accountBalance < WARM_UPS + SAMPLES) {
      throw new Error('Har bir benchmark ishga tushishidan oldin Maya hisobida kamida 220 EUR bo‘lishi kerak.');
    }

    result.sequentialCommits = await measure('sequential', accountBalance);
    await clean(accountBalance);
    result.twoPhaseCommit = await measure('two-phase', accountBalance);
    console.log(JSON.stringify({
      warmUpsPerMethod: WARM_UPS,
      samplesPerMethod: SAMPLES,
      sequentialCommits: result.sequentialCommits,
      twoPhaseCommit: result.twoPhaseCommit,
    }, null, 2));
  } finally {
    if (accountBalance !== undefined) await clean(accountBalance);
    await Promise.all([
      hotelPool.end(),
      paymentPool.end(),
      hotelRecoveryPool.end(),
      paymentRecoveryPool.end(),
    ]);
  }
}

main().catch(error => {
  console.error('Commit xarajatini o‘lchashda xatolik:', error);
  process.exitCode = 1;
});
