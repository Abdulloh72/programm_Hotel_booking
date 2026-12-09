# ADR-005: A booking can be retried safely

## Status

Accepted (P11, 9 December 2026)

## Context

A client that does not receive a reply to `POST /reservations` cannot tell whether its booking was made. There are three indistinguishable failure cases: the request never reached the server, the server crashed before `COMMIT`, or the booking committed and the reply was lost on the network.

Retrying blindly fails in the third case: P09's exclusion constraint (`no_overlapping_confirmed_bookings`) sees the room already booked for those nights — by the same guest — and refuses the retry with `409 Unavailable`. The guest is told her room is taken while the hotel holds a confirmed booking in her name.

## Decision

A client may send an `Idempotency-Key` header with `POST /reservations`. The key identifies the guest's intention to book, is generated once per attempt sequence, and is sent unchanged on every retry. Requests without `Idempotency-Key` keep P10 behaviour for backwards compatibility.

The server claims the key in `idempotency_keys` (`key PRIMARY KEY`) and makes the booking inside **one explicit PostgreSQL transaction** (`BEGIN` ... `COMMIT`/`ROLLBACK`). Because `key` is the primary key, a duplicate or concurrent retry collides in the database (`SQLSTATE 23505` inside a `SAVEPOINT`):
- If the stored `request_hash` (`md5` of `guestName|guestEmail|roomNumber|checkIn|checkOut`) matches, the server does not book again and answers `201` with the reservation id stored under the key and status `Confirmed`.
- If the `request_hash` differs, the server answers `422 Unprocessable Content` (`application/problem+json`) with `title: "IdempotencyKeyReused"`.
- If the booking fails (e.g., `409 Unavailable`), the transaction rolls back (or `release(key)` removes the key in memory) so a later attempt can try again.

Clients retry transient errors with exponential backoff starting at `100 ms`, doubling up to a `3200 ms` cap, with **full jitter** (`0..ceiling`), stopping before the caller's deadline (`src/api-retry.js`).

## Consequences

- A retry after a lost reply returns the booking the first attempt made (`201`), never `409` for the guest's own room.
- Concurrent requests carrying the same `Idempotency-Key` serialize on the primary key in PostgreSQL rather than racing.
- Costs one extra table (`idempotency_keys`), one row per booking attempt, and a periodic cleanup job: keys are kept for **24 hours** (comfortably longer than any client retries). Deleting a key too early turns a late retry back into a new booking.
- The transaction guarantee covers only one database. When external payment calls are added later (P17), the attempt must be recorded before the external call and completed after it.
- Does not replace P09's exclusion constraint: P09 stops two different bookings for the same room and nights; P11 makes a repeated request return the first attempt's outcome.
- If a reservation is cancelled between the first attempt and a retry, the retry still answers `Confirmed` from the stored key row; `DELETE` / `GET` reflects current state.

## Rejected

- **Checking whether a matching booking already exists before booking:** travels over the same unreliable network and cannot distinguish a retry from a guest intentionally making a second booking.
- **Making the client query status before retrying:** when the client does not know if the first request arrived, it has no reservation id to look up.
