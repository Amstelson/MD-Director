// VISCA over TCP. One request is in flight at a time; every request gets an ACK,
// an inquiry reply or an error, normally within about 10 ms.
import net from 'node:net';
import { EventEmitter } from 'node:events';

const RESEND_AFTER = 400;
const REPLY_TIMEOUT = 1200;
const CONNECT_TIMEOUT = 4000;
const RETRY_DELAY = 2000;

export class ViscaClient extends EventEmitter {
  constructor(host, port = 1259) {
    super();
    this.host = host;
    this.port = port;
    this.connected = false;
    this.queue = [];
    this.pending = null;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
  }

  start() {
    this.#connect();
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.socket?.destroy();
  }

  #connect() {
    if (this.closed) return;
    const socket = net.connect({ host: this.host, port: this.port });
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 5000);
    const timer = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT);
    socket.on('connect', () => {
      clearTimeout(timer);
      this.connected = true;
      this.emit('connected');
      this.#next();
    });
    socket.on('data', data => this.#receive(data));
    socket.on('end', () => { this.dropReason ??= 'closed by the camera'; });
    socket.on('error', error => { this.dropReason ??= error.message; }); // 'close' always follows
    socket.on('close', () => {
      clearTimeout(timer);
      const wasConnected = this.connected;
      if (wasConnected && !this.closed) console.error(`${this.host}: connection lost (${this.dropReason ?? 'unknown reason'})`);
      this.dropReason = null;
      this.connected = false;
      const waiting = this.pending ? [this.pending, ...this.queue] : this.queue;
      this.pending = null;
      this.queue = [];
      for (const item of waiting) {
        clearTimeout(item.timer);
        item.reject(new Error('Camera disconnected'));
      }
      if (wasConnected) this.emit('disconnected');
      if (!this.closed) this.retryTimer = setTimeout(() => this.#connect(), RETRY_DELAY);
    });
  }

  // A newer command with the same key replaces one still waiting in the queue.
  // `pause`: milliseconds to stay quiet afterwards, for commands that leave the camera deaf.
  command(bytes, { key, urgent = false, pause = 0 } = {}) {
    return this.#enqueue({ bytes, inquiry: false, key, pause }, urgent);
  }

  inquire(bytes) {
    return this.#enqueue({ bytes, inquiry: true }, false);
  }

  #enqueue(item, urgent) {
    if (!this.connected) return Promise.reject(new Error('Camera is offline'));
    return new Promise((resolve, reject) => {
      Object.assign(item, { resolve, reject });
      if (item.key) {
        const index = this.queue.findIndex(q => q.key === item.key);
        if (index >= 0) this.queue.splice(index, 1)[0].resolve(null);
      }
      if (urgent) {
        this.queue.unshift(item);
      } else if (!item.inquiry) {
        // Commands go ahead of status polling.
        const index = this.queue.findIndex(q => q.inquiry);
        this.queue.splice(index < 0 ? this.queue.length : index, 0, item);
      } else {
        this.queue.push(item);
      }
      this.#next();
    });
  }

  #next() {
    if (this.pending || this.resting || !this.connected || !this.queue.length) return;
    const item = this.queue.shift();
    this.pending = item;
    this.#send(item, false);
  }

  // Every message we send is safe to repeat, so an ignored one is sent once more.
  #send(item, isRetry) {
    item.timer = setTimeout(() => {
      if (!isRetry) return this.#send(item, true);
      this.dropReason = `no reply to ${Buffer.from(item.bytes).toString('hex')}`;
      this.socket.destroy();
    }, isRetry ? REPLY_TIMEOUT : RESEND_AFTER);
    this.socket.write(Buffer.from(item.bytes));
  }

  #receive(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    let end;
    while ((end = this.buffer.indexOf(0xff)) >= 0) {
      const frame = this.buffer.subarray(0, end + 1);
      this.buffer = this.buffer.subarray(end + 1);
      this.#frame(frame);
    }
  }

  #frame(frame) {
    const item = this.pending;
    if (!item || frame.length < 3) return;
    const type = frame[1] & 0xf0;
    const settle = fn => {
      clearTimeout(item.timer);
      this.pending = null;
      fn();
      if (item.pause) {
        this.resting = true;
        setTimeout(() => { this.resting = false; this.#next(); }, item.pause);
      } else {
        this.#next();
      }
    };
    if (type === 0x60) {
      settle(() => item.reject(new Error('The camera rejected this command')));
    } else if (item.inquiry ? type === 0x50 && frame.length > 3 : type === 0x40) {
      const copy = Buffer.from(frame);
      settle(() => item.resolve(copy));
    }
    // A 3-byte 0x5y frame is a late "completed" notice for an earlier command.
  }
}

// Values travel as one nibble per byte.
export const nibbles = (value, count = 4) =>
  Array.from({ length: count }, (_, i) => ((value & 0xffff) >> (4 * (count - 1 - i))) & 0x0f);

export const fromNibbles = (frame, offset = 2, count = 4) =>
  [...frame.subarray(offset, offset + count)].reduce((sum, b) => (sum << 4) | (b & 0x0f), 0);

export const signed16 = value => (value > 0x7fff ? value - 0x10000 : value);
