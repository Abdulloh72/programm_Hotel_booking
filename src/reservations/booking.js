// src/reservations/booking.js
import { Confirmation } from '../notifications/index.js';
import { DEPOSIT_PER_NIGHT_EUR, PaymentStatus } from '../payments/index.js';
import { Reservation } from './domain.js';

// A pause that lets other requests run while this one waits.
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export class BookingResult {
  constructor(outcome, reservationId = null, notificationFailed = false) {
    this.outcome            = outcome;
    this.reservationId      = reservationId;
    this.notificationFailed = notificationFailed;
  }

  toString() {
    return this.reservationId === null
      ? this.outcome
      : `${this.outcome} ${this.reservationId}`;
  }
}

// Owns the booking rule. Uses only the public contracts of Rooms, Payments, and Notifications.
export class BookingService {
  constructor(rooms, store, payments, notifications, slowStepMs = 0) {
    this.rooms         = rooms;
    this.store         = store;
    this.payments      = payments;
    this.notifications = notifications;
    this.slowStepMs    = slowStepMs;
  }

  findFreeRooms(stay) {
    const rooms = Array.isArray(this.rooms)
      ? this.rooms
      : (typeof this.rooms?.all === 'function' ? this.rooms.all() : []);

    if (rooms instanceof Promise) {
      return (async () => {
        const resolvedRooms = await rooms;
        const free = [];
        for (const room of resolvedRooms) {
          const overlap = await this.store.hasOverlap(room, stay);
          if (!overlap) free.push(room);
        }
        return free;
      })();
    }

    if (rooms.length > 0) {
      const firstOverlap = this.store.hasOverlap(rooms[0], stay);
      if (firstOverlap instanceof Promise) {
        return (async () => {
          const free = [];
          if (!(await firstOverlap)) free.push(rooms[0]);
          for (let i = 1; i < rooms.length; i++) {
            const overlap = await this.store.hasOverlap(rooms[i], stay);
            if (!overlap) free.push(rooms[i]);
          }
          return free;
        })();
      }
      const free = [];
      if (!firstOverlap) free.push(rooms[0]);
      for (let i = 1; i < rooms.length; i++) {
        if (!this.store.hasOverlap(rooms[i], stay)) {
          free.push(rooms[i]);
        }
      }
      return free;
    }

    return [];
  }

  findReservation(reservationId) {
    return this.store.find(reservationId);
  }

  reserve(guest, room, stay) {
    if (!stay.isValid()) return new BookingResult('InvalidDates');

    const overlap = this.store.hasOverlap(room, stay);
    if (overlap instanceof Promise) {
      return (async () => {
        if (await overlap) return new BookingResult('Unavailable');
        return this._executeBookingAsync(guest, room, stay);
      })();
    }

    if (overlap) return new BookingResult('Unavailable');
    return this._executeBookingSync(guest, room, stay);
  }

  _executeBookingSync(guest, room, stay) {
    const execute = () => {
      const id = this.store.nextReservationId();
      const reservation = new Reservation(id, guest, room, stay);
      const payment = this.payments.takeDeposit(
        reservation.id,
        guest.email,
        DEPOSIT_PER_NIGHT_EUR * stay.nights()
      );
      if (payment instanceof Promise) {
        return payment.then(status => this._finishBookingSync(status, reservation, guest, room, stay));
      }
      return this._finishBookingSync(payment, reservation, guest, room, stay);
    };

    if (this.slowStepMs > 0) {
      return wait(this.slowStepMs).then(execute);
    }
    return execute();
  }

  _finishBookingSync(payment, reservation, guest, room, stay) {
    if (payment === PaymentStatus.DECLINED) {
      return new BookingResult('DepositDeclined');
    }
    if (payment === PaymentStatus.UNAVAILABLE) {
      return new BookingResult('PaymentsUnavailable');
    }
    const saved = this.store.save(reservation);
    if (saved === false) {
      return new BookingResult('Unavailable');
    }
    try {
      const sendPromise = this.notifications.sendConfirmation(
        new Confirmation(
          reservation.id,
          guest.email,
          room.number ?? room.id,
          stay.checkIn,
          stay.checkOut
        )
      );
      if (sendPromise instanceof Promise) {
        return sendPromise.then(
          () => new BookingResult('Accepted', reservation.id),
          () => new BookingResult('Accepted', reservation.id, true)
        );
      }
    } catch {
      return new BookingResult('Accepted', reservation.id, true);
    }
    return new BookingResult('Accepted', reservation.id);
  }

  async _executeBookingAsync(guest, room, stay) {
    if (this.slowStepMs > 0) {
      await wait(this.slowStepMs);
    }
    const rawId = this.store.nextReservationId();
    const id = rawId instanceof Promise ? await rawId : rawId;
    const reservation = new Reservation(id, guest, room, stay);
    const payment = await this.payments.takeDeposit(
      reservation.id,
      guest.email,
      DEPOSIT_PER_NIGHT_EUR * stay.nights()
    );
    if (payment === PaymentStatus.DECLINED) {
      return new BookingResult('DepositDeclined');
    }
    if (payment === PaymentStatus.UNAVAILABLE) {
      return new BookingResult('PaymentsUnavailable');
    }
    const savePromise = this.store.save(reservation);
    const saved = savePromise instanceof Promise ? await savePromise : savePromise;
    if (saved === false) {
      return new BookingResult('Unavailable');
    }
    try {
      const sendPromise = this.notifications.sendConfirmation(
        new Confirmation(
          reservation.id,
          guest.email,
          room.number ?? room.id,
          stay.checkIn,
          stay.checkOut
        )
      );
      if (sendPromise instanceof Promise) await sendPromise;
    } catch {
      return new BookingResult('Accepted', reservation.id, true);
    }
    return new BookingResult('Accepted', reservation.id);
  }

  cancel(reservationId) {
    if (typeof this.store.cancel === 'function') {
      return this.store.cancel(reservationId);
    }
    const found = this.store.find(reservationId);
    if (found instanceof Promise) {
      return (async () => {
        const res = await found;
        if (!res) return false;
        const cancelRes = typeof res.cancel === 'function' ? res.cancel() : false;
        return cancelRes instanceof Promise ? await cancelRes : cancelRes;
      })();
    }
    return found?.cancel() ?? false;
  }
}
