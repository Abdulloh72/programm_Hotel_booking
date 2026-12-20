// src/reservations/internal/idempotency-store.js
import { KeyClaim } from '../idempotency.js';

// Keeps idempotency keys in a Map, the way InMemoryReservationStore keeps reservations in a list.
// The tests and --in-memory mode use it; the real app uses PostgresIdempotencyStore.
export class InMemoryIdempotencyStore {
  #keys = new Map(); // each key -> { requestHash, reservationId }

  claim(key, requestHash) {
    const stored = this.#keys.get(key);
    if (stored) {
      return new KeyClaim(false, stored.requestHash, stored.reservationId);
    }
    this.#keys.set(key, { requestHash, reservationId: null });
    return new KeyClaim(true);
  }

  complete(key, reservationId) {
    const stored = this.#keys.get(key);
    if (stored) {
      stored.reservationId = reservationId;
    }
  }

  // The booking was refused, so the key must not stay: a later attempt can try again.
  release(key) {
    this.#keys.delete(key);
  }

  releaseFor(reservationId) {
    for (const [key, stored] of this.#keys) {
      if (stored.reservationId === reservationId) this.#keys.delete(key);
    }
  }
}
