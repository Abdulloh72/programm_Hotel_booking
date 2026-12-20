export class SagaRun {
  constructor({
    reservationId,
    state,
    guestEmail,
    amount,
    chargeRequest,
    refundRequest = null,
    outcome = null,
    note = null,
  }) {
    Object.assign(this, {
      reservationId, state, guestEmail, amount, chargeRequest,
      refundRequest, outcome, note,
    });
    Object.freeze(this);
  }

  with(changes) {
    return new SagaRun({ ...this, ...changes });
  }
}
