export class InMemoryFrontDesk {
  constructor(outOfService = []) {
    this.outOfService = new Set(outOfService);
  }

  inService(room) {
    return !this.outOfService.has(room.number ?? room.id ?? room);
  }
}
