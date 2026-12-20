// src/rooms/index.js
// Rooms: which rooms the hotel sells. This file is the module's public contract.
//
// A room catalog keeps one promise (JavaScript has no interface keyword):
//
//   all()         every room the hotel sells
//
// From P07 the rooms come from a database.
// FrontDesk.inService(room) reports whether the room can be held or confirmed.

export class Room {
  constructor(number, type) {
    this.number = number;
    this.type   = type;
  }

  get id() {
    return this.number;
  }

  // JavaScript compares objects by identity, so Room says when two values mean the same room.
  equals(other) {
    if (!other) return false;
    const otherNumber = other.number ?? other.id;
    return this.number === otherNumber && this.type === other.type;
  }
}
