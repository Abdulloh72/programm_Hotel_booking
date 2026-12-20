import { randomUUID } from 'node:crypto';

const STREAM = 'notes';
const GROUP = 'email';

function fieldsToObject(fields) {
  if (Array.isArray(fields)) {
    const result = {};
    for (let index = 0; index < fields.length; index += 2) {
      result[String(fields[index])] = String(fields[index + 1]);
    }
    return result;
  }
  if (fields instanceof Map) {
    return Object.fromEntries([...fields].map(([key, value]) => [String(key), String(value)]));
  }
  if (fields && typeof fields === 'object') {
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value)]));
  }
  return {};
}

function parseEntry(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && 'id' in entry) {
    const fields = fieldsToObject(entry.message);
    if (!/^\d+$/.test(fields.noteId || '') || !fields.event || !fields.reservationId || !fields.payload) {
      throw new Error(`Redis Streams entry ${String(entry.id)} is missing required fields.`);
    }
    return {
      streamId: String(entry.id),
      noteId: fields.noteId,
      event: fields.event,
      reservationId: fields.reservationId,
      payload: JSON.parse(fields.payload),
    };
  }
  if (!Array.isArray(entry) || entry.length < 2) {
    throw new Error('Redis Streams returned a malformed entry.');
  }
  const [id, rawFields] = entry;
  const fields = fieldsToObject(rawFields);
  if (!/^\d+$/.test(fields.noteId || '') || !fields.event || !fields.reservationId || !fields.payload) {
    throw new Error(`Redis Streams entry ${String(id)} is missing required fields.`);
  }
  return {
    streamId: String(id),
    noteId: fields.noteId,
    event: fields.event,
    reservationId: fields.reservationId,
    payload: JSON.parse(fields.payload),
  };
}

function parseEntries(reply) {
  if (reply === null) return [];
  let streams;
  if (reply instanceof Map) {
    streams = [...reply].map(([name, messages]) => ({ name, messages }));
  } else if (Array.isArray(reply)) {
    streams = reply.length === 2 && typeof reply[0] === 'string'
      ? [reply]
      : reply;
  } else if (typeof reply === 'object') {
    streams = Object.entries(reply).map(([name, messages]) => ({ name, messages }));
  } else {
    throw new Error('Redis Streams returned an unexpected response.');
  }
  return streams.flatMap(stream => {
    const messages = Array.isArray(stream) ? stream[1] : stream?.messages;
    if (!Array.isArray(messages)) throw new Error('Redis Streams returned a malformed stream batch.');
    return messages.map(parseEntry);
  });
}

export class RedisStreamBroker {
  #redis;
  #consumer;

  constructor(redis, consumer = randomUUID()) {
    this.#redis = redis;
    this.#consumer = consumer;
  }

  async publish(note) {
    await this.#redis.sendCommand([
      'XADD', STREAM, '*',
      'noteId', String(note.id),
      'event', String(note.event),
      'reservationId', String(note.reservationId),
      'payload', JSON.stringify(note.payload),
    ]);
  }

  async ensureGroup() {
    try {
      await this.#redis.sendCommand(['XGROUP', 'CREATE', STREAM, GROUP, '0', 'MKSTREAM']);
    } catch (error) {
      if (!String(error?.message).includes('BUSYGROUP')) throw error;
    }
  }

  async read() {
    const reclaimed = await this.#redis.sendCommand([
      'XAUTOCLAIM', STREAM, GROUP, this.#consumer, '0', '0-0', 'COUNT', '10',
    ]);
    const pending = Array.isArray(reclaimed) ? parseEntries([STREAM, reclaimed[1] ?? []]) : [];
    if (pending.length) return pending;

    const fresh = await this.#redis.sendCommand([
      'XREADGROUP', 'GROUP', GROUP, this.#consumer,
      'COUNT', '10', 'BLOCK', '1000',
      'STREAMS', STREAM, '>',
    ]);
    return parseEntries(fresh);
  }

  async acknowledge(delivery) {
    await this.#redis.sendCommand(['XACK', STREAM, GROUP, delivery.streamId]);
  }

  async reconnect() {
    if (this.#redis.isOpen) return;
    await this.#redis.connect();
  }
}
