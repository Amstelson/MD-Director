import { EventEmitter } from 'node:events';
import { ViscaClient, nibbles, fromNibbles, signed16 } from './visca.js';

// If a held button stops sending heartbeats (frozen tab, lost Wi-Fi), stop the camera.
const JOG_TIMEOUT = 700;
const POLL_INTERVAL = 1000;

const AUTO = 0x00, MANUAL = 0x03, SHUTTER = 0x0a, IRIS = 0x0b, BRIGHT = 0x0d;

const four = code => ({
  read: [0x81, 0x09, 0x04, code, 0xff],
  parse: f => fromNibbles(f),
  write: v => [0x81, 0x01, 0x04, code, ...nibbles(v), 0xff],
});
const single = code => ({
  read: [0x81, 0x09, 0x04, code, 0xff],
  parse: f => f[2],
  write: v => [0x81, 0x01, 0x04, code, v, 0xff],
});
const onOff = code => ({
  read: [0x81, 0x09, 0x04, code, 0xff],
  parse: f => (f[2] === 2 ? 1 : 0),
  write: v => [0x81, 0x01, 0x04, code, v ? 2 : 3, 0xff],
});

// Ranges were checked against the cinema's RGBlink cameras.
// `modes` / `wbModes` / `needs`: when the setting has an effect.
export const SETTINGS = {
  exposureMode: {
    ...single(0x39), group: 'exposure', label: 'Mode', kind: 'choice',
    options: [[AUTO, 'Auto'], [MANUAL, 'Manual'], [SHUTTER, 'Shutter'], [IRIS, 'Iris'], [BRIGHT, 'Bright']],
  },
  iris: {
    ...four(0x4b), group: 'exposure', label: 'Iris', kind: 'range', min: 0, max: 12, modes: [MANUAL, IRIS],
    // In the order of the iris list on the RGBlink camera's own web page.
    labels: ['Closed', 'F11', 'F9.6', 'F8', 'F6.8', 'F5.6', 'F4.8', 'F4', 'F3.4', 'F2.8', 'F2.4', 'F2', 'F1.8'],
  },
  shutter: {
    ...four(0x4a), group: 'exposure', label: 'Shutter', kind: 'range', min: 0, max: 16, modes: [MANUAL, SHUTTER],
    // In the order of the shutter list on the RGBlink camera's own web page.
    labels: [25, 30, 50, 60, 90, 100, 120, 200, 250, 350, 500, 1000, 2000, 3000, 4000, 6000, 10000].map(n => `1/${n}`),
  },
  gain: {
    // This camera only reports gain on 0x0C, but sets it on 0x4C.
    read: [0x81, 0x09, 0x04, 0x0c, 0xff], parse: f => f[2],
    write: v => [0x81, 0x01, 0x04, 0x4c, ...nibbles(v), 0xff],
    group: 'exposure', label: 'Gain', kind: 'range', min: 0, max: 15, modes: [MANUAL],
  },
  bright: { ...four(0x4d), group: 'exposure', label: 'Bright level', kind: 'range', min: 0, max: 23, modes: [BRIGHT] },
  compensationOn: {
    ...onOff(0x3e), group: 'exposure', label: 'Exposure compensation', kind: 'toggle', modes: [AUTO, SHUTTER, IRIS],
  },
  compensation: {
    ...four(0x4e), group: 'exposure', label: 'Compensation', kind: 'range', min: 0, max: 14, offset: -7,
    modes: [AUTO, SHUTTER, IRIS], needs: 'compensationOn',
  },
  backlight: { ...onOff(0x33), group: 'exposure', label: 'Backlight compensation', kind: 'toggle', modes: [AUTO, SHUTTER, IRIS] },
  whiteBalance: {
    ...single(0x35), group: 'colour', label: 'White balance', kind: 'choice',
    options: [[0, 'Auto'], [1, 'Indoor'], [2, 'Outdoor'], [3, 'One push'], [5, 'Manual']],
  },
  redGain: { ...four(0x43), group: 'colour', label: 'Red', kind: 'range', min: 0, max: 255, wbModes: [5] },
  blueGain: { ...four(0x44), group: 'colour', label: 'Blue', kind: 'range', min: 0, max: 255, wbModes: [5] },
  brightness: { ...four(0xa1), group: 'picture', label: 'Brightness', kind: 'range', min: 0, max: 14 },
  contrast: { ...four(0xa2), group: 'picture', label: 'Contrast', kind: 'range', min: 0, max: 14 },
  saturation: { ...four(0x49), group: 'picture', label: 'Saturation', kind: 'range', min: 0, max: 14 },
  sharpness: { ...four(0x42), group: 'picture', label: 'Sharpness', kind: 'range', min: 0, max: 11 },
};

