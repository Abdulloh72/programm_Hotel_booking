// src/reservations/idempotency.js
// P11: the store of idempotency keys. JavaScript has no interface keyword, so the contract is
// written down here and every key store keeps to it:
//
//   claim(key, requestHash)       try to claim the key, and answer with a KeyClaim.
//   complete(key, reservationId)  the booking succeeded: record which reservation this key produced.
//   release(key)                  the booking was refused, so the key must not stay behind.
//
// A store may answer with a Promise (PostgreSQL does); the API awaits it.

// What the server found when it tried to claim a key.
// claimed = true   nobody had used this key: this is a new request, so do the work.
// claimed = false  the key is already there, with the hash and the answer stored under it.
export class KeyClaim {
  constructor(claimed, storedHash = null, storedReservationId = null) {
    Object.assign(this, { claimed, storedHash, storedReservationId });
    Object.freeze(this);
  }
}
