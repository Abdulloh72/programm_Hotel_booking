// tools/race-http.js
// Sends two POST /reservations for the same room and the same nights at the same moment,
// and prints what each one got back and how many confirmed reservations the room ended up with.
//
// node tools/race-http.js                         -> both requests to http://localhost:5080
// node tools/race-http.js http://localhost:5081   -> Omar's request to the second instance

const MAYA = {
  guest: { name: 'Maya', email: 'maya@example.com' },
  roomNumber: 'R7',
  checkIn: '2026-11-12',
  checkOut: '2026-11-14',
};

const OMAR = {
  ...MAYA,
  guest: { name: 'Omar', email: 'omar@example.com' },
};

const REASONS = {
  201: '201 Created',
  409: '409 Conflict',
  400: '400 Bad Request',
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function book(baseUrl, body) {
  const res = await fetch(`${baseUrl}/reservations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    line: `${REASONS[res.status] ?? res.status} ${text}`,
  };
}

async function main() {
  const mayaBase = 'http://localhost:5080';
  const omarBase = process.argv[2] || mayaBase;

  // Warm-up GET /stats so connection pool / JIT overhead doesn't flip the order.
  await fetch(`${mayaBase}/stats`);
  if (omarBase !== mayaBase) {
    await fetch(`${omarBase}/stats`);
  }

  console.log('Two bookings for R7, 2026-11-12 to 2026-11-14, sent at the same moment.');
  if (omarBase !== mayaBase) {
    console.log(`Maya -> ${mayaBase}  Omar -> ${omarBase}`);
  }
  console.log('');

  const mayaPromise = book(mayaBase, MAYA);
  await sleep(500);
  const omarPromise = book(omarBase, OMAR);

  const [maya, omar] = await Promise.all([mayaPromise, omarPromise]);

  console.log(`Maya -> ${maya.line}`);
  console.log(`Omar -> ${omar.line}`);
  console.log('');

  const accepted = [maya, omar].filter(r => r.status === 201).length;
  console.log(`Confirmed reservations for R7 on 12-14 Nov: ${accepted}`);
  console.log(
    accepted > 1
      ? 'DOUBLE BOOKED: the room has two confirmed reservations for the same nights.'
      : 'CORRECT: one booking was accepted and one was refused.'
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
