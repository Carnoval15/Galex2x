import { scanFlv } from './connect.js';

// A single reader per FLV. Playback and an optional offline save share it.
export class MediaStreamReader {
  constructor(archive, entry, worker, savedFiles) {
    this.archive = archive;
    this.entry = entry;
    this.worker = worker;
    this.savedFiles = savedFiles;
    this.buffer = new Uint8Array(0);
    this.length = 0;
    this.complete = false;
    this.sent = 0;
    this.pending = Promise.resolve();
  }

  ensure(seconds, signal) {
    const task = this.pending.then(() => this.fill(seconds, signal));
    this.pending = task.catch(() => {});
    return task;
  }

  async fill(seconds, signal) {
    signal?.throwIfAborted();
    if (this.complete) return;
    const cancel = () => {
      this.reader?.cancel().catch(() => {});
      this.reader = null;
    };
    signal?.addEventListener('abort', cancel);
    try {
      await this.readUntil(seconds, signal);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async readUntil(seconds, signal) {
    if (!this.reader) {
      this.reader = await this.archive.open(this.entry, signal);
      if (signal?.aborted) {
        await this.reader.cancel();
        this.reader = null;
        signal.throwIfAborted();
      }
      this.skip = this.length;
    }
    while (!this.cursor || this.cursor.duration < seconds + 0.3) {
      let packet;
      try {
        packet = await this.reader.read();
      } catch (error) {
        this.reader = null;
        throw error;
      }
      signal?.throwIfAborted();
      let { value, done } = packet;
      if (!done && this.skip) {
        const skip = Math.min(this.skip, value.length);
        value = value.subarray(skip);
        this.skip -= skip;
        if (!value.length) continue;
      }
      if (done) {
        if (this.length !== this.entry.rawSize) throw new Error('فایل ضبط ناقصه');
        this.complete = true;
        this.savedFiles.set(this.entry.name, new Blob([this.buffer.subarray(0, this.length)]));
        break;
      }
      if (this.length + value.length > this.entry.rawSize) throw new Error('حجم ضبط نامعتبره');
      if (this.length + value.length > this.buffer.length) {
        const capacity = Math.min(
          this.entry.rawSize,
          Math.max(this.length + value.length, this.buffer.length * 2, 65536),
        );
        const next = new Uint8Array(capacity);
        next.set(this.buffer);
        this.buffer = next;
      }
      this.buffer.set(value, this.length);
      this.length += value.length;
      this.cursor = scanFlv(this.buffer.subarray(0, this.length), this.cursor);
    }
    const end = this.complete ? this.length : this.cursor.offset;
    if (end > this.sent) {
      const bytes = this.buffer.slice(this.sent, end);
      this.worker.postMessage({ type: 'append', name: this.entry.name.split('/').pop(), bytes }, [
        bytes.buffer,
      ]);
      this.sent = end;
    }
    if (this.complete) this.buffer = null;
  }
}
