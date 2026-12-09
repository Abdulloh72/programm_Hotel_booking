// tools/measure.js
// Sends 1,000 searches to the running app, one after another, and prints how long they took
// and what they cost: the difference of GET /stats before and after.
//
// node tools/measure.js                         -> 12-14 Nov
// node tools/measure.js 2026-12-31 2027-01-02   -> other dates
import http from 'node:http';

const searches = 1000;
const names = ['searches', 'databaseQueries', 'cacheHits', 'cacheMisses'];
const [checkIn = '2026-11-12', checkOut = '2026-11-14'] = process.argv.slice(2);

// One connection, kept open and reused for every request.
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const get = path => new Promise((resolve, reject) => {
  http.get({ host: 'localhost', port: 5080, path, agent }, response => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { body += chunk; });
    response.on('end', () => {
      if (response.statusCode !== 200) {
        console.error(`GET ${path} answered ${response.statusCode}: ${body}`);
        process.exit(1);
      }
      resolve(body);
    });
  }).on('error', reject);
});

const before = JSON.parse(await get('/stats').catch(handleConnectionError));
const times = [];
const started = performance.now();
for (let i = 0; i < searches; i++) {
  const start = performance.now();
  await get(`/rooms/availability?checkIn=${checkIn}&checkOut=${checkOut}`).catch(handleConnectionError);
  times.push(performance.now() - start);
}
const total = (performance.now() - started) / 1000;
const after = JSON.parse(await get('/stats').catch(handleConnectionError));

function handleConnectionError(err) {
  const isRefused = err?.code === 'ECONNREFUSED' || err?.errors?.some?.(e => e.code === 'ECONNREFUSED');
  if (isRefused) {
    console.error('Error: http://localhost:5080 ga ulanib bo‘lmadi (ECONNREFUSED).');
    console.error('Avval 1-terminalda "npm start" ni ishga tushiring va uni yopmasdan (Ctrl+C bosmasdan), 2-terminalda "node tools/measure.js" ni bajaring.');
    process.exit(1);
  }
  throw err;
}

times.sort((a, b) => a - b);
const p95 = times[Math.ceil(0.95 * searches) - 1]; // 950 of the 1,000 searches were this fast or faster
const average = times.reduce((sum, time) => sum + time, 0) / searches;
const difference = names.map(name => `"${name}":${after[name] - before[name]}`).join(',');
console.log(`${searches} searches for ${checkIn} to ${checkOut}`);
console.log(`Average: ${average.toFixed(1)} ms`);
console.log(`p95: ${p95.toFixed(1)} ms`);
console.log(`Total: ${total.toFixed(1)} s`);
console.log(`GET /stats difference: {${difference}}`);
agent.destroy();
