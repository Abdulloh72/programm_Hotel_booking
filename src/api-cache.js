// src/api-cache.js
// The cache for the free-room search (P08): cache-aside in Redis, with a TTL and a version.
// PostgreSQL is the source of truth. Redis keeps copies of search answers for 30 seconds.
// Booking and cancelling never read the cache.
//
// The cache needs only three Redis commands. Every key-value store it uses keeps this contract:
//
//   get(key)                     the value, or null when there is none (may answer later)
//   set(key, value, ttlSeconds)  keep the value for ttlSeconds
//   increment(key)               add 1 to the number stored under key
export const ttlSeconds = 30;
export const versionKey = 'availability:version';

// The three commands, sent to Redis through node-redis.
export class RedisKeyValueStore {
  #redis;

  constructor(redis) {
    this.#redis = redis;
  }

  get(key) {
    return this.#redis.get(key);
  }

  async set(key, value, seconds) {
    await this.#redis.set(key, value, { expiration: { type: 'EX', value: seconds } });
  }

  async increment(key) {
    await this.#redis.incr(key);
  }
}

// Copies of search answers: the free room numbers for one stay, such as "R7,R8".
export class AvailabilityCache {
  #store;

  constructor(store) {
    this.#store = store;
  }

  async key(checkIn, checkOut) {
    // The version is part of the key, so raising it makes every older copy unreachable.
    const version = (await this.#store.get(versionKey)) ?? '0';
    return `availability:v${version}:${checkIn}:${checkOut}`;
  }

  get(key) {
    return this.#store.get(key);
  }

  async set(key, roomNumbers) {
    await this.#store.set(key, roomNumbers, ttlSeconds);
  }

  // A booking or a cancellation changed what is free: every cached search is now out of date.
  async invalidate() {
    await this.#store.increment(versionKey);
  }
}
