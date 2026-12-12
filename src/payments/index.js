// src/payments/index.js
// To'lovlar: depozitlar va ularning to'langan-to'lanmagan holati.
// Ochiq shartnoma: PaymentStatus va PaymentService.

export const PaymentStatus = Object.freeze({
  PAID: 'Paid',
  DECLINED: 'Declined',
  UNAVAILABLE: 'Unavailable',
});

export const DEPOSIT_PER_NIGHT_EUR = 120;
