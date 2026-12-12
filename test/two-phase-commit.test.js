import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DecisionNotWritten,
  PostgresPreparedParticipant,
  TwoPhaseCommit,
} from '../src/two-phase-commit.js';

function fakeParticipant(name, events, prepareResult = true) {
  return {
    name,
    async prepare() {
      events.push(`prepare:${name}`);
      return prepareResult;
    },
    async commitPrepared() {
      events.push(`commit:${name}`);
      return true;
    },
    async rollbackPrepared() {
      events.push(`rollback:${name}`);
      return true;
    },
  };
}

test('two-phase commit records its decision before asking either database to commit', async () => {
  const events = [];
  const coordinator = new TwoPhaseCommit({
    async write(id, decision) {
      events.push(`decision:${id}:${decision}`);
      return true;
    },
  });

  const result = await coordinator.commit('R101', [
    fakeParticipant('booking', events),
    fakeParticipant('payment', events),
  ]);

  assert.strictEqual(result, 'Committed');
  assert.deepStrictEqual(events, [
    'prepare:booking',
    'prepare:payment',
    'decision:R101:commit',
    'commit:booking',
    'commit:payment',
  ]);
});

test('a no vote records abort and rolls back only participants already asked', async () => {
  const events = [];
  const coordinator = new TwoPhaseCommit({
    async write(id, decision) {
      events.push(`decision:${id}:${decision}`);
      return true;
    },
  });

  const result = await coordinator.commit('R102', [
    fakeParticipant('booking', events),
    fakeParticipant('payment', events, false),
    fakeParticipant('later', events),
  ]);

  assert.strictEqual(result, 'Aborted');
  assert.deepStrictEqual(events, [
    'prepare:booking',
    'prepare:payment',
    'decision:R102:abort',
    'rollback:booking',
    'rollback:payment',
  ]);
});

test('an uncertain decision leaves both promises prepared', async () => {
  const events = [];
  const coordinator = new TwoPhaseCommit({
    async write() {
      events.push('decision:failed');
      return false;
    },
  });

  await assert.rejects(
    () => coordinator.commit('R103', [
      fakeParticipant('booking', events),
      fakeParticipant('payment', events),
    ]),
    DecisionNotWritten
  );
  assert.deepStrictEqual(events, [
    'prepare:booking',
    'prepare:payment',
    'decision:failed',
  ]);
});

test('phase two tries both databases and reports a pending commit if one cannot finish', async () => {
  const events = [];
  const coordinator = new TwoPhaseCommit({
    async write() {
      events.push('decision:commit');
      return true;
    },
  });
  const booking = fakeParticipant('booking', events);
  const payment = fakeParticipant('payment', events);
  payment.commitPrepared = async () => {
    events.push('commit:payment');
    return false;
  };

  const result = await coordinator.commit('R105', [booking, payment]);

  assert.strictEqual(result, 'CommitPending');
  assert.ok(events.includes('commit:booking'));
  assert.ok(events.includes('commit:payment'));
});

test('prepared participant sends transaction commands outside the request transaction', async () => {
  const requestQueries = [];
  const recoveryQueries = [];
  const requestClient = {
    async query(sql) {
      requestQueries.push(sql);
      return {};
    },
  };
  const recoveryPool = {
    async query(sql) {
      recoveryQueries.push(sql);
      return {};
    },
  };
  const participant = new PostgresPreparedParticipant(
    'booking', 'R104', requestClient, recoveryPool
  );

  assert.strictEqual(await participant.prepare(), true);
  assert.strictEqual(await participant.commitPrepared(), true);
  assert.deepStrictEqual(requestQueries, ["PREPARE TRANSACTION 'booking-R104'"]);
  assert.deepStrictEqual(recoveryQueries, ["COMMIT PREPARED 'booking-R104'"]);
});

test('a thrown no vote is treated as abort and still rolls back participants already asked', async () => {
  const events = [];
  const coordinator = new TwoPhaseCommit({
    async write(id, decision) {
      events.push(`decision:${id}:${decision}`);
      return true;
    },
  });
  const payment = {
    name: 'payment',
    async prepare() {
      events.push('prepare:payment');
      throw new Error('payment disconnected');
    },
    async rollbackPrepared() {
      events.push('rollback:payment');
      return true;
    },
  };

  const result = await coordinator.commit('R106', [
    fakeParticipant('booking', events),
    payment,
  ]);

  assert.strictEqual(result, 'Aborted');
  assert.deepStrictEqual(events, [
    'prepare:booking',
    'prepare:payment',
    'decision:R106:abort',
    'rollback:booking',
    'rollback:payment',
  ]);
});

test('an uncertain abort leaves promises prepared instead of guessing', async () => {
  const events = [];
  const coordinator = new TwoPhaseCommit({
    async write() {
      events.push('decision:failed');
      throw new Error('decision log unavailable');
    },
  });

  await assert.rejects(
    () => coordinator.commit('R107', [
      fakeParticipant('booking', events),
      fakeParticipant('payment', events, false),
    ]),
    DecisionNotWritten
  );
  assert.deepStrictEqual(events, [
    'prepare:booking',
    'prepare:payment',
    'decision:failed',
  ]);
});
