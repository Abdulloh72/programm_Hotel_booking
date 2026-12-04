// src/notifications/internal/email.js
// Simulated: counts the messages it would send and supports optional failure/delay simulation for P10.
export class EmailNotificationSender {
  sent = 0;
  failed = 0;
  #fail;
  #delayMs;

  constructor({ fail = false, delayMs = 0 } = {}) {
    this.#fail = fail;
    this.#delayMs = delayMs;
  }

  sendConfirmation(confirmation) {
    if (this.#delayMs > 0) {
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (this.#fail) {
            this.failed += 1;
            reject(new Error('Email provider is unavailable'));
            return;
          }
          this.sent += 1;
          console.log(
            `[EMAIL] To: ${confirmation.guestEmail} | Booking confirmed – Room ${confirmation.roomNumber}`
          );
          resolve();
        }, this.#delayMs);
      });
    }

    if (this.#fail) {
      this.failed += 1;
      throw new Error('Email provider is unavailable');
    }

    this.sent += 1;
    console.log(
      `[EMAIL] To: ${confirmation.guestEmail} | Booking confirmed – Room ${confirmation.roomNumber}`
    );
  }
}
