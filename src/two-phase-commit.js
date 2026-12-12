function quoteGid(gid) {
  if (!/^[a-zA-Z0-9_-]+$/.test(gid)) {
    throw new Error('Tayyorlangan tranzaksiya identifikatori noto‘g‘ri.');
  }
  return `'${gid}'`;
}

export class DecisionNotWritten extends Error {
  constructor(reservationId) {
    super(`${reservationId} bronining qarorini yozib bo‘lmadi.`);
    this.name = 'DecisionNotWritten';
  }
}

export class PostgresPreparedParticipant {
  #requestClient;
  #recoveryPool;
  #gid;

  constructor(name, reservationId, requestClient, recoveryPool) {
    this.name = name;
    this.#requestClient = requestClient;
    this.#recoveryPool = recoveryPool;
    this.#gid = `${name}-${reservationId}`;
  }

  async prepare() {
    try {
      await this.#requestClient.query(`PREPARE TRANSACTION ${quoteGid(this.#gid)}`);
      return true;
    } catch (error) {
      console.error(`${this.name} tranzaksiyasini (${this.#gid}) tayyorlab bo‘lmadi:`, error);
      return false;
    }
  }

  async commitPrepared() {
    try {
      await this.#recoveryPool.query(`COMMIT PREPARED ${quoteGid(this.#gid)}`);
      return true;
    } catch (error) {
      console.error(`Tayyorlangan ${this.#gid} tranzaksiyasini commit qilib bo‘lmadi:`, error);
      return false;
    }
  }

  async rollbackPrepared() {
    try {
      await this.#recoveryPool.query(`ROLLBACK PREPARED ${quoteGid(this.#gid)}`);
      return true;
    } catch (error) {
      if (error?.code === '42704') return true;
      console.error(`Tayyorlangan ${this.#gid} tranzaksiyasini rollback qilib bo‘lmadi:`, error);
      return false;
    }
  }
}

export class PostgresDecisionLog {
  #pool;

  constructor(pool) {
    this.#pool = pool;
  }

  async write(reservationId, decision) {
    try {
      await this.#pool.query(
        'INSERT INTO decisions (reservation_id, decision) VALUES ($1, $2)',
        [reservationId, decision]
      );
      return true;
    } catch (error) {
      console.error(`${reservationId} broniga ${decision} qarorini yozib bo‘lmadi:`, error);
      return false;
    }
  }
}

export class TwoPhaseCommit {
  #decisionLog;
  #afterDecision;

  constructor(decisionLog, afterDecision = async () => {}) {
    this.#decisionLog = decisionLog;
    this.#afterDecision = afterDecision;
  }

  async commit(reservationId, participants) {
    let allPrepared = true;
    const asked = [];
    for (const participant of participants) {
      asked.push(participant);
      let prepared = false;
      try {
        prepared = await participant.prepare();
      } catch (error) {
        console.error(`${participant.name || 'ishtirokchi'} tranzaksiyasini tayyorlab bo‘lmadi:`, error);
      }
      if (!prepared) {
        allPrepared = false;
        break;
      }
    }

    if (!allPrepared) {
      let abortWritten = false;
      try {
        abortWritten = await this.#decisionLog.write(reservationId, 'abort');
      } catch (error) {
        console.error(`${reservationId} broniga bekor qilish qarorini yozib bo‘lmadi:`, error);
      }
      if (!abortWritten) {
        throw new DecisionNotWritten(reservationId);
      }
      for (const participant of asked) {
        try {
          await participant.rollbackPrepared();
        } catch (error) {
          console.error(`${participant.name || 'ishtirokchi'} tranzaksiyasini rollback qilib bo‘lmadi:`, error);
        }
      }
      return 'Aborted';
    }

    let commitWritten = false;
    try {
      commitWritten = await this.#decisionLog.write(reservationId, 'commit');
    } catch (error) {
      console.error(`${reservationId} broniga commit qarorini yozib bo‘lmadi:`, error);
    }
    if (!commitWritten) {
      throw new DecisionNotWritten(reservationId);
    }

    await this.#afterDecision();
    const finished = await Promise.all(participants.map(async participant => {
      try {
        return await participant.commitPrepared();
      } catch (error) {
        console.error(`${participant.name || 'ishtirokchi'} tranzaksiyasini commit qilib bo‘lmadi:`, error);
        return false;
      }
    }));
    return finished.every(Boolean) ? 'Committed' : 'CommitPending';
  }
}
