# P03 design notes

## Classes used
- **Room** – holds a room id and type.
- **DateRange** – holds check-in and check-out dates; knows how to detect overlaps.
- **Reservation** – links a guest, a room, and a date range; has an auto-assigned id ("R101", "R102" …).
- **ReservationStore** – keeps all reservations in a JavaScript array; assigns IDs.
- **EmailSender** – prints an e-mail confirmation to the console; counts sent emails.
- **BookingService** – the main service: search, reserve, cancel. Receives store and email via constructor.

## How clashes are detected (R3)
`reserve()` loops through all existing reservations. If any reservation uses the same room number **and** its `DateRange.overlaps()` returns True, the method returns `None` immediately.

## How the race occurs
Two threads both call `reserve()` at the same time. Both read the store before either has written, so neither sees the other's booking. Both succeed → double booking.

---

# P04 design notes

## Refactoring

Refactoring means reorganising the internal structure of code — renaming things, splitting files, introducing interfaces — while keeping its **observable behaviour exactly the same**.

Must stay the same:
- All 6 tests from Step 2 still pass after every move.
- The demo prints the same nine lines as in P03.
- The race demo still shows "Double booking!" (refactoring does not fix bugs).

## SOLID – five principles in plain words

| Harf | Qoida | Hotel misolida |
|------|-------|----------------|
| **S** – Single responsibility | Har bir klass faqat bitta o'zgarish sababiga ega. | `DateRange` faqat sana qoidalari uchun o'zgaradi; `EmailSender` faqat yuborish uchun. |
| **O** – Open/closed | Yangi xatti-harakatni mavjud kodni o'zgartirmay yangi kod bilan qo'shamiz. | SMS → yangi klass; `BookingService` ga tegmaymiz. |
| **L** – Liskov substitution | Har bir implementatsiya boshqasi bilan almashtirilishi mumkin. | Email, SMS yoki Fake sender — `BookingService` barchasi bilan ishlaydi. |
| **I** – Interface segregation | Interfeys kichik bo'lsin. | `INotificationSender` faqat bitta `send()` metodi. |
| **D** – Dependency inversion | Muhim klasslar konkret yordamchilarga emas, interfeyslarga bog'liq bo'lsin. | `BookingService` → `INotificationSender`, `EmailSender` emas. |

## What our code breaks

- `BookingService` asks for exactly `ReservationStore` **(D: dependency inversion)**. In P07 we would have to edit `BookingService` just to use a database — the booking rules have not changed, but we still touch the file that contains them.

- `BookingService` asks for exactly `EmailSender` **(D and O: dependency inversion + open/closed)**. Adding SMS means opening `BookingService` and editing its constructor and `reserve()` — working code that should never need to change for a new notification channel.

## Proof
- Tests: all 8 tests pass (6 original + R6 + SMS).
- Demo output: exactly the same 9 lines as before.
- Race demo: still double-books (refactoring does not fix concurrency bugs; planned for P09).

---

# P06 design notes

## Before
- Tests: 8 passing tests.
- Demo: exactly the same nine demo lines as P04.
- Race: still double-booking (two guests book the same room at the same moment).

## Modules

| Module | Public contract (others may use) | Internal code (only the module, the wiring and the tests) |
|---|---|---|
| Rooms | Room, the room catalog promise | InMemoryRoomCatalog |
| Reservations | BookingService, BookingResult, Reservation, DateRange, Guest, ReservationStatus, the store promise | InMemoryReservationStore |
| Payments | PaymentStatus, the payment service promise | SimulatedPaymentService |
| Notifications | Confirmation, the notification sender promise | EmailNotificationSender, SmsNotificationSender |

## Architecture rules

1. **Reservations uses only the public contracts of other modules:**
   BookingService may use the Notifications contract (`Confirmation`), never the email sender. Notifications can change how it sends without touching booking.
2. **Rooms does not depend on any other module:**
   Rooms knows nothing about reservations, money or messages. Rooms is the base everything else builds on.
3. **Payments and Notifications do not depend on Reservations:**
   The arrows point one way, from Reservations outwards. No dependency circle, ever.

## Broken on purpose
The check "Reservations uses only the public contracts of other modules" failed when `src/reservations/booking.js` directly imported `EmailNotificationSender` from `../notifications/internal/email.js`. The failure output clearly pinpointed the violation: `reservations/booking.js illegally imports internal code: "import { EmailNotificationSender } from '../notifications/internal/email.js';"`. Removing the forbidden import restored all checks to green.

## After
- Tests: 11 green checks (8 behaviour tests + 3 architecture boundary checks).
- Demo: the same nine demo lines as P04.
- Race: still double-booking (refactoring and modularizing do not fix concurrency bugs; planned for P09).

