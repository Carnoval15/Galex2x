// Audio preparation worker: decodes the professor's Nellymoser FLV audio
// segments to small Opus chunks with ffmpeg.wasm, ahead of playback.
// Messages in:  {type:'init', files:[{name, bytes}]}  (segment FLVs, cached)
//               {type:'chunk', id, parts:[{file, ss, t, delay}], len}
// Messages out: {type:'ready'} | {type:'chunk', id, bytes} | {type:'error', id, message}
importScripts('ffmpeg-core.js');

let core = null;
const queue = [];
let busy = false;

async function init(files) {
  core = await createFFmpegCore({
    locateFile: (path) => (path.endsWith('.wasm') ? 'ffmpeg-core.wasm' : path),
  });
  for (const f of files) core.FS.writeFile(f.name, new Uint8Array(f.bytes));
  postMessage({ type: 'ready' });
  pump();
}

function makeChunk(job) {
  const args = [];
  const filters = [];
  const labels = [];
  job.parts.forEach((p, i) => {
    args.push('-ss', String(Math.max(0, p.ss)), '-t', String(p.t), '-i', p.file);
    filters.push(
      `[${i}:a]aresample=24000,adelay=${Math.round(p.delay * 1000)}|${Math.round(p.delay * 1000)}[a${i}]`,
    );
    labels.push(`[a${i}]`);
  });
  if (!job.parts.length) {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono');
    filters.push('[0:a]anull[aout]');
  } else {
    filters.push(
      labels.join('') + `amix=inputs=${labels.length}:normalize=0,alimiter=limit=0.95,apad[aout]`,
    );
  }
  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[aout]',
    '-t',
    String(job.len),
    '-ac',
    '1',
    '-ar',
    '24000',
    '-c:a',
    'libopus',
    '-b:a',
    '32k',
    'chunk.ogg',
  );
  const rc = core.exec(...args);
  if (rc !== 0) throw new Error('ffmpeg rc=' + rc);
  const out = core.FS.readFile('chunk.ogg');
  try {
    core.FS.unlink('chunk.ogg');
  } catch (e) {}
  return out;
}

// Screenshare: extract frames at 4fps. The professor's screen is mostly
// static (code, slides), so frames stay smooth where it matters and the
// decode is far cheaper than transcoding video in wasm.
function makeFrames(job) {
  const frames = [];
  for (const p of job.parts) {
    const rc = core.exec(
      '-ss',
      String(Math.max(0, p.ss)),
      '-t',
      String(p.t),
      '-i',
      p.file,
      '-threads',
      '1',
      '-vf',
      'fps=4,scale=1152:-2',
      '-q:v',
      '6',
      'f_%04d.jpg',
    );
    if (rc !== 0) continue;
    const names = core.FS.readdir('.')
      .filter((n) => /^f_\d+\.jpg$/.test(n))
      .sort();
    names.forEach((name, i) => {
      const bytes = core.FS.readFile(name);
      frames.push({ t: p.delay + i / 4, bytes: bytes.buffer });
      try {
        core.FS.unlink(name);
      } catch (e) {}
    });
  }
  frames.sort((a, b) => a.t - b.t);
  return frames;
}

async function pump() {
  if (busy || !core) return;
  const job = queue.shift();
  if (!job) return;
  busy = true;
  try {
    if (job.type === 'frames') {
      const frames = makeFrames(job);
      postMessage(
        { type: 'frames', id: job.id, gen: job.gen, frames },
        frames.map((f) => f.bytes),
      );
    } else {
      const bytes = makeChunk(job);
      postMessage({ type: 'chunk', id: job.id, gen: job.gen, bytes: bytes.buffer }, [bytes.buffer]);
    }
  } catch (e) {
    postMessage({ type: 'error', id: job.id, message: String((e && e.message) || e) });
  }
  busy = false;
  // yield so a pending 'prioritize' message is handled before the next job
  setTimeout(pump, 0);
}

onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init')
    init(m.files).catch((err) =>
      postMessage({ type: 'error', id: -1, message: String((err && err.message) || err) }),
    );
  else if (m.type === 'append') {
    const fd = core.FS.open(m.name, 'a');
    try {
      core.FS.write(fd, m.bytes, 0, m.bytes.length);
    } finally {
      core.FS.close(fd);
    }
  } else if (m.type === 'chunk' || m.type === 'frames') {
    queue.push(m);
    pump();
  } else if (m.type === 'prioritize') {
    // move the named chunk to the front of the queue
    const i = queue.findIndex((j) => j.id === m.id);
    if (i > 0) queue.unshift(queue.splice(i, 1)[0]);
  }
};
