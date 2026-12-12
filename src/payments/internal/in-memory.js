import { PaymentStatus } from '../index.js';

const burstBalances = Object.fromEntries(
  Array.from({ length: 15 }, (_, index) => index + 1)
    .flatMap(night => ['R7', 'R8'].map(room => [`guest${night}${room}@example.com`, 500]))
);

export const STARTING_BALANCES = Object.freeze({
  'maya@example.com': 500,
  'omar@example.com': 500,
  'nora@example.com': 500,
  'ali@example.com': 100,
  ...burstBalances,
});

export class InMemoryPaymentService {
  constructor(startingBalances = STARTING_BALANCES) {
    this.balances = new Map(Object.entries(startingBalances));
  }

  takeDeposit(_reservationId, email, amount) {
    const balance = this.balances.get(email);
    if (balance === undefined || balance < amount) {
      return PaymentStatus.DECLINED;
    }
    this.balances.set(email, balance - amount);
    return PaymentStatus.PAID;
  }
}
