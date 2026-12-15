import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { Camera } from '../server/camera.js';
import { PresetStore } from '../server/presets.js';
import { nibbles, fromNibbles, signed16 } from '../server/visca.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A minimal VISCA camera that arrives at any position at once.
async function fakeCamera() {
  const cam = { received: [], sockets: new Set(), position: [...nibbles(100), ...nibbles(-50)], zoom: nibbles(0), focus: nibbles(0), focusMode: 3, values: {}, ignoreNext: 0 };
  const server = net.createServer(socket => {
    cam.sockets.add(socket);
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      let end;
      while ((end = buffer.indexOf(0xff)) >= 0) {
        const m = buffer.subarray(0, end + 1);
        buffer = buffer.subarray(end + 1);
        cam.received.push(m.toString('hex'));
        if (cam.ignoreNext > 0) { cam.ignoreNext--; continue; }
        if (m[1] === 0x09) {
          const reply = m[2] === 6 ? cam.position : m[3] === 0x47 ? cam.zoom : m[3] === 0x48 ? cam.focus
            : m[3] === 0x38 ? [cam.focusMode] : cam.values[m[3]] ?? [0, 0, 0, 0];
          socket.write(Buffer.from([0x90, 0x50, ...reply, 0xff]));
        } else {
          if (m[2] === 6 && m[3] === 2) cam.position = [...m.subarray(6, 14)];
          if (m[2] === 4 && m[3] === 0x47) cam.zoom = [...m.subarray(4, 8)];
          if (m[2] === 4 && m[3] === 0x48) cam.focus = [...m.subarray(4, 8)];
          if (m[2] === 4 && m[3] === 0x38) cam.focusMode = m[4];
          socket.write(Buffer.from([0x90, 0x41, 0xff, 0x90, 0x51, 0xff]));
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cam.port = server.address().port;
  cam.close = () => { cam.sockets.forEach(s => s.destroy()); server.close(); };
  return cam;
}

async function connect(t) {
  const fake = await fakeCamera();
  const camera = new Camera({ id: 'cam', name: 'Test', host: '127.0.0.1', port: fake.port });
  t.after(() => { camera.close(); fake.close(); });
  const ready = new Promise(resolve => camera.visca.once('connected', resolve));
  camera.start();
  await ready;
  await camera.refresh();
  fake.received.length = 0;
  return { fake, camera };
}

const STOP = '8101060101010303ff';

test('numbers survive the VISCA format, including negative positions', () => {
  for (const n of [0, 966, -288, 32767, -32768]) {
    assert.equal(signed16(fromNibbles(Buffer.from([0, 0, ...nibbles(n)]))), n);
  }
});

test('a move without further heartbeats stops by itself', async t => {
  const { fake, camera } = await connect(t);
  await camera.jog({ pan: 6, client: 'a', seq: 1 });
  assert.ok(fake.received.includes('8101060106010203ff'));
  assert.ok(!fake.received.includes(STOP));
  await sleep(1000);
  assert.ok(fake.received.includes(STOP));
});

test('an old move arriving after the stop is ignored', async t => {
  const { fake, camera } = await connect(t);
  await camera.jog({ pan: 6, client: 'a', seq: 1 });
  await camera.jog({ client: 'a', seq: 3 });
  fake.received.length = 0;
  await camera.jog({ pan: 6, client: 'a', seq: 2 });
  assert.deepEqual(fake.received, []);
});

test('a message the camera ignores is sent again without dropping the connection', async t => {
  const { fake, camera } = await connect(t);
  fake.ignoreNext = 1;
  await camera.set('iris', 5);
  assert.equal(fake.received.filter(m => m === '8101044b00000005ff').length, 2);
  assert.ok(camera.visca.connected);
});

test('a camera that dropped out is stopped as soon as it is back', async t => {
  const { fake, camera } = await connect(t);
  await camera.jog({ pan: 6, client: 'a', seq: 1 });
  const back = new Promise(resolve => camera.visca.once('connected', resolve));
  fake.sockets.forEach(s => s.destroy());
  fake.received.length = 0;
  await back;
  await sleep(100);
  assert.ok(fake.received.includes(STOP));
});

test('a captured view is restored by goTo', async t => {
  const { fake, camera } = await connect(t);
  const shot = await camera.capture({ includeImage: false });
  fake.position = [...nibbles(900), ...nibbles(400)];
  fake.zoom = nibbles(5000);
  fake.focus = nibbles(700);
  assert.equal(await camera.goTo(shot), true);
  const p = await camera.readPosition();
  assert.deepEqual(p, { pan: 100, tilt: -50, zoom: 0, focus: 0 });
});

test('settings outside the allowed range are refused', async t => {
  const { fake, camera } = await connect(t);
  for (const [id, value] of [['iris', 13], ['iris', 'x'], ['exposureMode', 7], ['constructor', 1]]) {
    await assert.rejects(camera.set(id, value));
  }
  assert.deepEqual(fake.received, []);
});

test('presets are kept on disk, and an unreadable file is never overwritten', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'md-director-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const store = new PresetStore(dir);
  await store.load();
  const a = await store.add('cam', { name: ' Stage ', shot: { pan: 1 } });
  await store.add('cam', { name: 'Podium', shot: { pan: 2 } });
  await store.move('cam', a.id, 1);
  const again = new PresetStore(dir);
  await again.load();
  assert.deepEqual(again.list('cam').map(p => p.name), ['Podium', 'Stage']);
  await again.remove('cam', a.id);
  assert.equal(again.list('cam').length, 1);
  await fs.writeFile(path.join(dir, 'presets.json'), '{broken');
  await assert.rejects(new PresetStore(dir).load());
});
