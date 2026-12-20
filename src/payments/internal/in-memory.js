import { ChargeStatus, PaymentStatus, RefundStatus } from '../index.js';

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

export class InMemoryCardCompany {
  constructor(startingBalances = STARTING_BALANCES, closedCards = []) {
    this.balances = new Map(Object.entries(startingBalances));
    this.closed = new Set(closedCards);
    this.charges = new Map();
    this.calls = [];
  }

  charge(requestId, reservationId, guestEmail, amount) {
    this.calls.push(`charge ${requestId}`);
    const recorded = this.charges.get(requestId);
    if (recorded) {
      return recorded.kind === 'charge' ? ChargeStatus.Charged : ChargeStatus.Declined;
    }

    const balance = this.balances.get(guestEmail);
    if (balance === undefined || balance < amount || this.closed.has(guestEmail)) {
      this.charges.set(requestId, { kind: 'declined', amount: 0, reservationId, guestEmail });
      return ChargeStatus.Declined;
    }
    this.balances.set(guestEmail, balance - amount);
    this.charges.set(requestId, { kind: 'charge', amount, reservationId, guestEmail });
    return ChargeStatus.Charged;
  }

  refund(requestId, chargeRequest, reservationId, guestEmail, amount) {
    this.calls.push(`refund ${requestId}`);
    const existing = this.charges.get(requestId);
    if (existing) return RefundStatus.Refunded;

    const charge = this.charges.get(chargeRequest);
    if (!charge) {
      this.charges.set(chargeRequest, { kind: 'void', amount: 0, reservationId, guestEmail });
      return RefundStatus.Refunded;
    }
    if (charge.kind !== 'charge') return RefundStatus.Refunded;
    if (this.closed.has(charge.guestEmail)) return RefundStatus.Refused;

    this.balances.set(
      charge.guestEmail,
      (this.balances.get(charge.guestEmail) ?? 0) + charge.amount
    );
    this.charges.set(requestId, {
      kind: 'refund',
      amount: charge.amount,
      reservationId: charge.reservationId,
      guestEmail: charge.guestEmail,
    });
    return RefundStatus.Refunded;
  }

  closeCard(guestEmail) {
    this.closed.add(guestEmail);
  }
}
