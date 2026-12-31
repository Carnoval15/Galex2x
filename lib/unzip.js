// ZIP reader for stored and deflated files. The directory at the end
// identifies the compressed byte ranges without reading the media first.
function directory(buffer, base = 0) {
  const dv = new DataView(buffer);
  let end = buffer.byteLength - 22;
  while (end >= 0 && dv.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('فایل zip معتبر نیست');
  const count = dv.getUint16(end + 10, true);
  let off = dv.getUint32(end + 16, true) - base;
  const entries = [];
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (off < 0 || dv.getUint32(off, true) !== 0x02014b50)
      throw new Error('فهرست فایل‌های ضبط در دسترس نیست');
    const nameLength = dv.getUint16(off + 28, true);
    const name = decoder.decode(new Uint8Array(buffer, off + 46, nameLength));
    entries.push({
      name,
      method: dv.getUint16(off + 10, true),
      size: dv.getUint32(off + 20, true),
      rawSize: dv.getUint32(off + 24, true),
      offset: dv.getUint32(off + 42, true),
    });
    off += 46 + nameLength + dv.getUint16(off + 30, true) + dv.getUint16(off + 32, true);
  }
  return entries;
}

async function extract(files, entry, buffer, base = 0) {
  if (entry.name.endsWith('/')) return;
  const off = entry.offset - base;
  const dv = new DataView(buffer);
  if (dv.getUint32(off, true) !== 0x04034b50) throw new Error('فایل zip معتبر نیست');
  const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
  const bytes = new Uint8Array(buffer, start, entry.size);
  if (entry.method === 0) files.set(entry.name, bytes.slice());
  else if (entry.method === 8) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    files.set(entry.name, new Uint8Array(await new Response(stream).arrayBuffer()));
  }
}

export async function unzip(buffer) {
  const files = new Map();
  for (const entry of directory(buffer)) await extract(files, entry, buffer);
  return files;
}

async function openRecording(url, light) {
  let total;
  async function range(start, end, signal) {
    const response = await fetch(url, {
      credentials: 'include',
      signal,
      headers: { Range: 'bytes=' + start + '-' + end },
    });
    const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (
      response.status !== 206 ||
      !range ||
      +range[1] !== start ||
      +range[2] !== end ||
      (total && total !== +range[3])
    ) {
      await response.body?.cancel();
      throw new Error('دانلود بخشی از ضبط ممکن نشد. حالت کم‌مصرف رو خاموش کن یا لینک رو بررسی کن.');
    }
    total = +range[3];
    return response.body;
  }
  async function read(start, end, report) {
    const bytes = new Uint8Array(end - start + 1);
    const reader = (await range(start, end)).getReader();
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.length;
      report?.(offset);
    }
    if (offset !== bytes.length) throw new Error('دریافت فایل ناقص بود');
    return bytes.buffer;
  }
  await read(0, 0);
  const base = Math.max(0, total - 65557);
  const entries = directory(await read(base, total - 1), base).sort((a, b) => a.offset - b.offset);
  const ranges = [];
  const media = new Map();
  for (const [i, entry] of entries.entries()) {
    const name = entry.name.split('/').pop();
    const needed =
      /^(?:indexstream|mainstream|ftcontent.*)\.xml$/i.test(name) ||
      /^(?:cameraVoip|voip|audio).*\.flv$/i.test(name) ||
      /\.pdf$/i.test(name);
    entry.end = (entries[i + 1]?.offset ?? total) - 1;
    const isMedia = /^(?:cameraVoip|voip|audio|screenshare).*\.flv$/i.test(name);
    if (isMedia && !light) {
      media.set(name, entry);
      continue;
    }
    if (!needed) continue;
    const end = entry.end;
    const prev = ranges.at(-1);
    if (prev && entry.offset - prev.end < 65536) {
      prev.end = end;
      prev.entries.push(entry);
    } else ranges.push({ start: entry.offset, end, entries: [entry] });
  }
  return { read, range, ranges, media };
}

async function readFiles(archive, onProgress) {
  const { read, ranges } = archive;
  const size = ranges.reduce((sum, r) => sum + r.end - r.start + 1, 0);
  const files = new Map();
  let received = 0;
  async function load(range) {
    let previous = 0;
    const buffer = await read(range.start, range.end, (n) => {
      received += n - previous;
      previous = n;
      onProgress(received, size);
    });
    for (const entry of range.entries) await extract(files, entry, buffer, range.start);
  }
  if (archive.media.size) {
    // Metadata is usually scattered through the archive. Fetch small
    // ranges in parallel, without opening all media streams at once.
    for (let i = 0; i < ranges.length; i += 4) await Promise.all(ranges.slice(i, i + 4).map(load));
  } else {
    for (const range of ranges) await load(range);
  }
  return files;
}

export async function fetchLightRecording(url, onProgress) {
  return readFiles(await openRecording(url, true), onProgress);
}

export async function openStreamRecording(url, onProgress) {
  const archive = await openRecording(url, false);
  const files = await readFiles(archive, onProgress);
  return {
    files,
    media: archive.media,
    open: (entry, signal) => openMember(archive, entry, signal),
  };
}

// Only pull enough of a compressed member to satisfy the current playback
// window. The same inflater continues when the next window is requested.
async function openMember(archive, entry, signal) {
  const body = await archive.range(entry.offset, entry.end, signal);
  let prefix = new Uint8Array();
  let remaining = entry.size;
  const stream = body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        if (prefix) {
          const combined = new Uint8Array(prefix.length + chunk.length);
          combined.set(prefix);
          combined.set(chunk, prefix.length);
          prefix = combined;
          if (prefix.length < 30) return;
          const header = new DataView(prefix.buffer);
          if (header.getUint32(0, true) !== 0x04034b50) throw new Error('سربرگ ضبط معتبر نیست');
          const start = 30 + header.getUint16(26, true) + header.getUint16(28, true);
          if (prefix.length < start) return;
          chunk = prefix.subarray(start);
          prefix = null;
        }
        const count = Math.min(chunk.length, remaining);
        if (count) controller.enqueue(chunk.subarray(0, count));
        remaining -= count;
      },
      flush() {
        if (remaining) throw new Error('دریافت فایل ناقص بود');
      },
    }),
  );
  if (entry.method === 0) return stream.getReader();
  if (entry.method === 8)
    return stream.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  throw new Error('فرمت فشرده‌سازی پشتیبانی نمی‌شه');
}
