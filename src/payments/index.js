// src/payments/index.js
// To'lovlar: depozitlar va ularning to'langan-to'lanmagan holati.
// Ochiq shartnoma: legacy PaymentService hamda replay-safe CardCompany to‘lovlari.

export const PaymentStatus = Object.freeze({
  PAID: 'Paid',
  DECLINED: 'Declined',
  UNAVAILABLE: 'Unavailable',
});

export const DEPOSIT_PER_NIGHT_EUR = 120;

export const ChargeStatus = Object.freeze({
  Charged: 'Charged',
  Declined: 'Declined',
  Unavailable: 'Unavailable',
});

export const RefundStatus = Object.freeze({
  Refunded: 'Refunded',
  Refused: 'Refused',
  Unavailable: 'Unavailable',
});

// CardCompany.charge(requestId, reservationId, guestEmail, amount)
// CardCompany.refund(requestId, chargeRequest, reservationId, guestEmail, amount)
// Every request ID is permanent and replay-safe; the company never shares a transaction with the hotel.
