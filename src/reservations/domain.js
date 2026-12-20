// src/reservations/domain.js
// Domain entities for Reservations

export class DateRange {
  constructor(checkIn, checkOut) {
    this.checkIn  = checkIn;
    this.checkOut = checkOut;
  }

  isValid() {
    return this.checkOut > this.checkIn;
  }

  nights() {
    return Math.round((this.checkOut - this.checkIn) / 86400000);
  }

  overlaps(other) {
    return this.checkIn < other.checkOut && other.checkIn < this.checkOut;
  }
}

export class Guest {
  constructor(name, email) {
    this.name  = name;
    this.email = email;
  }
}

export const ReservationStatus = Object.freeze({
  PENDING: 'Pending',
  CONFIRMED: 'Confirmed',
  CANCELLED: 'Cancelled',
});

export const HOLDS_THE_ROOM = Object.freeze([
  ReservationStatus.PENDING,
  ReservationStatus.CONFIRMED,
]);

export class Reservation {
  constructor(id, guest, room, stay, status = ReservationStatus.PENDING) {
    this.id     = id;
    this.guest  = guest;
    this.room   = room;
    this.stay   = stay;
    this.status = status;
    this.specialRequest = null;
    this.version = {};
  }

  blocks(room, stay) {
    const thisRoomNum = this.room.number ?? this.room.id;
    const targetRoomNum = room.number ?? room.id;
    return (
      HOLDS_THE_ROOM.includes(this.status) &&
      thisRoomNum === targetRoomNum &&
      this.stay.overlaps(stay)
    );
  }

  confirm() {
    if (this.status !== ReservationStatus.PENDING) return false;
    this.status = ReservationStatus.CONFIRMED;
    return true;
  }

  release() {
    if (this.status !== ReservationStatus.PENDING) return false;
    this.status = ReservationStatus.CANCELLED;
    return true;
  }

  cancel() {
    if (this.status !== ReservationStatus.CONFIRMED) return false;
    this.status = ReservationStatus.CANCELLED;
    return true;
  }
}

export class BookingResult {
  constructor(outcome, reservationId = null, notificationFailed = false) {
    this.outcome            = outcome;
    this.reservationId      = reservationId;
    this.notificationFailed = notificationFailed;
  }

  toString() {
    return this.reservationId
      ? `${this.outcome} ${this.reservationId}`
      : this.outcome;
  }
}
