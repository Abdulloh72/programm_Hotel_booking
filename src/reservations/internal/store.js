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
      ['Pending', 'Confirmed'].includes(reservation.status) &&
      this._rows.some(row => row.id !== reservation.id && row.blocks(reservation.room, reservation.stay))
    ) {
      return false;
    }
    const index = this._rows.findIndex(row => row.id === reservation.id);
    if (index === -1) this._rows.push(reservation);
    else this._rows[index] = reservation;
    return true;
  }

  find(reservationId) {
    return this._rows.find(row => row.id === reservationId) ?? null;
  }

  countConfirmed(room, stay) {
    return this._rows.filter(row => row.blocks(room, stay)).length;
  }

  lockSpecialRequest(reservationId) {
    const reservation = this.find(reservationId);
    if (!reservation) return null;
    return {
      status: reservation.status,
      text: reservation.specialRequest,
      version: { ...reservation.version },
    };
  }

  writeSpecialRequest(reservationId, text, version) {
    const reservation = this.find(reservationId);
    if (!reservation) return false;
    reservation.specialRequest = text;
    reservation.version = { ...version };
    return true;
  }

  keepClash(reservationId, kept, otherText, otherVersion) {
    const key = JSON.stringify([reservationId, otherText, otherVersion]);
    if (!this.clashes) this.clashes = new Map();
    if (!this.clashes.has(key)) {
      this.clashes.set(key, {
        reservationId,
        keptRequest: kept.text,
        keptVersion: { ...kept.version },
        otherRequest: otherText,
        otherVersion: { ...otherVersion },
      });
    }
  }
}
