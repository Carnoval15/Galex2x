// Adobe Connect recording format: parse the package timeline.
// Ported from the Galex2x desktop tool (same university format).

function val(e) {
  const kids = [...e.children];
  if (!kids.length) {
    const value = e.textContent || '';
    return e.tagName === 'theName' && /\.pdf$/i.test(value) ? value : value.trim();
  }
  if (e.tagName === 'Array') return kids.map(val);
  const d = {};
  for (const c of kids) {
    const v = val(c);
    if (c.tagName in d) {
      if (!Array.isArray(d[c.tagName])) d[c.tagName] = [d[c.tagName]];
      d[c.tagName].push(v);
    } else d[c.tagName] = v;
  }
  return d;
}

function* events(xmlText) {
  if (!xmlText) return;
  const root = new DOMParser().parseFromString(xmlText, 'text/xml');
  for (const msg of root.getElementsByTagName('Message')) {
    const kids = [...msg.children];
    if (kids.length < 4 || kids[1].tagName !== 'Object') continue;
    const hdr = val(kids[1]);
    const t = hdr && typeof hdr === 'object' ? Number(hdr.time || 0) : 0;
    if (!Number.isFinite(t)) continue;
    const ev = kids[2].tagName === 'String' ? kids[2].textContent : null;
    const arr = val(kids[3]);
    yield [t, ev, Array.isArray(arr) ? arr : []];
  }
}

// Duration of an FLV file from its last tag timestamp (seconds).
export function scanFlv(bytes, cursor = { offset: 13, duration: 0 }) {
  if (bytes.length < 13 || bytes[0] !== 0x46) return cursor;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = cursor.offset;
  while (off + 11 <= bytes.length) {
    const size = (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3];
    if (off + 15 + size > bytes.length) break;
    const ts =
      ((bytes[off + 7] << 24) | (bytes[off + 4] << 16) | (bytes[off + 5] << 8) | bytes[off + 6]) >>>
      0;
    cursor.duration = Math.max(cursor.duration, ts / 1000);
    off += 15 + size;
  }
  cursor.offset = off;
  return cursor;
}

export function flvDuration(bytes) {
  return scanFlv(bytes).duration;
}

