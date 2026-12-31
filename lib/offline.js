// A small JSON index followed by the original binary files. No account
// credentials or recording URL are needed to reopen the class.
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function classHeader(title, entries, light) {
  return encoder.encode(JSON.stringify({ format: 'Galex1', title, light, entries }));
}

export function classSize(title, sizes, light) {
  const header = classHeader(title, [...sizes], light);
  return 4 + header.length + [...sizes.values()].reduce((total, size) => total + size, 0);
}

export function packClass(title, files, light) {
  const entries = [];
  const parts = [];
  for (const [name, data] of files) {
    const blob = data instanceof Blob ? data : new Blob([data]);
    entries.push([name, blob.size]);
    parts.push(blob);
  }
  const header = classHeader(title, entries, light);
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, header.length, true);
  return new Blob([length.buffer, header, ...parts], { type: 'application/octet-stream' });
}

export async function unpackClass(file) {
  const bad = () => new Error('فایل آفلاین Galex2x معتبر نیست یا ناقصه.');
  if (file.size < 4) throw bad();
  const length = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0, true);
  if (length > 4 * 1024 * 1024 || length + 4 > file.size) throw bad();
  let header;
  try {
    header = JSON.parse(decoder.decode(await file.slice(4, 4 + length).arrayBuffer()));
  } catch {
    throw bad();
  }
  if (
    header?.format !== 'Galex1' ||
    !Array.isArray(header.entries) ||
    typeof header.title !== 'string'
  )
    throw bad();
  let offset = 4 + length;
  const files = new Map();
  for (const entry of header.entries) {
    if (!Array.isArray(entry)) throw bad();
    const [name, size] = entry;
    if (
      typeof name !== 'string' ||
      files.has(name) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + size > file.size
    )
      throw bad();
    files.set(name, new Uint8Array(await file.slice(offset, offset + size).arrayBuffer()));
    offset += size;
  }
  if (offset !== file.size) throw bad();
  return { files, title: header.title, light: !!header.light };
}
