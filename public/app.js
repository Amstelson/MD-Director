import { connectVideo, grabFrame } from './video.js';
import { PictureAssist, SENSITIVITY, ZEBRA } from './assist.js';

const $ = selector => document.querySelector(selector);
const clientId = Math.random().toString(36).slice(2);
const SPEEDS = { slow: { pan: 5, zoom: 2, goTo: 8 }, medium: { pan: 12, zoom: 4, goTo: 16 }, fast: { pan: 24, zoom: 7, goTo: 24 } };
const views = new Map();
let selected = null;
let settingsInfo = [];

// --- helpers ---
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}
const press = (button, on) => button.setAttribute('aria-pressed', String(!!on));

let toastTimer;
function toast(message) {
  const box = $('#toast');
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 5000);
}

async function post(cameraId, action, body = {}) {
  let response;
  try {
    response = await fetch(`/api/cameras/${cameraId}/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('The MD Director server is not responding');
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? 'Something went wrong');
  return result;
}

function ask(dialog) {
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
}

async function askPreset({ title, name = '', picture = null, offerImage }) {
  const dialog = $('#preset-dialog');
  const [text, check] = dialog.querySelectorAll('input');
  const image = dialog.querySelector('img');
  dialog.querySelector('h2').textContent = title;
  image.hidden = !picture;
  if (picture) image.src = picture;
  text.value = name;
  check.checked = false;
  check.closest('label').hidden = !offerImage;
  const answer = ask(dialog);
  text.focus();
  text.select();
  return (await answer) === 'save' ? { name: text.value, includeImage: check.checked } : null;
}
// Enter must save; by default it would trigger the first button, Cancel.
$('#preset-dialog input[type="text"]').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); $('#preset-dialog').close('save'); }
});

async function confirmAction(title, detail, button) {
  const dialog = $('#confirm-dialog');
  dialog.querySelector('h2').textContent = title;
  dialog.querySelector('p').textContent = detail;
  dialog.querySelector('[value="ok"]').textContent = button;
  return (await ask(dialog)) === 'ok';
}

// --- one camera ---
class CameraView {
  constructor(state) {
    this.id = state.id;
    this.speed = 'medium';
    this.jog = { pan: 0, tilt: 0, zoom: 0, focus: 0 };
    this.seq = 0;
    this.editing = false;
    this.controls = {};
    this.touched = {};
    this.#build();
    this.update(state);
    this.setPresets(state.presets);
    connectVideo(this.video, sdp => post(this.id, 'webrtc', { sdp }), message => {
      this.videoMessage = message;
      this.#showNotice();
    });
  }

  run(action, body) {
    return post(this.id, action, body).catch(error => toast(`${this.state.name}: ${error.message}`));
  }

  // --- movement: repeated while held, so the server can stop the camera if we vanish ---
  move(change) {
    const next = { ...this.jog, ...change };
    if (Object.keys(next).every(key => next[key] === this.jog[key])) return;
    this.jog = next;
    this.#sendJog();
    clearInterval(this.heartbeat);
    if (Object.values(next).some(Boolean)) this.heartbeat = setInterval(() => this.#sendJog(), 200);
  }

  #sendJog() {
    const body = { ...this.jog, client: clientId, seq: ++this.seq };
    post(this.id, 'jog', body).catch(error => {
      if (Object.values(body).some(Boolean)) toast(`${this.state.name}: ${error.message}`);
    });
  }

  halt() {
    this.move({ pan: 0, tilt: 0, zoom: 0, focus: 0 });
  }

  // --- layout ---
  #build() {
    this.video = el('video', { muted: true, autoplay: true, playsInline: true });
    this.notice = el('p', { class: 'notice' });
    this.title = el('h2');
    const assistBar = this.#buildAssist();

    this.tabs = {
      presets: el('button', { onclick: () => this.showPane('presets') }, 'Presets'),
      picture: el('button', { onclick: () => this.showPane('picture') }, 'Picture'),
    };
    this.editButton = el('button', { class: 'toggle', onclick: () => { this.editing = !this.editing; this.renderPresets(); } }, 'Edit presets');
    this.panes = {
      presets: el('div', { class: 'pane presets' }),
      picture: el('div', { class: 'pane picture-pane' }),
    };
    this.#buildSettings();

    this.node = el('section', { class: 'camera' },
      el('div', { class: 'screen' }, this.video, this.assist.canvas, this.notice, this.title, assistBar),
      el('div', { class: 'controls' },
        this.#buildMove(),
        el('div', { class: 'side' },
          el('header', {},
            el('div', { class: 'segmented', role: 'group', 'aria-label': 'Panel' }, this.tabs.presets, this.tabs.picture),
            this.editButton),
          this.panes.presets, this.panes.picture)));
    this.node.addEventListener('pointerdown', () => select(this.id), { capture: true });
    this.showPane('presets');
  }

  // --- focus peaking and zebra: remembered per camera in this browser ---
  #buildAssist() {
    this.assist = new PictureAssist(this.video, el('canvas', { class: 'assist', hidden: true }));
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(`assist-${this.id}`)) ?? {}; } catch { /* storage is off */ }
    const tool = (name, label, title, levels, initial) => {
      const level = saved[name]?.level in levels ? saved[name].level : initial;
      const next = () => {
        const names = Object.keys(levels);
        this.tools[name].level = names[(names.indexOf(this.tools[name].level) + 1) % names.length];
        this.#showAssist();
      };
      return {
        on: !!saved[name]?.on, level, label,
        button: el('button', { class: 'toggle', title, onclick: () => this.toggleAssist(name) }, label),
        levelButton: el('button', { onclick: next }),
      };
    };
    this.tools = {
      peaking: tool('peaking', 'Peaking', 'Show sharp edges in red', SENSITIVITY, 'Medium'),
      zebra: tool('zebra', 'Zebra', 'Stripes: pink where white clips, blue where black clips', ZEBRA, 'Both'),
    };
    this.#showAssist();
    return el('div', { class: 'assist-bar' }, ...Object.values(this.tools).map(t => el('div', {}, t.levelButton, t.button)));
  }

  #showAssist() {
    const { peaking, zebra } = this.tools;
    if (!this.assist.set(peaking.on && peaking.level, zebra.on && zebra.level)) {
      peaking.on = zebra.on = false;
      this.assist.set(null, null);
      toast('This browser cannot show focus peaking or zebra');
    }
    for (const t of [peaking, zebra]) {
      press(t.button, t.on);
      t.levelButton.hidden = !t.on;
      t.levelButton.textContent = t.level;
      t.levelButton.setAttribute('aria-label', `${t.label}: ${t.level}`);
    }
    const keep = ({ on, level }) => ({ on, level });
    try {
      localStorage.setItem(`assist-${this.id}`, JSON.stringify({ peaking: keep(peaking), zebra: keep(zebra) }));
    } catch { /* storage is off */ }
  }

  toggleAssist(name) {
    this.tools[name].on = !this.tools[name].on;
    this.#showAssist();
  }

  showPane(name) {
    for (const key of Object.keys(this.panes)) {
      this.panes[key].hidden = key !== name;
      press(this.tabs[key], key === name);
    }
    this.editButton.hidden = name !== 'presets';
  }

  #buildMove() {
    const speedButtons = Object.keys(SPEEDS).map(name =>
      el('button', { onclick: () => setSpeed(name) }, name[0].toUpperCase() + name.slice(1)));
    const setSpeed = name => {
      this.speed = name;
      speedButtons.forEach((b, i) => press(b, Object.keys(SPEEDS)[i] === name));
    };
    setSpeed(this.speed);

    this.autoFocus = el('button', {
      class: 'toggle', onclick: () => this.run('focus-mode', { mode: this.state.focusMode === 'auto' ? 'manual' : 'auto' }),
    }, 'Auto focus');
    const focusOnce = el('button', { onclick: () => this.run('focus-once') }, 'Focus once');

    const zoom = () => SPEEDS[this.speed].zoom;
    return el('div', { class: 'move' },
      el('div', { class: 'sticks' },
        this.#buildPad(),
        el('div', { class: 'rocker' },
          this.#holdButton('+', 'Zoom in', () => ({ zoom: zoom() }), { zoom: 0 }),
          el('span', {}, 'Zoom'),
          this.#holdButton('−', 'Zoom out', () => ({ zoom: -zoom() }), { zoom: 0 })),
        el('div', { class: 'rocker' },
          this.#holdButton('Far', 'Focus further away', () => ({ focus: this.focusSpeed }), { focus: 0 }, 'small'),
          el('span', {}, 'Focus'),
          this.#holdButton('Near', 'Focus closer', () => ({ focus: -this.focusSpeed }), { focus: 0 }, 'small'))),
      el('div', { class: 'row' }, el('div', { class: 'segmented', role: 'group', 'aria-label': 'Movement speed' }, ...speedButtons)),
      el('div', { class: 'row' }, this.autoFocus, focusOnce));
  }

  get focusSpeed() {
    return Math.max(1, SPEEDS[this.speed].zoom - 1);
  }

  #holdButton(text, label, start, stop, extra = '') {
    const button = el('button', { class: extra, 'aria-label': label }, text);
    const end = () => { button.classList.remove('held'); this.move(stop); };
    button.addEventListener('pointerdown', event => {
      if (event.button) return;
      button.setPointerCapture(event.pointerId);
      button.classList.add('held');
      this.move(start());
    });
    button.addEventListener('lostpointercapture', end);
    button.addEventListener('contextmenu', event => event.preventDefault());
    return button;
  }

  #buildPad() {
    const knob = el('div', { class: 'knob' });
    const pad = el('div', { class: 'pad', role: 'img', 'aria-label': 'Pan and tilt: drag from the centre. The arrow keys work too.' },
      el('i'), el('i'), el('i'), el('i'), knob);
    let pointer = null;
    const steer = event => {
      const box = pad.getBoundingClientRect();
      const reach = box.width / 2 - 24;
      let x = (event.clientX - box.left - box.width / 2) / reach;
      let y = (event.clientY - box.top - box.height / 2) / reach;
      const length = Math.hypot(x, y);
      if (length > 1) { x /= length; y /= length; }
      knob.style.translate = `${x * reach}px ${y * reach}px`;
      const max = SPEEDS[this.speed].pan;
      // Gentle near the centre, full speed at the edge.
      const speed = v => (Math.abs(v) < 0.15 ? 0 : Math.sign(v) * Math.max(1, Math.round(max * ((Math.abs(v) - 0.15) / 0.85) ** 1.5)));
      this.move({ pan: speed(x), tilt: -Math.min(20, Math.max(-20, speed(y))) || 0 });
    };
    pad.addEventListener('pointerdown', event => {
      if (event.button || pointer !== null) return;
      pointer = event.pointerId;
      pad.setPointerCapture(pointer);
      pad.classList.add('active');
      steer(event);
    });
    pad.addEventListener('pointermove', event => { if (event.pointerId === pointer) steer(event); });
    pad.addEventListener('lostpointercapture', () => {
      pointer = null;
      pad.classList.remove('active');
      knob.style.translate = '';
      this.move({ pan: 0, tilt: 0 });
    });
    pad.addEventListener('contextmenu', event => event.preventDefault());
    return pad;
  }

  // --- exposure, colour, picture ---
  #buildSettings() {
    const titles = { exposure: 'Exposure', colour: 'Colour', picture: 'Image' };
    for (const [group, title] of Object.entries(titles)) {
      const rows = settingsInfo.filter(s => s.group === group).map(s => this.#buildSetting(s));
      this.panes.picture.append(el('fieldset', {}, el('legend', {}, title), ...rows));
    }
  }

  #buildSetting(info) {
    const { id, label, kind } = info;
    const change = value => {
      this.touched[id] = Date.now();
      this.controls[id].show(value);
      this.#queueSetting(id, value);
    };
    let row, show;
    if (kind === 'choice') {
      const buttons = info.options.map(([value, text]) => el('button', { onclick: () => change(value) }, text));
      row = el('div', { class: 'setting' }, el('span', {}, label),
        el('div', { class: 'segmented', role: 'group', 'aria-label': label }, ...buttons));
      show = value => buttons.forEach((b, i) => press(b, info.options[i][0] === value));
    } else if (kind === 'toggle') {
      const button = el('button', { class: 'toggle', 'aria-label': label });
      button.addEventListener('click', () => change(button.getAttribute('aria-pressed') === 'true' ? 0 : 1));
      row = el('div', { class: 'setting switch' }, el('span', {}, label), button);
      show = value => { press(button, value); button.textContent = value ? 'On' : 'Off'; };
    } else {
      const range = el('input', { type: 'range', min: info.min, max: info.max, step: 1, 'aria-label': label });
      const output = el('output');
      const step = by => change(Math.min(info.max, Math.max(info.min, Number(range.value) + by)));
      range.addEventListener('input', () => change(Number(range.value)));
      row = el('div', { class: 'setting' }, el('span', {}, label),
        el('div', { class: 'slider' },
          el('button', { onclick: () => step(-1), 'aria-label': `${label} down` }, '−'), range,
          el('button', { onclick: () => step(1), 'aria-label': `${label} up` }, '+'), output));
      show = value => {
        range.value = value;
        const shown = value + (info.offset ?? 0);
        output.textContent = info.labels?.[value] ?? (info.offset && shown > 0 ? `+${shown}` : shown);
        range.setAttribute('aria-valuetext', output.textContent);
      };
    }
    this.controls[id] = { info, row, show };
    return row;
  }

  // Dragging a slider sends only the newest value, one request at a time.
  async #queueSetting(id, value) {
    this.waiting ??= {};
    const busy = id in this.waiting;
    this.waiting[id] = value;
    if (busy) return;
    while (this.waiting[id] !== null) {
      const next = this.waiting[id];
      this.waiting[id] = null;
      await this.run('set', { setting: id, value: next });
    }
    delete this.waiting[id];
  }

  // --- presets ---
  setPresets(presets) {
    this.presets = presets;
    this.renderPresets();
  }

  renderPresets() {
    press(this.editButton, this.editing);
    this.editButton.textContent = this.editing ? 'Done' : 'Edit presets';
    const tiles = this.presets.map((preset, index) => this.#presetTile(preset, index));
    const add = el('button', { class: 'add', onclick: () => this.addPreset() }, '+ Save this view');
    const extra = [];
    if (!this.presets.length) extra.push(el('p', { class: 'empty' }, 'Point the camera where you want it, then save the view as a preset.'));
    if (this.editing) {
      const number = el('input', { type: 'number', min: 0, max: 254, value: 1, 'aria-label': 'Preset number in the camera' });
      extra.push(el('div', { class: 'stored' }, 'Go to a preset stored in the camera:', number,
        el('button', { onclick: () => this.run('stored-recall', { number: number.value }) }, 'Go')));
    }
    this.panes.presets.replaceChildren(...tiles, add, ...extra);
    this.#markPresets();
  }

  #presetTile(preset, index) {
    const picture = preset.thumb
      ? el('img', { class: 'picture', alt: '', src: `/thumbnails/${preset.id}.jpg?v=${preset.thumb}`, draggable: false })
      : el('span', { class: 'picture' });
    const tile = el('div', { class: 'preset' },
      el('button', { class: 'go', title: preset.name, onclick: () => this.recall(preset) },
        picture, el('span', { class: 'name' }, `${index + 1}  ${preset.name}`)));
    tile.dataset.id = preset.id;
    if (this.editing) {
      const action = (text, run, props = {}) => el('button', { onclick: run, ...props }, text);
      tile.append(el('div', { class: 'edit' },
        action('Replace with this view', () => this.replacePreset(preset), { class: 'wide' }),
        action('Rename', () => this.renamePreset(preset)),
        action('Delete', () => this.deletePreset(preset), { class: 'remove' }),
        action('◀', () => this.run('preset-move', { preset: preset.id, step: -1 }), { 'aria-label': 'Move earlier', disabled: index === 0 }),
        action('▶', () => this.run('preset-move', { preset: preset.id, step: 1 }), { 'aria-label': 'Move later', disabled: index === this.presets.length - 1 })));
    }
    return tile;
  }

  recall(preset) {
    this.halt();
    this.goingTo = { id: preset.id, until: Date.now() + 20000 };
    this.#markPresets();
    return this.run('preset-recall', { preset: preset.id, speed: SPEEDS[this.speed].goTo });
  }

  async addPreset() {
    const thumbnail = grabFrame(this.video);
    const answer = await askPreset({ title: `Save preset for ${this.state.name}`, name: `Preset ${this.presets.length + 1}`, picture: thumbnail, offerImage: true });
    if (answer) await this.run('preset-add', { ...answer, thumbnail });
  }

  async renamePreset(preset) {
    const answer = await askPreset({ title: 'Rename preset', name: preset.name });
    if (answer) await this.run('preset-rename', { preset: preset.id, name: answer.name });
  }

  async replacePreset(preset) {
    const thumbnail = grabFrame(this.video);
    const detail = preset.hasImage ? 'Its saved position, focus, exposure and colour will be overwritten.' : 'Its saved position and focus will be overwritten.';
    if (await confirmAction(`Replace “${preset.name}” with the current view?`, detail, 'Replace')) {
      await this.run('preset-update', { preset: preset.id, thumbnail });
    }
  }

  async deletePreset(preset) {
    if (await confirmAction(`Delete “${preset.name}”?`, 'This cannot be undone.', 'Delete')) {
      await this.run('preset-delete', { preset: preset.id });
    }
  }

  #markPresets() {
    const p = this.state?.position;
    for (const tile of this.panes.presets.querySelectorAll('.preset')) {
      const preset = this.presets.find(x => x.id === tile.dataset.id);
      const here = !!p && Math.abs(p.pan - preset.pan) <= 3 && Math.abs(p.tilt - preset.tilt) <= 3 && Math.abs(p.zoom - preset.zoom) <= 30;
      if (here && this.goingTo?.id === preset.id) this.goingTo = null;
      tile.classList.toggle('here', here);
      tile.classList.toggle('going', this.goingTo?.id === preset.id && Date.now() < this.goingTo.until);
    }
  }

  // --- state from the server ---
  update(state) {
    this.state = state;
    this.title.textContent = state.name;
    this.node.classList.toggle('offline', !state.online);
    press(this.autoFocus, state.focusMode === 'auto');
    this.#showNotice();
    for (const [id, control] of Object.entries(this.controls)) {
      const { modes, wbModes, needs } = control.info;
      const value = state.settings[id];
      const active = value !== undefined &&
        (!modes || modes.includes(state.settings.exposureMode)) &&
        (!wbModes || wbModes.includes(state.settings.whiteBalance)) &&
        (!needs || !!state.settings[needs]);
      control.row.classList.toggle('inactive', !active);
      // Do not pull a slider away from the finger that is moving it.
      if (value !== undefined && Date.now() - (this.touched[id] ?? 0) > 1500) control.show(value);
    }
    this.#markPresets();
  }

  #showNotice() {
    const text = this.state?.online === false ? 'Camera is offline. Trying to reconnect…' : this.videoMessage ?? '';
    this.notice.textContent = text;
    this.notice.hidden = !text;
  }
}

// --- whole screen ---
function select(id) {
  if (selected === id) return;
  if (selected) views.get(selected)?.halt();
  selected = id;
  for (const view of views.values()) view.node.classList.toggle('selected', view.id === id);
}

function showOnly(choice) {
  const main = $('#cameras');
  main.classList.toggle('single', choice !== 'all');
  for (const view of views.values()) {
    view.node.hidden = choice !== 'all' && choice !== view.id;
    if (view.node.hidden) view.halt();
  }
  if (choice !== 'all') select(choice);
  for (const button of $('#view').children) press(button, button.dataset.view === choice);
}

const haltAll = () => views.forEach(view => view.halt());
function stopAll() {
  haltAll();
  views.forEach(view => view.run('stop'));
}
$('#stop-all').addEventListener('click', stopAll);
$('#help-button').addEventListener('click', () => $('#help-dialog').showModal());

function build(hello) {
  settingsInfo = hello.settings;
  const main = $('#cameras');
  for (const camera of hello.cameras) {
    const view = new CameraView(camera);
    views.set(camera.id, view);
    main.append(view.node);
  }
  const choices = [['all', hello.cameras.length === 2 ? 'Both' : 'All'], ...hello.cameras.map(c => [c.id, c.name])];
  $('#view').append(...choices.map(([id, text]) => {
    const button = el('button', { onclick: () => showOnly(id) }, text);
    button.dataset.view = id;
    return button;
  }));
  showOnly('all');
  select(hello.cameras[0]?.id);
}

const source = new EventSource('/api/events');
source.addEventListener('hello', event => {
  $('#connection').textContent = '';
  const hello = JSON.parse(event.data);
  if (!views.size) return build(hello);
  for (const camera of hello.cameras) {
    views.get(camera.id)?.update(camera);
    views.get(camera.id)?.setPresets(camera.presets);
  }
});
source.addEventListener('state', event => {
  const state = JSON.parse(event.data);
  views.get(state.id)?.update(state);
});
source.addEventListener('presets', event => {
  const { id, presets } = JSON.parse(event.data);
  views.get(id)?.setPresets(presets);
});
source.onerror = () => { $('#connection').textContent = 'Connection to the server lost. Reconnecting…'; };

// --- keyboard ---
const held = new Set();
const keyMoves = {
  ArrowLeft: v => ({ pan: -v.pan }), ArrowRight: v => ({ pan: v.pan }),
  ArrowUp: v => ({ tilt: Math.min(20, v.pan) }), ArrowDown: v => ({ tilt: -Math.min(20, v.pan) }),
  '+': v => ({ zoom: v.zoom }), '=': v => ({ zoom: v.zoom }), '-': v => ({ zoom: -v.zoom }),
  '.': v => ({ focus: Math.max(1, v.zoom - 1) }), ',': v => ({ focus: -Math.max(1, v.zoom - 1) }),
};
function applyKeys() {
  const view = views.get(selected);
  if (!view) return;
  const speeds = { ...SPEEDS[view.speed], pan: Math.ceil(SPEEDS[view.speed].pan * 0.6) };
  view.move(Object.assign({ pan: 0, tilt: 0, zoom: 0, focus: 0 }, ...[...held].map(key => keyMoves[key](speeds))));
}
addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey || document.querySelector('dialog[open]')) return;
  if (event.target.matches('input')) return;
  const view = views.get(selected);
  if (!view) return;
  if (event.key in keyMoves) {
    event.preventDefault();
    if (!event.repeat) { held.add(event.key); applyKeys(); }
  } else if (event.key === ' ' && !event.target.matches('button')) {
    event.preventDefault();
    stopAll();
  } else if (event.repeat) {
    return;
  } else if (/^[1-9]$/.test(event.key)) {
    const preset = view.presets[event.key - 1];
    if (preset) view.recall(preset);
  } else if (event.key.toLowerCase() === 'f') {
    view.toggleAssist('peaking');
  } else if (event.key.toLowerCase() === 'z') {
    view.toggleAssist('zebra');
  } else if (event.key.toLowerCase() === 'c') {
    const visible = [...views.values()].filter(v => !v.node.hidden).map(v => v.id);
    select(visible[(visible.indexOf(selected) + 1) % visible.length]);
  }
});
addEventListener('keyup', event => { if (held.delete(event.key)) applyKeys(); });
const letGo = () => { held.clear(); haltAll(); };
addEventListener('blur', letGo);
document.addEventListener('visibilitychange', () => { if (document.hidden) letGo(); });