---

# P07 design notes

## Moving to Web API and Database

1. **HTTP Endpoints & Contract:**
   - Server runs on `http://localhost:5080` and exposes `/openapi.yaml`.
   - `GET /rooms/availability`: searches free rooms for a date range with optional `limit` and `after` cursor pagination.
   - `POST /reservations`: accepts booking requests, validates dates, and returns `201 Accepted` or `409 Unavailable`.
   - `DELETE /reservations/:id`: cancels existing reservations, returning `204 No Content` or `404 NotFound`.

2. **Database Boundary & Schema (Modular Monolith):**
   - Rooms module owns the `rooms` table (`number`, `type`).
   - Reservations module owns the `reservations` table (`id`, `guest_name`, `guest_email`, `room`, `check_in`, `check_out`, `status`).
   - Strictly **no foreign key** between `rooms` and `reservations`: each module manages its own data persistence autonomously.

3. **Async Adaptation:**
   - `BookingService` is adapted to handle asynchronous database promises from PostgreSQL while preserving backward compatibility for synchronous in-memory store tests.

4. **Checks & Verification:**
   - 15 total tests passing (11 domain + architecture tests, 4 HTTP API tests).
   - `--demo` and `--race` CLI flags still print the P06 outputs identically.

---

# P08 design notes

## Cache-aside and invalidation
- PostgreSQL remains the single source of truth for all bookings and rooms.
- Redis keeps copies of search results for 30 seconds (TTL) using key `availability:v{version}:{checkIn}:{checkOut}`.
- Booking and cancelling never read the cache.
- On each successful booking (POST) or cancellation (DELETE), `availability:version` is incremented, immediately making stale cached results unreachable.

## Proof
- Tests: 17 green checks (8 domain behaviour + 3 architecture boundaries + 6 HTTP API & cache tests).
- Measurements: 1,000 searches without cache send 2,000 queries to PostgreSQL; with Redis cache-aside, database queries drop to 2 (999 cache hits, 1 initial miss).
- Stale result and fix: stale search avoided via versioned key invalidation on change; booking always validates directly against PostgreSQL.

---

# P09 design notes

## Concurrency & Double-Booking Prevention (S2)

1. **Sequence-based IDs:**
   - Replaced `count + 101` with PostgreSQL sequence `reservation_ids` (`SELECT nextval('reservation_ids')`) so concurrent transactions never generate colliding reservation IDs.
   - Added `HOTEL_SLOW_STEP` and `tools/race-http.js` to reproduce the check-then-act race window across single or multiple app instances (`http://localhost:5080` and `http://localhost:5081`).

