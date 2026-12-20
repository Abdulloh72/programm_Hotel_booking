import { DEPOSIT_PER_NIGHT_EUR, ChargeStatus, RefundStatus } from './payments/index.js';
import { SagaRun } from './reservations/saga-run.js';

export const SagaState = Object.freeze({
  RoomReserved: 'room_reserved',
  Charged: 'charged',
  Done: 'done',
  Compensating: 'compensating',
  Compensated: 'compensated',
  Stuck: 'stuck',
});

export const SagaOutcome = Object.freeze({
  Booked: 'Booked',
  DepositDeclined: 'DepositDeclined',
  RoomWithdrawn: 'RoomWithdrawn',
  DepositUnconfirmed: 'DepositUnconfirmed',
});

export class SagaAnswer {
  constructor(values = {}) {
    Object.assign(this, values);
    Object.freeze(this);
  }
}

export class LostSagaRace extends Error {}

function answerFor(run, reservationId) {
  if (!run) return new SagaAnswer({ reservationId, outcome: SagaOutcome.Booked });
  if (run.outcome === null) return new SagaAnswer({ reservationId, inProgress: true });
  return new SagaAnswer({ reservationId, outcome: run.outcome });
}

export class BookingSaga {
  #hotel;
  #card;
  #afterCharge;
  #roomsChanged;

  constructor(hotel, card, { afterCharge = () => {}, roomsChanged = () => {} } = {}) {
    this.#hotel = hotel;
    this.#card = card;
    this.#afterCharge = afterCharge;
    this.#roomsChanged = roomsChanged;
  }

  async book(guest, room, stay, { key = null, requestHash = '' } = {}) {
    const started = await this.#hotel(work => this.#hold(work, guest, room, stay, key, requestHash));
    if (started instanceof SagaAnswer) return started;
    await this.#roomsChanged();
    await this.#drive(started);
    return this.#hotel(async work =>
      answerFor(await work.runs.find(started.reservationId), started.reservationId)
    );
  }

  async resumeUnfinished() {
    const resumed = [];
    const failures = [];
    for (const run of await this.#hotel(work => work.runs.unfinished())) {
      try {
        await this.#drive(run);
        const after = await this.#hotel(work => work.runs.find(run.reservationId));
        if (!after) throw new Error(`Saga run ${run.reservationId} disappeared during recovery.`);
        resumed.push({ reservationId: run.reservationId, found: run.state, ended: after.state });
      } catch (error) {
        failures.push(new Error(`Saga ${run.reservationId} recovery failed.`, { cause: error }));
      }
    }
    if (failures.length) throw new AggregateError(failures, 'One or more saga runs could not be recovered.');
    return resumed;
  }

  async #hold(work, guest, room, stay, key, requestHash) {
    if (key !== null) {
      const claim = await work.keys.claim(key, requestHash);
      if (!claim.claimed) {
        if (claim.storedHash !== requestHash) return new SagaAnswer({ keyReused: true });
        const reservationId = claim.storedReservationId;
        const run = reservationId ? await work.runs.find(reservationId) : null;
        return answerFor(run, reservationId);
      }
    }

    const held = await work.service.hold(guest, room, stay);
    if (held.reservationId === null) {
      if (key !== null) await work.keys.release(key);
      return new SagaAnswer({ refused: held.outcome });
    }

    const run = new SagaRun({
      reservationId: held.reservationId,
      state: SagaState.RoomReserved,
      guestEmail: guest.email,
      amount: DEPOSIT_PER_NIGHT_EUR * stay.nights(),
      chargeRequest: `c-${held.reservationId}`,
    });
    await work.runs.start(run);
    if (key !== null) await work.keys.complete(key, held.reservationId);
    return run;
  }

  async #drive(initial) {
    let run = initial;
    try {
      if (run.state === SagaState.RoomReserved) run = await this.#charge(run);
      if (run.state === SagaState.Charged) run = await this.#confirm(run);
      if (run.state === SagaState.Compensating) await this.#refund(run);
    } catch (error) {
      if (!(error instanceof LostSagaRace)) throw error;
    }
  }

  async #charge(run) {
    const status = await this.#card.charge(
      run.chargeRequest, run.reservationId, run.guestEmail, run.amount
    );
    if (status === ChargeStatus.Charged) {
      await this.#afterCharge(run.chargeRequest);
      const charged = run.with({ state: SagaState.Charged });
      await this.#hotel(work => this.#move(work, charged, SagaState.RoomReserved));
      return charged;
    }
    if (status === ChargeStatus.Declined) {
      return this.#notBooked(
        run.with({ state: SagaState.Compensated, outcome: SagaOutcome.DepositDeclined }),
        SagaState.RoomReserved
      );
    }
    return this.#notBooked(
      run.with({
        state: SagaState.Compensating,
        outcome: SagaOutcome.DepositUnconfirmed,
        refundRequest: `r-${run.reservationId}`,
      }),
      SagaState.RoomReserved
    );
  }

  async #confirm(run) {
    const decided = await this.#hotel(async work => {
      if (await work.service.canConfirm(run.reservationId)) {
        const booked = run.with({ state: SagaState.Done, outcome: SagaOutcome.Booked });
        await this.#move(work, booked, SagaState.Charged);
        await work.service.confirm(run.reservationId);
        return booked;
      }
      const refused = run.with({
        state: SagaState.Compensating,
        outcome: SagaOutcome.RoomWithdrawn,
        refundRequest: `r-${run.reservationId}`,
      });
      await this.#decideNotBooked(work, refused, SagaState.Charged);
      return refused;
    });
    await this.#roomsChanged();
    return decided;
  }

  async #refund(run) {
    const refundRequest = run.refundRequest ?? `r-${run.reservationId}`;
    const status = await this.#card.refund(
      refundRequest, run.chargeRequest, run.reservationId, run.guestEmail, run.amount
    );
    if (status === RefundStatus.Refunded) {
      await this.#hotel(work =>
        this.#move(work, run.with({ state: SagaState.Compensated }), SagaState.Compensating)
      );
    } else if (status === RefundStatus.Refused) {
      const note = `refund ${refundRequest} refused: the card is closed`;
      await this.#hotel(work =>
        this.#move(work, run.with({ state: SagaState.Stuck, note }), SagaState.Compensating)
      );
    }
  }

  async #notBooked(run, fromState) {
    await this.#hotel(work => this.#decideNotBooked(work, run, fromState));
    await this.#roomsChanged();
    return run;
  }

  async #move(work, run, fromState) {
    if (!(await work.runs.move(run, fromState))) {
      throw new LostSagaRace(`${run.reservationId} is no longer ${fromState}.`);
    }
  }

  async #decideNotBooked(work, run, fromState) {
    await this.#move(work, run, fromState);
    if (!(await work.service.release(run.reservationId))) {
      throw new Error(`Could not release held reservation ${run.reservationId}.`);
    }
    await work.keys.releaseFor(run.reservationId);
  }
}