const isActive = (setting, values) =>
  (!setting.modes || setting.modes.includes(values.exposureMode)) &&
  (!setting.wbModes || setting.wbModes.includes(values.whiteBalance)) &&
  (!setting.needs || !!values[setting.needs]);

export const describeSettings = () =>
  Object.entries(SETTINGS).map(([id, { read, parse, write, ...info }]) => ({ id, ...info }));

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const toInt = (v, min, max) => clamp(Math.round(Number(v)) || 0, min, max);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class Camera extends EventEmitter {
  constructor({ id, name, host, port = 1259 }) {
    super();
    Object.assign(this, { id, name, host });
    this.visca = new ViscaClient(host, port);
    this.settings = {};
    this.position = null;
    this.focusMode = null;
    this.jogState = { pan: 0, tilt: 0, zoom: 0, focus: 0 };
    this.jogSeq = new Map();
    this.moveToken = 0;
    this.watched = false;
    this.visca.on('connected', () => {
      // A connection lost mid-move may have left the camera moving.
      this.stop().catch(() => {});
      this.emit('change');
      this.refresh().catch(() => {});
    });
    this.visca.on('disconnected', () => this.emit('change'));
  }

  start() {
    this.visca.start();
    this.#pollLoop();
  }

  close() {
    this.ended = true;
    clearTimeout(this.jogTimer);
    this.visca.close();
  }

  get state() {
    return {
      id: this.id, name: this.name, online: this.visca.connected,
      position: this.position, focusMode: this.focusMode, settings: this.settings,
    };
  }

  async #pollLoop() {
    while (!this.ended) {
      await sleep(POLL_INTERVAL);
      if (this.watched && this.visca.connected) await this.refresh().catch(() => {});
    }
  }

  async readPosition() {
    const pt = await this.visca.inquire([0x81, 0x09, 0x06, 0x12, 0xff]);
    const zoom = await this.visca.inquire([0x81, 0x09, 0x04, 0x47, 0xff]);
    const focus = await this.visca.inquire([0x81, 0x09, 0x04, 0x48, 0xff]);
    return {
      pan: signed16(fromNibbles(pt, 2)), tilt: signed16(fromNibbles(pt, 6)),
      zoom: fromNibbles(zoom), focus: fromNibbles(focus),
    };
  }

  async readFocusMode() {
    const frame = await this.visca.inquire([0x81, 0x09, 0x04, 0x38, 0xff]);
    return frame[2] === 2 ? 'auto' : 'manual';
  }

  async refresh() {
    const before = JSON.stringify(this.state);
    this.position = await this.readPosition();
    this.focusMode = await this.readFocusMode();
    for (const [id, setting] of Object.entries(SETTINGS)) {
      try {
        this.settings[id] = setting.parse(await this.visca.inquire(setting.read));
      } catch (error) {
        if (!this.visca.connected) throw error;
        delete this.settings[id]; // not supported in the camera's current state
      }
    }
    if (JSON.stringify(this.state) !== before) this.emit('change');
  }

  // Speeds are signed: pan -24..24, tilt -20..20, zoom -7..7, focus -7..7.
  async jog({ pan = 0, tilt = 0, zoom = 0, focus = 0, client = '', seq = 0 }) {
    // Requests can overtake each other; never let an old "move" undo a newer "stop".
    if (seq <= (this.jogSeq.get(client) ?? -1)) return;
    this.jogSeq.delete(client);
    this.jogSeq.set(client, seq);
    if (this.jogSeq.size > 200) this.jogSeq.delete(this.jogSeq.keys().next().value);

    const next = {
      pan: toInt(pan, -24, 24), tilt: toInt(tilt, -20, 20),
      zoom: toInt(zoom, -7, 7), focus: toInt(focus, -7, 7),
    };
    const moving = Object.values(next).some(Boolean);
    clearTimeout(this.jogTimer);
    if (moving) {
      this.moveToken++; // taking over cancels a preset still in progress
      this.jogTimer = setTimeout(() => this.stop().catch(() => {}), JOG_TIMEOUT);
    }
    await this.#applyJog(next);
  }

  stop() {
    this.moveToken++;
    clearTimeout(this.jogTimer);
    return this.#applyJog({ pan: 0, tilt: 0, zoom: 0, focus: 0 }, true);
  }

  async #applyJog(next, force = false) {
    const prev = this.jogState;
    this.jogState = next;
    const jobs = [];
    const send = (key, stopping, bytes) => {
      const job = this.visca.command(bytes, { key, urgent: stopping });
      job.catch(() => {}); // reported by Promise.all below, unless something fails before it
      jobs.push(job);
    };
    if (force || next.pan !== prev.pan || next.tilt !== prev.tilt) {
      const direction = (v, negative, positive) => (v < 0 ? negative : v > 0 ? positive : 3);
      send('pt', !next.pan && !next.tilt, [
        0x81, 0x01, 0x06, 0x01, Math.abs(next.pan) || 1, Math.abs(next.tilt) || 1,
        direction(next.pan, 1, 2), direction(next.tilt, 2, 1), 0xff,
      ]);
    }
    const lens = (code, v) => [0x81, 0x01, 0x04, code, v > 0 ? 0x20 | v : v < 0 ? 0x30 | -v : 0, 0xff];
    if (force || next.zoom !== prev.zoom) send('zoom', !next.zoom, lens(0x07, next.zoom));
    if (force || next.focus !== prev.focus) {
      if (next.focus && this.focusMode !== 'manual') await this.setFocusMode('manual');
      // The operator may have let go while the focus mode was changing.
      if (this.jogState.focus === next.focus) send('focus', !next.focus, lens(0x08, next.focus));
    }
    await Promise.all(jobs);
  }

  async setFocusMode(mode) {
    // Measured: the camera ignores whatever arrives in the ~50 ms after this command.
    await this.visca.command([0x81, 0x01, 0x04, 0x38, mode === 'auto' ? 2 : 3, 0xff], { pause: 120 });
    this.focusMode = mode;
    this.emit('change');
  }

  // These cameras reject the VISCA one-push command, so focus automatically, then lock.
  async focusOnce() {
    const token = ++this.moveToken;
    await this.setFocusMode('auto');
    await sleep(2500);
    if (token === this.moveToken) await this.setFocusMode('manual');
  }

  async set(id, value) {
    const setting = Object.hasOwn(SETTINGS, id) ? SETTINGS[id] : null;
    if (!setting) throw Object.assign(new Error('Unknown setting'), { status: 400 });
    const number = Number(value);
    const valid = setting.kind === 'range'
      ? Number.isInteger(number) && number >= setting.min && number <= setting.max
      : setting.kind === 'toggle' ? number === 0 || number === 1
      : setting.options.some(([option]) => option === number);
    if (!valid) throw Object.assign(new Error('Value out of range'), { status: 400 });
    await this.visca.command(setting.write(number), { key: `set:${id}` });
    this.settings[id] = number;
    this.emit('change');
  }

  async capture({ includeImage }) {
    await this.refresh();
    const shot = { ...this.position, focusMode: this.focusMode };
    if (includeImage) shot.image = { ...this.settings };
    return shot;
  }

  async goTo(shot, speed = 18) {
    const token = ++this.moveToken;
    clearTimeout(this.jogTimer);
    const current = () => token === this.moveToken;
    const pan = toInt(speed, 1, 24), tilt = toInt(speed, 1, 20);
    if (shot.image) await this.applyImage(shot.image);
    if (!current()) return false;
    await Promise.all([
      this.visca.command([0x81, 0x01, 0x06, 0x02, pan, tilt, ...nibbles(shot.pan), ...nibbles(shot.tilt), 0xff], { key: 'pt' }),
      this.visca.command([0x81, 0x01, 0x04, 0x47, ...nibbles(shot.zoom), 0xff], { key: 'zoom' }),
    ]);
    if (shot.focusMode === 'auto') {
      await this.setFocusMode('auto');
    }
    // Zooming also shifts focus, so set focus once the lens has arrived.
    const deadline = Date.now() + 20000;
    while (current() && Date.now() < deadline) {
      const p = await this.readPosition();
      if (!current()) return false;
      this.position = p;
      this.emit('change');
      if (Math.abs(p.pan - shot.pan) <= 2 && Math.abs(p.tilt - shot.tilt) <= 2 && Math.abs(p.zoom - shot.zoom) <= 8) break;
      await sleep(120);
    }
    if (!current()) return false;
    if (shot.focusMode === 'manual') {
      await this.setFocusMode('manual');
      if (!current()) return false;
      await this.visca.command([0x81, 0x01, 0x04, 0x48, ...nibbles(shot.focus), 0xff], { key: 'focus' });
    }
    return true;
  }

  // Modes first: a setting only takes effect in a matching mode.
  async applyImage(image) {
    const ids = Object.keys(SETTINGS).filter(id => image[id] !== undefined);
    const first = ['exposureMode', 'whiteBalance', 'compensationOn'];
    ids.sort((a, b) => first.includes(b) - first.includes(a));
    for (const id of ids) {
      if (!isActive(SETTINGS[id], image)) continue;
      if (this.settings[id] !== image[id]) await this.set(id, image[id]);
    }
  }

  recallStored(number) {
    this.moveToken++;
    return this.visca.command([0x81, 0x01, 0x04, 0x3f, 0x02, number, 0xff], { key: 'pt' });
  }
}