2. **Database-level Exclusion Constraint (`db/init.sql`):**
   - Enabled `btree_gist` and added `CONSTRAINT no_overlapping_confirmed_bookings EXCLUDE USING gist (room WITH =, daterange(check_in, check_out, '[)') WITH &&) WHERE (status = 'Confirmed')`.
   - Half-open interval `[)` allows back-to-back stays (check-out day equals next guest's check-in day), while `WHERE (status = 'Confirmed')` allows re-booking after cancellation.
   - PostgreSQL enforces this atomically across all concurrent connections and app instances, rejecting the second overlapping insert with SQLSTATE `23P01`.

3. **Store & Service Handling:**
   - `PostgresReservationStore.save()` catches `23P01` (`exclusion_violation`) and returns `false` instead of failing with a 500 error.
   - `InMemoryReservationStore.save()` performs the same overlap guard at write time before appending to `_rows`.
   - `BookingService` treats `saved === false` as `Unavailable` (HTTP `409 Conflict`) and skips sending a confirmation notification.

## Proof
- Tests: 21 green checks (8 domain behaviour + 3 architecture boundaries + 7 HTTP API & cache/concurrency tests + 3 P09 concurrency & `23P01` tests).
- CLI demos: `--demo` prints the same 9 lines; `--race` reports `Maya: Accepted R101`, `Omar: Unavailable`, and 1 confirmed booking.

---

# P10 design notes

## Availability & Notification Resilience (S3)

1. **Resilient Wrapper (`ResilientNotificationSender`):**
   - Wraps any `INotificationSender` without changing `BookingService`'s dependency on the Notifications public contract (`sendConfirmation(confirmation)`).
   - **Timeout guard:** aborts waiting if an external email provider stops answering (`timeoutMs`), preventing `POST /reservations` from hanging indefinitely.
   - **Circuit breaker (`CLOSED` -> `OPEN` -> `HALF_OPEN`):** after consecutive failures reach `failureThreshold`, opens the circuit so subsequent bookings fail fast for `resetTimeoutMs` without waiting on timeouts.
   - **Counting & retry queue:** increments `failed` for every undelivered confirmation and queues them in `pending` so `retryFailed()` can deliver them once the provider recovers.

2. **Booking Preservation & Reporting:**
   - `BookingService` preserves the booking (`Accepted` + saved in store) whenever synchronous or asynchronous confirmation delivery fails (`notificationFailed = true`).
   - `POST /reservations` still returns `201 Created` (`status: 'Confirmed'`) and includes `notificationFailed: true` when delivery failed.

## Proof
- Tests: 25 green checks (8 domain behaviour + 3 architecture boundaries + 8 HTTP API tests + 3 P09 concurrency tests + 3 P10 S3 resilience tests).

---

# P11 design notes

- Step 1 test: sends `POST /reservations` twice with `Idempotency-Key: k-7f3a` and asserts both return `201` with the same body and 1 reservation in the store; before the fix, the second request gets `409 Unavailable` for Maya's own room.
- Step 2: added `idempotency_keys` table (`key PRIMARY KEY`, `request_hash`, `reservation_id`, `created_at`) to `db/init.sql`.
- Step 3–4: `PostgresIdempotencyStore` and `PostgresReservationStore` share one transaction (`BEGIN`/`COMMIT`/`ROLLBACK`) via `unitOfWork` in `main.js`. On `claim()`, PostgreSQL's `23505` (unique violation) after `ROLLBACK TO SAVEPOINT claim_key` means "this key was already claimed" — the server skips booking and returns `201` with the stored `reservation_id`. `PostgresReservationStore.save()` wraps `INSERT` in `SAVEPOINT save_reservation` and retries deadlock `40P01` once.
- Step 5: comparing `md5(guestName|guestEmail|roomNumber|checkIn|checkOut)` detects reused keys and answers `422` (`application/problem+json`, `IdempotencyKeyReused`); `docs/openapi.yaml` updated to `1.3.0`.
- Step 6: added `withBackoff` (`100 ms` base, `3200 ms` cap, full jitter, monotonic clock deadline) in `src/api-retry.js`.
- Step 7: documented architectural tradeoffs in `docs/adr-005-idempotent-booking.md`.

## Proof
- Tests: 31 green checks (8 domain behaviour + 3 architecture boundaries + 12 HTTP API/idempotency/retry tests + 5 P09/P11 concurrency & PostgreSQL savepoint tests + 3 P10 S3 resilience tests).

# P12 design notes

## Read replica

- Added a PostgreSQL streaming replica on host port `5436` (internal Docker port `5432`) with a physical replication slot.
- `GET /reservations/{id}` reads one reservation and returns `Hotel-Read-From: primary|replica`.
- Availability cache misses route through the read database.
- Replica connection failures fall back to the primary.

## Read-your-writes

- A successful `POST /reservations` or `DELETE /reservations/:id` sets `hotel-wrote-at`.
- The cookie keeps the same client on the primary for 5 seconds; otherwise reads use the replica.
- The router has an injected clock and the window can be changed with `HOTEL_READ_YOUR_WRITES_SECONDS`.

## Proof

- 35 Node tests pass, including booking read-back, behind-replica reads, other-client routing and window expiry.
- Replica checks: `streaming | async`, `pg_is_in_recovery = t`, and writes on the replica return read-only transaction errors.

## P12b: ikki bosqichli commit (tarixiy; P12c’da almashtirilgan)

- Mehmonxona va to‘lov bazalarida alohida tranzaksiyalar tayyorlanadi. Keyin koordinator ikkinchi bosqichdan oldin mehmonxona bazasidagi qarorlar jadvaliga `commit` yozadi.
- Ishtirokchilardan biri rozi bo‘lmasa, `abort` qarori yozilib, tayyorlangan tranzaksiyalar rollback qilinadi. Doimiy qarorni yozib bo‘lmasa, koordinator taxmin qilish o‘rniga `DecisionNotWritten` xatosini chiqarib, tayyor ishlarni tekshirish uchun qoldiradi.
- Ikkinchi bosqich har bir ishtirokchini mustaqil yakunlashga urinadi. `COMMIT PREPARED` bajarilmasa, `CommitPending` qaytarilib, tiklash qarorlar jurnaliga tayanadi.

# P13 design notes

- Before the notification service can be released alone, both teams must agree on the exact schema and versioning of the `BookingConfirmed` note on the broker (`reservationId`, `guestEmail`, `room`, `checkIn`, `checkOut`), backed by a contract test.
