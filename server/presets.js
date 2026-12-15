import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const cleanName = name => String(name ?? '').trim().slice(0, 40) || 'Untitled';

// Presets live in one readable JSON file, with a JPEG next to it for each preset.
export class PresetStore {
  constructor(dir) {
    this.file = path.join(dir, 'presets.json');
    this.thumbs = path.join(dir, 'thumbnails');
    this.data = {};
    this.saving = Promise.resolve();
  }

  async load() {
    await fs.mkdir(this.thumbs, { recursive: true });
    try {
      this.data = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      // Never carry on with an unreadable file: the next save would wipe the presets.
      if (error.code !== 'ENOENT') throw new Error(`Cannot read ${this.file}: ${error.message}`);
    }
  }

  #save() {
    const write = async () => {
      const temp = `${this.file}.tmp`;
      await fs.writeFile(temp, JSON.stringify(this.data, null, 2));
      await fs.rename(temp, this.file);
    };
    this.saving = this.saving.then(write, write);
    return this.saving;
  }

  list(cameraId) {
    return this.data[cameraId] ?? [];
  }

  get(cameraId, id) {
    const preset = this.list(cameraId).find(p => p.id === id);
    if (!preset) throw Object.assign(new Error('Preset not found'), { status: 404 });
    return preset;
  }

  thumbPath(id) {
    return path.join(this.thumbs, `${id}.jpg`);
  }

  async #saveThumb(preset, thumbnail) {
    const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(thumbnail ?? '');
    if (!match) return;
    await fs.writeFile(this.thumbPath(preset.id), Buffer.from(match[1], 'base64'));
    preset.thumb = Date.now();
  }

  async add(cameraId, { name, shot, thumbnail }) {
    const preset = { id: randomUUID(), name: cleanName(name), shot };
    await this.#saveThumb(preset, thumbnail);
    (this.data[cameraId] ??= []).push(preset);
    await this.#save();
    return preset;
  }

  async update(cameraId, id, { name, shot, thumbnail }) {
    const preset = this.get(cameraId, id);
    if (name !== undefined) preset.name = cleanName(name);
    if (shot) preset.shot = shot;
    await this.#saveThumb(preset, thumbnail);
    await this.#save();
    return preset;
  }

  async move(cameraId, id, step) {
    const list = this.list(cameraId);
    const from = list.indexOf(this.get(cameraId, id));
    const to = Math.min(list.length - 1, Math.max(0, from + Math.sign(step)));
    list.splice(to, 0, list.splice(from, 1)[0]);
    await this.#save();
  }

  async remove(cameraId, id) {
    const preset = this.get(cameraId, id);
    this.data[cameraId] = this.list(cameraId).filter(p => p !== preset);
    await this.#save();
    await fs.rm(this.thumbPath(id), { force: true });
  }
}
