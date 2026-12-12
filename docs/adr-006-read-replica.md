# ADR-006: reads that may be a moment old go to a replica

## Status

Accepted (P12)

## Context

The primary handled every read and write. Searches and booking-page reads are much more frequent than writes, so they compete with booking transactions for primary capacity.

A streaming replica was measured locally on PostgreSQL 18. It was caught up during quiet operation. Straight after inserting 200,000 rows, it was 24,264,712 bytes behind and replay lag was 236 ms; one second later it was 96 bytes behind.

## Decision

- Writes and write-time checks remain on the primary.
- Cache misses for `GET /rooms/availability` read the replica.
- `GET /reservations/{id}` may read the replica.
- A `201` booking or `204` cancellation sets `hotel-wrote-at`.
- For 5 seconds, that client sends own reads to the primary.
- If the replica cannot answer or accept a connection, the read falls back to the primary.
- Replication remains asynchronous.

## Consequences

The replica takes tolerant reads and the primary serves writes and recent own reads.
Other clients or another device may observe the replica lag.

A stale cache miss may remain for Redis's 30-second TTL, but the primary's overlap constraint prevents double booking.
The booking-page endpoint is never cached and recent writers fall back to the primary.

The promise is device-specific: a cookie belongs to the browser or tool that made the write.
The fallback does not make the replica a backup for lost primary writes.

## Rejected

- Every read on the primary: correct but wastes the replica's capacity benefit.
- Synchronous replication before every commit: would make every booking wait for the replica and stop confirming writes while the replica is down.
- Per-request log-position cookies: more precise, but require carrying and checking an LSN on every read.