// files: Map name -> Uint8Array (the unzipped recording package)
export function parseRecording(files, media = null) {
  // Some exports wrap the recording files in a single directory.
  const index = [...files.keys()].find((name) => /(^|\/)indexstream\.xml$/i.test(name));
  if (index) {
    const prefix = index.slice(0, -'indexstream.xml'.length);
    files = new Map(
      [...files]
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, data]) => [name.slice(prefix.length), data]),
    );
  }
  const text = (name) => {
    const b = files.get(name);
    return b ? new TextDecoder().decode(b) : null;
  };
  const info = { duration: 0, audio: [], screenshare: [], docs: {}, wb: new Set(), timeline: [] };

  const idx = text('indexstream.xml');
  if (idx) {
    const root = new DOMParser().parseFromString(idx, 'text/xml');
    for (const msg of root.getElementsByTagName('Message')) {
      const metadata = msg.textContent.includes('onMetaData');
      if (metadata && !info.duration)
        info.duration = Number(msg.querySelector('Array > Number')?.textContent) || 0;
      for (const object of msg.getElementsByTagName('Object')) {
        const fields = Object.fromEntries(
          [...object.children].map((child) => [child.tagName, child.textContent.trim()]),
        );
        if (metadata && !info.duration && Number(fields.duration) > 0)
          info.duration = Number(fields.duration);
        if (!fields.streamName || !fields.startTime) continue;
        const start = Number(fields.startTime) / 1000;
        if (!Number.isFinite(start) || start < 0) continue;
        const name = fields.streamName.replace(/^\//, '').replace(/\.flv$/i, '');
        const bytes = files.get(name + '.flv');
        const entry = media?.get(name + '.flv');
        if (!bytes && !entry) continue;
        const seg = {
          name: name + '.flv',
          start,
          dur: bytes ? flvDuration(bytes) : 0,
          bytes,
          entry,
        };
        if (entry && msg.children[2]?.textContent === 'streamRemoved') {
          const end = Number(msg.children[1]?.querySelector('time')?.textContent) / 1000;
          if (end > start) seg.dur = end - start;
        }
        const list = /^(cameraVoip|voip|audio)/i.test(name)
          ? info.audio
          : /^screenshare/i.test(name)
            ? info.screenshare
            : null;
        if (!list) continue;
        const existing = list.find((a) => a.name === seg.name);
        if (!existing) list.push(seg);
        else if (seg.dur) existing.dur = seg.dur;
      }
    }
  }
  if (media) {
    for (const segment of [...info.audio, ...info.screenshare])
      if (!segment.dur) segment.dur = Math.max(0, info.duration - segment.start);
  }
  info.audio.sort((a, b) => a.start - b.start);
  info.screenshare.sort((a, b) => a.start - b.start);
  for (const a of info.audio) info.duration = Math.max(info.duration, a.start + a.dur);

  const main = [...events(text('mainstream.xml'))];
  for (const [, ev, arr] of main) {
    if (ev !== 'setContentSo') continue;
    for (const ch of arr) {
      if (!ch || typeof ch !== 'object' || !ch.newValue || typeof ch.newValue !== 'object')
        continue;
      const nv = ch.newValue,
        ct = nv.ctID;
      if (!ct) continue;
      if (nv.documentDescriptor) {
        const d = info.docs[ct] || (info.docs[ct] = { ct });
        for (const [k, v] of Object.entries(nv.documentDescriptor)) if (v && !d[k]) d[k] = v;
      } else if (nv.shareType === 'wb') info.wb.add(ct);
    }
  }
  const pdfFiles = [...files.keys()].filter((name) => /\.pdf$/i.test(name));
  for (const d of Object.values(info.docs)) {
    const m = (d.theUrl || d.playbackFileName || '').match(/\/_a\d+\/([^/]+)\//);
    d.slug = m ? m[1] : null;
    // direct presenter page, derived from theUrl (/_a7/<slug>/default/viewer.swf)
    const source = d.theUrl || d.playbackFileName || '';
    const paths = [d.theUrl, d.playbackFileName, d.downloadUrl, d.sourceUrl].filter(
      (path) => typeof path === 'string' && /\.pdf(?:[?#]|$)/i.test(path),
    );
    d.pdf = paths.length > 0 || /\.pdf$/i.test(d.theName) || /pdf/i.test(d.mimeType || '');
    if (d.pdf) {
      const file =
        pdfFiles.find((name) => name.split('/').pop() === d.theName) ||
        (pdfFiles.length === 1 ? pdfFiles[0] : null);
      d.pdfBytes = files.get(file);
      d.pdfPaths = paths;
      const location = d.contentOutputPath || d.playbackContentOutputPath || source;
      const root = location.match(
        /^(?:https?:\/\/[^/]+)?(\/(?:_a\d+\/)?[^/]+)\/(?:default|output|source)\//i,
      );
      d.pdfRoot = root?.[1] || (d.slug ? '/' + d.slug : null);
    }
    // Connect can record a separate copy of the presentation for playback.
    d.presenterPaths = [];
    if (!d.pdf) {
      for (const value of [source, d.playbackFileName]) {
        if (!value?.includes('/default/')) continue;
        const path = new URL(value, 'https://localhost/').pathname.replace(
          /\/default\/.*$/,
          '/output/index.htm',
        );
        if (!d.presenterPaths.includes(path)) d.presenterPaths.push(path);
      }
    }
    d.presenterPath = d.presenterPaths[0] || null;
    d.name = d.theName || 'اسلایدها';
  }

  const content = [...files.keys()].filter((n) => /^ftcontent.*\.xml$/i.test(n)).sort();
  for (const name of content)
    for (const [t, ev, arr] of events(text(name))) info.timeline.push([t / 1000, ev, arr]);
  if (!info.timeline.some(([, ev]) => /setPptLoaderSo|pdf/i.test(ev))) {
    for (const [t, ev, arr] of main)
      if (/setPptLoaderSo|pdf/i.test(ev) || (ev === 'setContentSo' && !content.length))
        info.timeline.push([t / 1000, ev, arr]);
  }
  info.timeline.sort((a, b) => a[0] - b[0]);
  if (!info.duration && info.timeline.length)
    info.duration = info.timeline[info.timeline.length - 1][0];
  return info;
}

// Visual state snapshots: [{t, ct, slide, page, shapes: Map key-> {id:shape}}]
// shapes are keyed by `${ctx}|${page}` where ctx is the document ctID for
// overlay drawings, or `wb${ct}` for a standalone whiteboard.
export function buildSnapshots(info) {
  const state = { ct: null, slide: 0, page: 0, animMs: 0, animPlaying: null, shapes: new Map() };
  const clone = () => ({
    ct: state.ct,
    slide: state.slide,
    page: state.page,
    animMs: state.animMs,
    animPlaying: state.animPlaying,
    shapes: new Map([...state.shapes].map(([k, v]) => [k, { ...v }])),
  });
  const docs = Object.keys(info.docs);
  if (docs.length === 1 && !info.wb?.size) state.ct = docs[0];
  const snaps = [{ t: 0, ...clone() }];
  for (const [t, ev, arr] of info.timeline) {
    let changed = false;
    for (const ch of arr) {
      if (!ch || typeof ch !== 'object') continue;
      const { name, newValue: nv } = ch;
      if (
        ev === 'setContentSo' &&
        name === 'ctID' &&
        !['-1', '-2', '', null, undefined].includes(nv)
      ) {
        if (state.ct !== nv) {
          state.ct = nv;
          state.slide = 0;
          state.animMs = 0;
          state.animPlaying = null;
          changed = true;
        }
      } else if (ev === 'setPdfContentSo' && name === 'memento') {
        const page = String(nv).match(/(?:^|\|)tPgNum-(\d+)/);
        if (page && state.slide !== Number(page[1])) {
          state.slide = Number(page[1]);
          changed = true;
        }
      } else if (
        (ev === 'setPptLoaderSo' && name === 'slideIndex') ||
        ((info.docs[state.ct]?.pdf || /pdf/i.test(ev)) &&
          /^(slideIndex|pageIndex|currentPageIndex|pageNumber|currentPage|page)$/i.test(name))
      ) {
        const v = Number(nv) - (/^(pageNumber|currentPage|page)$/i.test(name) ? 1 : 0);
        if (Number.isInteger(v) && v >= 0 && state.slide !== v) {
          state.slide = v;
          state.animMs = 0;
          state.animPlaying = null;
          changed = true;
        }
      } else if (ev === 'setPptLoaderSo' && name === 'animationState') {
        // "<playing>_<deck clock ms>": the professor's exact position in
        // the deck, recorded at every click/build
        const [flag, clock] = String(nv).split('_');
        const ms = parseFloat(clock);
        const playing = /^(0|false)$/i.test(flag) ? false : /^(1|true)$/i.test(flag) ? true : null;
        if (Number.isFinite(ms) && (state.animMs !== ms || state.animPlaying !== playing)) {
          state.animMs = ms;
          state.animPlaying = playing;
          changed = true;
        }
      } else if (ev === 'setWBSo' && name === 'currentPage') {
        const v = parseInt(nv);
        if (!isNaN(v) && state.page !== v) {
          state.page = v;
          changed = true;
        }
      } else if (ev && ev.startsWith('set_WB_So_')) {
        const p = ev.split('_').pop();
        const page = /^\d+$/.test(p) ? parseInt(p) : state.page;
        const ctx = state.ct in info.docs ? state.ct : `wb${state.ct}`;
        const key = `${ctx}|${page}`;
        if (!state.shapes.has(key)) state.shapes.set(key, {});
        const book = state.shapes.get(key);
        if (nv && typeof nv === 'object' && nv.type) {
          book[name] = nv;
          changed = true;
        } else if (name in book) {
          delete book[name];
          changed = true;
        }
      }
    }
    if (changed && t <= info.duration) {
      if (snaps[snaps.length - 1].t === t) snaps.pop();
      snaps.push({ t, ...clone() });
    }
  }
  // Only simultaneous events share a state. A later click must never
  // inherit the timestamp of an earlier drawing or animation.
  return snaps;
}

export function stateAt(snaps, t) {
  let lo = 0,
    hi = snaps.length - 1,
    ans = snaps[0];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (snaps[mid].t <= t) {
      ans = snaps[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

// Intervals of the original timeline to keep (long breaks cut when trim).
export function keepIntervals(info, trim) {
  if (!trim || !info.audio.length) return [[0, info.duration]];
  const iv = [];
  for (const a of info.audio) {
    const s = a.start,
      e = Math.min(a.start + a.dur, info.duration);
    if (iv.length && s - iv[iv.length - 1][1] < 45)
      iv[iv.length - 1][1] = Math.max(iv[iv.length - 1][1], e);
    else iv.push([s, e]);
  }
  return iv;
}

// trimmed time -> original time
export function trimToOrig(iv, tt) {
  let acc = 0;
  for (const [s, e] of iv) {
    if (tt < acc + (e - s)) return Math.min(e, s + (tt - acc));
    acc += e - s;
  }
  return iv.length ? iv[iv.length - 1][1] : tt;
}

// original time -> trimmed time (clamped into the nearest kept interval)
export function origToTrim(iv, t) {
  let acc = 0;
  for (const [s, e] of iv) {
    if (t < s) return acc;
    if (t <= e) return acc + (t - s);
    acc += e - s;
  }
  return acc;
}

export const trimmedDuration = (iv) => iv.reduce((a, [s, e]) => a + (e - s), 0);

// Draw whiteboard shapes (800x600 coordinate space) onto a canvas context
// already scaled so that 800x600 maps to the stage.
export function drawShapes(ctx, shapes) {
  const list = Object.values(shapes || {}).sort(
    (a, b) => parseFloat(a.z || 0) - parseFloat(b.z || 0),
  );
  for (const sh of list) {
    try {
      const x = parseFloat(sh.x || 0),
        y = parseFloat(sh.y || 0);
      const w = parseFloat(sh.width || 0),
        h = parseFloat(sh.height || 0);
      const col = parseInt(parseFloat(sh.strokeCol || 0));
      ctx.strokeStyle =
        ctx.fillStyle = `rgb(${(col >> 16) & 255},${(col >> 8) & 255},${col & 255})`;
      ctx.lineWidth = Math.max(2, parseFloat(sh.strokeWeight || 2));
      ctx.lineCap = ctx.lineJoin = 'round';
      const type = sh.type || 'pencil';
      let objs = sh.pts && typeof sh.pts === 'object' ? sh.pts.Object : null;
      if (objs && !Array.isArray(objs)) objs = [objs];
      if (type === 'pencil' && objs) {
        const pts = objs
          .filter((o) => o && typeof o === 'object' && 'x' in o)
          .map((o) => [x + parseFloat(o.x) * w, y + parseFloat(o.y) * h]);
        if (pts.length > 1) {
          ctx.beginPath();
          ctx.moveTo(pts[0][0], pts[0][1]);
          for (const p of pts.slice(1)) ctx.lineTo(p[0], p[1]);
          ctx.stroke();
        } else if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(pts[0][0], pts[0][1], ctx.lineWidth / 2, 0, 7);
          ctx.fill();
        }
      } else if (type === 'rectangle' || type === 'rect') {
        ctx.strokeRect(x, y, w, h);
      } else if (type === 'ellipse' || type === 'oval' || type === 'circle') {
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, 7);
        ctx.stroke();
      } else if (type === 'line') {
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + w, y + h);
        ctx.stroke();
      } else if (sh.htmlText) {
        const txt = sh.htmlText.replace(/<[^>]+>/g, '');
        ctx.font = '20px sans-serif';
        ctx.fillText(txt.slice(0, 60), x, y + 20);
      }
    } catch (e) {
      /* one bad shape should not break playback */
    }
  }
}
