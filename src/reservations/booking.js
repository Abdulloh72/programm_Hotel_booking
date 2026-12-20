// src/reservations/booking.js
import { Confirmation } from '../notifications/index.js';
import { DEPOSIT_PER_NIGHT_EUR, PaymentStatus } from '../payments/index.js';
import { Reservation, ReservationStatus } from './domain.js';
import { advance, compare, Comparison, counterOf } from './versions.js';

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
  constructor(rooms, store, payments, notifications, slowStepMs = 0, frontDesk = { inService: () => true }) {
    this.rooms         = rooms;
    this.store         = store;
    this.payments      = payments;
    this.notifications = notifications;
    this.slowStepMs    = slowStepMs;
    this.frontDesk     = frontDesk;
  }

  findFreeRooms(stay) {
    const rooms = Array.isArray(this.rooms)
      ? this.rooms
      : (typeof this.rooms?.all === 'function' ? this.rooms.all() : []);

    const filterFree = resolvedRooms => {
      const checks = resolvedRooms.map(room => {
        const inService = this.frontDesk.inService(room);
        const overlap = this.store.hasOverlap(room, stay);
        if (inService instanceof Promise || overlap instanceof Promise) {
          return Promise.all([inService, overlap]).then(
            ([serviceable, occupied]) => serviceable && !occupied
          );
        }
        return inService && !overlap;
      });
      if (checks.some(check => check instanceof Promise)) {
        return Promise.all(checks).then(results =>
          resolvedRooms.filter((_room, index) => results[index])
        );
      }
      return resolvedRooms.filter((_room, index) => checks[index]);
    };

    return rooms instanceof Promise
      ? rooms.then(filterFree)
      : filterFree(rooms);
  }

  findReservation(reservationId) {
    return this.store.find(reservationId);
  }

  async hold(guest, room, stay) {
    if (!stay.isValid()) return new BookingResult('InvalidDates');
    if (!(await this.frontDesk.inService(room, { lock: true })) || await this.store.hasOverlap(room, stay)) {
      return new BookingResult('Unavailable');
    }
    if (this.slowStepMs > 0) await wait(this.slowStepMs);
    const reservationId = await this.store.nextReservationId();
    const reservation = new Reservation(reservationId, guest, room, stay, ReservationStatus.PENDING);
    if (!(await this.store.save(reservation))) return new BookingResult('Unavailable');
    return new BookingResult('Held', reservationId);
  }

  async canConfirm(reservationId) {
    const reservation = await this.store.find(reservationId);
    return Boolean(
      reservation &&
      reservation.status === ReservationStatus.PENDING &&
      await this.frontDesk.inService(reservation.room, { lock: true })
    );
  }

  async confirm(reservationId) {
    const reservation = await this.store.find(reservationId);
    if (!reservation || !reservation.confirm()) {
      throw new Error(`There is no held reservation ${reservationId} to confirm.`);
    }
    if (!(await this.store.save(reservation))) {
      throw new Error(`Could not confirm reservation ${reservationId}.`);
    }
    await this.notifications.sendConfirmation(new Confirmation(
      reservation.id,
      reservation.guest.email,
      reservation.room.number ?? reservation.room.id,
      reservation.stay.checkIn,
      reservation.stay.checkOut
    ));
  }

  async release(reservationId) {
    const reservation = await this.store.find(reservationId);
    if (!reservation || !reservation.release()) return false;
    return this.store.save(reservation);
  }

  async editSpecialRequest(reservationId, text, basedOn) {
    const current = await this.store.lockSpecialRequest(reservationId);
    if (!current || current.status !== ReservationStatus.CONFIRMED) {
      return { outcome: 'NotFound' };
    }
    if (counterOf(basedOn, 'A') > counterOf(current.version, 'A')) {
      return { outcome: 'Ahead' };
    }
    const comparison = compare(basedOn, current.version);
    if (comparison === Comparison.Same || comparison === Comparison.Newer) {
      const version = advance(basedOn, current.version);
      if (!(await this.store.writeSpecialRequest(reservationId, text, version))) {
        throw new Error(`Could not save special request for reservation ${reservationId}.`);
      }
      return { outcome: 'Applied', text, version };
    }
    if (comparison === Comparison.Older) {
      if (current.text === text) {
        return { outcome: 'Applied', text: current.text, version: current.version };
      }
      return { outcome: 'Stale' };
    }
    await this.store.keepClash(reservationId, current, text, basedOn);
    return { outcome: 'Clash' };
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
    reservation.confirm();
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
    reservation.confirm();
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
