# ADR-009: Notifications becomes its own service; everything else stays in one app

## Status
Accepted (P13). Builds on ADR-008.

## Context
- The marketing team plans to change the confirmation email every week (4 times a month); the booking rules change about once a month.
- The email service already gets everything it needs from one event, the note on the broker (`notes` stream). It reads nothing else of the booking's, and writes one table, `emails`, which currently lives in the booking team's database.
- Today every email change is a release of the whole app: 5 restarts of the booking API a month, 4 of them for emails.
- Payments is a call the booking waits on: with the card company down, a booking fails with `503 DepositUnconfirmed` (Step 4). Its rules change rarely.

## Decision
Take Notifications out of the app as its own program, the notification service, with its own database for `emails`. It keeps reading the note from the broker. The outbox and the relay stay with the booking: they must commit in the same transaction as the reservation.

Rooms, Reservations, and Payments stay in one app.

## Consequences
- An email change is released without restarting the booking API: 1 booking-app restart a month instead of 5 (counted from the plan).
- A crash in the email code no longer stops bookings (S3), and SMS can be added inside the notification service alone (S5).
- **What gets worse:** One more program and one more database to run, update, back up, and watch (S6 gets slightly worse).
- **What gets worse:** The note's fields (`reservationId`, `guestEmail`, `room`, `checkIn`, `checkOut`) become a contract between two teams. Renaming or removing a field needs both teams and a contract test on every release.
- The notification service can no longer join `emails` with `reservations`: anything it needs about a booking must travel in the note.

## Rejected
- **Taking Payments out:** One more program on a path the booking waits for (S3 worse), with no release benefit, because its rules change rarely.
- **Every module its own service:** Four programs and four databases to buy independent releases nobody has asked for; the confirm step would have to turn local checks into network calls.
- **Staying one app:** 4 of every 5 booking-app releases would be for emails, and each needs both teams to agree on the day.

## What would change our mind
- Email changes drop from 4 a month to about 1 a month (or fewer): the release benefit disappears; stay one app.
- One developer runs everything: a second program costs more than it saves.
- The card company, or the way deposits work, starts changing every week: re-score Payments.
