// P12: read routing and read-your-writes.

export const ReadFrom = Object.freeze({
  Replica: 'replica',
  Primary: 'primary',
});

export const COOKIE_NAME = 'hotel-wrote-at';
export const READ_FROM_HEADER = 'Hotel-Read-From';

const LATEST_MS = 8.64e15;
const WHOLE_MS = /^[0-9]{1,16}$/;

function cookieValue(request, name) {
  for (const pair of (request.get('Cookie') ?? '').split(';')) {
    const [key, ...value] = pair.split('=');
    if (key.trim() === name) return value.join('=').trim();
  }
  return undefined;
}

export class ReadYourWrites {
  #now;
  #windowSeconds;

  constructor(now, windowSeconds) {
    this.#now = now;
    this.#windowSeconds = windowSeconds;
  }

  remember(response) {
    response.append('Set-Cookie',
      `${COOKIE_NAME}=${this.#now()}; Max-Age=${this.#windowSeconds}; Path=/; SameSite=Lax; HttpOnly`);
  }

  choose(request) {
    const text = cookieValue(request, COOKIE_NAME);
    if (text === undefined || !WHOLE_MS.test(text) || Number(text) > LATEST_MS) {
      return ReadFrom.Replica;
    }

    const ageMs = this.#now() - Number(text);
    return ageMs >= 0 && ageMs < this.#windowSeconds * 1000
      ? ReadFrom.Primary
      : ReadFrom.Replica;
  }
}
