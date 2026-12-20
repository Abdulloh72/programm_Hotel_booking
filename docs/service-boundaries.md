# Service boundaries

## What runs today

| Store | Runs where | Tables or keys | Written by |
|---|---|---|---|
| Hotel app | one process, port 5080 | nothing of its own | - |
| `db`: hotel database | Docker, port 5432 | `reservations`, `saga_runs`, `idempotency_keys` | the API and the saga |
| | | `outbox` | the saga writes the note; the relay marks it sent |
| | | `emails` | the email service |
| | | `clashes` | the API, when two edits of a special request clash |
| | | `rooms` | `db/init.sql`; the front desk sets `in_service` by hand |
| `replica` | Docker, port 5433 | a copy of `db` | PostgreSQL itself |
| `payments`: the card company | Docker, port 5434 | `accounts`, `charges` | the card company, when the saga asks |
| `cache` | Docker, port 6379 | copies of search answers, and the version that retires them | the API: answers on a miss, the version on every booking and cancel |
| `broker` | Docker, port 6380 | the stream `notes` | the relay |

Four parts of one program write to the hotel database: the API, the saga, the relay and the email service.

## One change, three ways

### Shipping the new email

| What happens | Monolith | Modular monolith (today) | Microservices |
|---|---|---|---|
| Which code changes | The email code, and anything else that touches it - nothing stops other code from calling it | Only the Notifications module; the checks prove nothing else uses its insides | Only the notification service |
| What is released | The whole app | The whole app | The notification service alone |
| What restarts | The API, the saga, the relay, the email loop | The same: they are one process | The notification service; bookings keep running |
| Who must agree on the day | Everybody | The booking team and marketing | Marketing alone |
| What a mistake can stop | Anything | Anything that brings the process down | Emails, which can wait (Step 4) |

### Changing the rule for overlapping stays

| What happens | Monolith | Modular monolith (today) | Microservices |
|---|---|---|---|
| Which code changes | The booking/overlap code and any code coupled to it | Only the Reservations module; architecture checks enforce the boundary | Only the booking service |
| What is released | The whole app | The whole app | The booking service alone |
| What restarts | The API, the saga, the relay, the email loop | The same: they are one process | The booking service (the API and saga restart either way) |
| Who must agree on the day | Everybody | The booking team and marketing | The booking team alone |
| What a mistake can stop | Anything | Anything in the process | Bookings, which is the core API itself |

Microservices only help for the email change, because the booking API must restart when the booking rules change anyway — whereas separating Notifications lets marketing ship weekly email changes without restarting bookings.

## Who owns what

| Capability | Module | Owner | Data it owns | What it needs from others | How it gets it |
|---|---|---|---|---|---|
| Sell each room once | Rooms, Reservations | booking team | `rooms`, `reservations`, `saga_runs`, `idempotency_keys`, `clashes` | the deposit | a call to the card company |
| Take and refund deposits | Payments | booking team | none: the card company owns `accounts` and `charges`; `saga_runs` keeps the charge id | the guest's money | a call |
| Tell the guest | Notifications | marketing team | `emails` | guest email, room, dates | an event: the note on the broker |
| Remember that an email is owed | the outbox and its relay | booking team | `outbox` | - | written in the booking's own transaction |

On the wrong side of the line: `emails` is the email service's table, kept in the booking team's database.

## What fails with what

- **Broker stopped (an event):** Booking `R102` is answered `201 Created` at once. Its note waits unsent in the `outbox` and is emailed seconds after the broker comes back. The email's failure stays on its side of the line.
- **Card company stopped (a call):** Booking `R103` is answered `503 DepositUnconfirmed` after trying for a few seconds, and is `Cancelled` at once. The refund it owes is settled when the app next starts (`c-R103` becomes a void, and the guest pays nothing). Because the booking waits for it, the card company is in the booking's failure domain.
