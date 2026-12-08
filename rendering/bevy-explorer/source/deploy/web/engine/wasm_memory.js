// The memory the engine module imports, read from the head of its binary.
//
// The module is linked with --import-memory and no --initial-memory (.cargo/config.toml), so the
// minimum it declares is whatever its static data and stack come to in that build. A page that
// makes the shared memory smaller than that fails the instantiation with a LinkError, and the
// compiled WebAssembly.Module does not say what the minimum is: only the binary does.

const MAGIC = [0x00, 0x61, 0x73, 0x6d];
const IMPORT_SECTION = 2;
const END = Symbol("end of bytes");

/**
 * The minimum, in 64 KiB pages, of the first memory `bytes` imports.
 * @param {Uint8Array} bytes - the start of a WebAssembly binary, whole or cut short
 * @returns {number|null|undefined} the pages; null when these bytes import no memory (or are no
 *   module this reads); undefined when the answer lies past the bytes given
 */
export function memoryImportPages(bytes) {
  let at = 0;
  const byte = () => {
    if (at >= bytes.length) throw END;
    return bytes[at++];
  };
  // unsigned LEB128, by multiplication: a 64-bit limit must not wrap as `<<` would make it
  const number = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const next = byte();
      value += (next & 0x7f) * scale;
      if (!(next & 0x80)) return value;
    }
  };
  const skip = (count) => {
    if (at + count > bytes.length) throw END;
    at += count;
  };
  const limits = () => {
    const flags = number();
    const minimum = number();
    if (flags & 1) number();
    return minimum;
  };

  try {
    for (const expected of MAGIC) if (byte() !== expected) return null;
    skip(4); // version
    for (;;) {
      const id = byte();
      const size = number();
      // sections come in the order of their ids, custom ones (0) anywhere among them
      if (id > IMPORT_SECTION) return null;
      if (id !== IMPORT_SECTION) {
        skip(size);
        continue;
      }
      for (let left = number(); left > 0; left--) {
        skip(number()); // module name
        skip(number()); // field name
        const kind = byte();
        if (kind === 0) number(); // function: its type
        else if (kind === 1) {
          // table: its element type (a typed reference names a heap type), then its limits
          const reference = byte();
          if (reference === 0x63 || reference === 0x64) number();
          limits();
        } else if (kind === 2) return limits();
        else if (kind === 3) skip(2); // global: its type and mutability
        else if (kind === 4) {
          skip(1); // tag: its attribute, then its type
          number();
        } else return null;
      }
      return null;
    }
  } catch (e) {
    if (e === END) return undefined;
    throw e;
  }
}

/**
 * Reads the same from a binary arriving in chunks, keeping only its head: the import section
 * sits in the first kilobytes of the engine module, after its types.
 * @param {number} limit - bytes kept before giving up
 * @returns {{ push(chunk: Uint8Array): void, end(): void, readonly done: boolean,
 *   readonly pages: number|null }} `pages` is the minimum once `done`, or null when there is none
 */
export function memoryImportScanner(limit = 1 << 20) {
  let head = new Uint8Array(0);
  let length = 0;
  let pages;
  return {
    push(chunk) {
      if (pages !== undefined) return;
      const taken = chunk.subarray(0, limit - length);
      if (length + taken.length > head.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(2 * head.length, length + taken.length)));
        grown.set(head.subarray(0, length));
        head = grown;
      }
      head.set(taken, length);
      length += taken.length;
      pages = memoryImportPages(head.subarray(0, length));
      if (pages === undefined && length >= limit) pages = null;
      if (pages !== undefined) head = null;
    },
    end() {
      if (pages === undefined) pages = null;
      head = null;
    },
    get done() {
      return pages !== undefined;
    },
    get pages() {
      return pages ?? null;
    },
  };
}
