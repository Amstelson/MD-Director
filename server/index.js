import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Camera, describeSettings } from './camera.js';
import { PresetStore } from './presets.js';
import { startVideo } from './video.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(root, 'data'));
const port = Number(process.env.PORT ?? 8420);
const publicDir = path.join(root, 'public');

async function loadConfig() {
  const file = path.join(dataDir, 'cameras.json');
  let cameras;
  try {
    cameras = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    console.error(`Cannot read ${file}: ${error.message}\nCopy config/cameras.example.json there and fill in your cameras.`);
    process.exit(1);
  }
  const ids = new Set(cameras.map(c => c.id));
  if (ids.size !== cameras.length || cameras.some(c => !/^[a-z0-9-]+$/.test(c.id ?? '') || !c.host)) {
    console.error(`${file}: every camera needs a "host" and its own "id" (a-z, 0-9, -).`);
    process.exit(1);
  }
  return cameras;
}

const config = await loadConfig();
const presets = new PresetStore(dataDir);
await presets.load();
const video = startVideo(config);
const cameras = new Map(config.map(c => [c.id, new Camera(c)]));

// --- live updates (server-sent events) ---
const listeners = new Set();
const publish = (event, data) => {
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of listeners) res.write(message);
};
const publicPresets = id => presets.list(id).map(p => ({
  id: p.id, name: p.name, thumb: p.thumb ?? null, hasImage: !!p.shot.image,
  pan: p.shot.pan, tilt: p.shot.tilt, zoom: p.shot.zoom,
}));
const publishPresets = id => publish('presets', { id, presets: publicPresets(id) });

for (const camera of cameras.values()) {
  camera.on('change', () => publish('state', camera.state));
  camera.start();
}
const updateWatched = () => { for (const c of cameras.values()) c.watched = listeners.size > 0; };
setInterval(() => { for (const res of listeners) res.write(': ping\n\n'); }, 15000).unref();

function events(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  listeners.add(res);
  updateWatched();
  const hello = {
    settings: describeSettings(),
    cameras: [...cameras.values()].map(c => ({ ...c.state, presets: publicPresets(c.id) })),
  };
  res.write(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`);
  res.on('close', () => { listeners.delete(res); updateWatched(); });
}

// --- requests ---
const fail = (status, message) => Object.assign(new Error(message), { status });

async function readBody(req, limit = 1_000_000) {
  // Requiring JSON stops other websites from posting commands through a visitor's browser.
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw fail(415, 'JSON expected');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail(413, 'Request too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    throw fail(400, 'Invalid JSON');
  }
}

async function cameraAction(camera, action, body) {
  const id = camera.id;
  const background = promise => promise.catch(error => console.error(`${camera.name}: ${error.message}`));
  switch (action) {
    case 'jog': return camera.jog(body);
    case 'stop': return camera.stop();
    case 'focus-mode': return camera.setFocusMode(body.mode === 'auto' ? 'auto' : 'manual');
    case 'focus-once': background(camera.focusOnce()); return;
    case 'set': return camera.set(body.setting, body.value);
    case 'webrtc': return video.answer(id, body.sdp);
    case 'preset-add': {
      const shot = await camera.capture({ includeImage: !!body.includeImage });
      await presets.add(id, { name: body.name, shot, thumbnail: body.thumbnail });
      return publishPresets(id);
    }
    case 'preset-update': { // replace the view with the current one
      const old = presets.get(id, body.preset);
      const shot = await camera.capture({ includeImage: !!old.shot.image });
      await presets.update(id, body.preset, { shot, thumbnail: body.thumbnail });
      return publishPresets(id);
    }
    case 'preset-rename':
      await presets.update(id, body.preset, { name: body.name });
      return publishPresets(id);
    case 'preset-move':
      await presets.move(id, body.preset, Number(body.step) || 0);
      return publishPresets(id);
    case 'preset-delete':
      await presets.remove(id, body.preset);
      return publishPresets(id);
    case 'preset-recall': {
      const preset = presets.get(id, body.preset);
      if (!camera.visca.connected) throw fail(503, 'Camera is offline');
      background(camera.goTo(preset.shot, body.speed));
      return;
    }
    case 'stored-recall': { // a preset saved inside the camera itself
      const number = Number(body.number);
      if (!Number.isInteger(number) || number < 0 || number > 254) throw fail(400, 'Use a number from 0 to 254');
      return camera.recallStored(number);
    }
    default: throw fail(404, 'Unknown action');
  }
}

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET') {
    if (url.pathname === '/api/events') return events(req, res);
    if (url.pathname === '/api/health') return void res.end('ok');
    const thumb = /^\/thumbnails\/([0-9a-f-]{36})\.jpg$/.exec(url.pathname);
    const file = thumb
      ? presets.thumbPath(thumb[1])
      : path.join(publicDir, path.normalize(url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (!thumb && !file.startsWith(publicDir + path.sep)) throw fail(404, 'Not found');
    const content = await fs.readFile(file).catch(() => { throw fail(404, 'Not found'); });
    res.writeHead(200, {
      'Content-Type': thumb ? 'image/jpeg' : types[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': thumb ? 'max-age=31536000' : 'no-cache',
    });
    return void res.end(content);
  }
  const match = /^\/api\/cameras\/([a-z0-9-]+)\/([a-z-]+)$/.exec(url.pathname);
  if (req.method !== 'POST' || !match) throw fail(404, 'Not found');
  const camera = cameras.get(match[1]);
  if (!camera) throw fail(404, 'Unknown camera');
  const result = await cameraAction(camera, match[2], await readBody(req));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result ?? { ok: true }));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    if (res.headersSent) return res.destroy();
    res.writeHead(error.status ?? 502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: error.message }));
  });
});
server.listen(port, () => console.log(`MD Director: http://localhost:${port}`));

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  // Do not leave a camera moving when the app is stopped mid-jog.
  const moving = [...cameras.values()].filter(c => Object.values(c.jogState).some(Boolean));
  await Promise.race([Promise.allSettled(moving.map(c => c.stop())), new Promise(r => setTimeout(r, 1000))]);
  for (const c of cameras.values()) c.close();
  video.stop();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
