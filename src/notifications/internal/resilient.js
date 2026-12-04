// src/notifications/internal/resilient.js
// P10 (S3): Wraps an INotificationSender with timeout, circuit breaker, failed counter, and retry queue.

export const CircuitState = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
});

export class ResilientNotificationSender {
  #inner;
  #timeoutMs;
  #failureThreshold;
  #resetTimeoutMs;
  #now;
  #consecutiveFailures = 0;
  #openedAt = null;
  #state = CircuitState.CLOSED;

  sent = 0;
  failed = 0;
  pending = [];

  constructor(innerSender, {
    timeoutMs = 2000,
    failureThreshold = 3,
    resetTimeoutMs = 30000,
    now = () => Date.now(),
  } = {}) {
    this.#inner = innerSender;
    this.#timeoutMs = timeoutMs;
    this.#failureThreshold = failureThreshold;
    this.#resetTimeoutMs = resetTimeoutMs;
    this.#now = now;
  }

  get state() {
    if (this.#state === CircuitState.OPEN && (this.#now() - this.#openedAt) >= this.#resetTimeoutMs) {
      return CircuitState.HALF_OPEN;
    }
    return this.#state;
  }

  async sendConfirmation(confirmation) {
    const currentState = this.state;
    if (currentState === CircuitState.OPEN) {
      this.#recordFailure(confirmation);
      throw new Error('Notification circuit is OPEN');
    }

    if (currentState === CircuitState.HALF_OPEN) {
      this.#state = CircuitState.HALF_OPEN;
    }

    try {
      await this.#callWithTimeout(confirmation);
      this.sent += 1;
      this.#consecutiveFailures = 0;
      this.#openedAt = null;
      this.#state = CircuitState.CLOSED;
    } catch (err) {
      this.#recordFailure(confirmation);
      this.#consecutiveFailures += 1;
      if (this.#state === CircuitState.HALF_OPEN || this.#consecutiveFailures >= this.#failureThreshold) {
        this.#state = CircuitState.OPEN;
        this.#openedAt = this.#now();
      }
      throw err;
    }
  }

  async retryFailed() {
    const toRetry = [...this.pending];
    const stillPending = [];
    let retriedSent = 0;

    for (const confirmation of toRetry) {
      try {
        await this.#callWithTimeout(confirmation);
        this.sent += 1;
        retriedSent += 1;
        this.#consecutiveFailures = 0;
        this.#openedAt = null;
        this.#state = CircuitState.CLOSED;
      } catch {
        stillPending.push(confirmation);
      }
    }

    this.pending = stillPending;
    return { retriedSent, remaining: stillPending.length };
  }

  #recordFailure(confirmation) {
    this.failed += 1;
    this.pending.push(confirmation);
  }

  async #callWithTimeout(confirmation) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Notification timed out after ${this.#timeoutMs}ms`)), this.#timeoutMs);
    });

    try {
      const result = Promise.resolve().then(() => this.#inner.sendConfirmation(confirmation));
      await Promise.race([result, timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
  }
}
