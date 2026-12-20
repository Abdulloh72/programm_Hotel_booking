# Notifications as a clean module (P14)

## Reaches into Notifications

| Code | What it touches | Whose table | Why it matters |
|---|---|---|---|
| `src/notifications/internal/outbox.js` | `INSERT INTO outbox` | The booking's | Runs inside the booking's transaction. Notifications cannot leave with it. |
| `src/notifications/internal/outbox.js` | `SELECT ... FROM outbox`, `UPDATE outbox` | The booking's | The relay. It reads the booking's rows and marks them sent. |
| `src/notifications/internal/outbox.js` | `INSERT INTO emails` | Notifications' | Fine. But `emails` sat in the same schema as `reservations`, so anyone could join it. |
| `main.js` (the wiring) | imports the outbox, the relay, the broker | none | Fine. `main.js` only builds the parts and plugs them together. |

Two reaches are real: the outbox writer and the relay sat in Notifications, but they worked on the booking's table (`outbox`).

## What moved

| Piece | From | To | Why |
|---|---|---|---|
| The outbox writer | `src/notifications/internal/outbox.js` | `src/reservations/internal/outbox.js` | It writes in the booking's transaction (ADR-009). |
| The relay | `src/notifications/internal/outbox.js` | `src/reservations/internal/outbox.js` | It reads and marks the booking's outbox rows. |
| The broker client | `src/notifications/internal/broker.js` | `src/broker.js` | The relay publishes through it and the email service reads through it. |
| The note event name (`CONFIRMED_EVENT`) | `src/notifications/internal/outbox.js` | `src/notifications/index.js` | It is part of Notifications' public contract alongside `Confirmation`. |

## The rules the build checks

| Rule | What the test reads | What breaks it |
|---|---|---|
| Only Notifications touches `notifications.emails` | Every source file outside `src/notifications/` | A query on `emails` or `notifications.emails` from Reservations, Payments, Rooms or the API |
| Notifications touches only its own schema | Every source file inside `src/notifications/` | A query on `reservations`, `outbox` or any other table from Notifications |

`main.js` and `test/` are not read. `main.js` only wires the modules together, and a test may look anywhere.

Both rules are enforced in `test/architecture.test.js`, and all 56 tests pass.

## What P17 can now do

Notifications reaches nothing of the booking's, and nothing reaches its table. Taking it out means moving `notifications.emails` to its own database and running the email service as its own program. Nothing else in the app has to change.
