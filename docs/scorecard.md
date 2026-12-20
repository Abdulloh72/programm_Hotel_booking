# Scorecard: what to take out of the hotel app

Plan for next month (an assumption): 4 email changes, 1 booking-rule change.

| Scenario | Stay one app | Take Payments out | Take Notifications out |
|---|---|---|---|
| S1 · Performance | `0` Baseline: search and booking stay in one process with no extra network hops. | `0` Search touches neither payments nor emails. | `0` Search and booking do not wait on Notifications; the event is already async via the broker. |
| S2 · Data integrity | `0` The exclusion constraint and outbox stay in the hotel database. | `0` The exclusion constraint stays in the hotel database. | `0` Reservations and outbox stay in the hotel database; `emails` moves to its own DB. |
| S3 · Availability | `−` A crash in the email loop brings down the booking API in the same process. | `−` A booking would wait on one more program: the payments service, then the card company. | `+` Email failures stay on the event side (Step 4: broker down still gives 201), and an email crash no longer stops bookings. |
| S4 · Security | `0` Only one app process on the network; payments stays internal. | `−` One more program on the network to protect - and it handles money. | `0` Notifications only receives guest email, room, and dates from the broker; no card data. |
| S5 · Modifiability | `−` Email and SMS changes require releasing and restarting the whole booking app. | `0` SMS confirmations do not touch payments. | `+` Marketing can change email wording or add SMS inside the notification service alone. |
| S6 · Sustainability | `+` Only one app program and one hotel database running all day. | `−` One more program running all day for one call per booking. | `−` One more program and one more database to run, update, back up, and watch. |
| S7 · Release | `−` 5 booking-app restarts a month (4 of them for emails), and both teams must agree on the day. | `−` Email changes still restart the booking app: Payments is not what changes weekly. | `+` 0 restarts of the booking API for an email change; marketing releases when ready. |

| Cost (counted from the plan) | Stay one app | Take Payments out | Take Notifications out |
|---|---|---|---|
| Restarts of the booking app a month | 5 | 5 | 1 |
| Programs to start, update and watch | 1 | 2 | 2 |
| Hotel databases to run and back up | 1 | 1 or 2 | 2 |
| Programs a booking waits on | 2: hotel database, card company | 3: + the payments service | 2: unchanged |
| New contracts between the hotel's own programs, each with its own tests | 0 | 1: charge and refund | 1: the note |

Winner: **Take Notifications out** — it wins on **S3 (Availability)**, **S5 (Modifiability)**, and **S7 (Release independence)**, cutting booking-app restarts from 5 to 1 per month without putting another program on the booking's critical path.
