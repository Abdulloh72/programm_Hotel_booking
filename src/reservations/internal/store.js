// src/reservations/internal/store.js
// Reservations internal storage: in-memory reservation list

export class InMemoryReservationStore {
  constructor() {
    this._rows = [];
    this._nextId = 101;
  }

  get count() {
    const fn = () => this._rows.length;
    fn.valueOf = () => this._rows.length;
    return fn;
  }

  nextReservationId() {
    return `R${this._nextId++}`;
  }

  hasOverlap(room, stay) {
    return this._rows.some(row => row.blocks(room, stay));
  }

  save(reservation) {
    if (
      reservation.status === 'Confirmed' &&
      this._rows.some(row => row.id !== reservation.id && row.blocks(reservation.room, reservation.stay))
    ) {
      return false;
    }
    this._rows.push(reservation);
    return true;
  }

  find(reservationId) {
    return this._rows.find(row => row.id === reservationId) ?? null;
  }

  countConfirmed(room, stay) {
    return this._rows.filter(row => row.blocks(room, stay)).length;
  }
}
