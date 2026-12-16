// The protobuf writer the generated encoders call. One buffer for the whole bundle: `encode`
// writes a value from offset 0 and copies it out. Each function writes what protobufjs's Writer
// writes for the same call, which is what @dcl/ecs's ts-proto encoders use, so the bytes match.

let buf = new Uint8Array(256)
let view = new DataView(buf.buffer)
let pos = 0

function need(n: number): void {
  if (pos + n > buf.length) {
    const next = new Uint8Array((pos + n) * 2)
    next.set(buf)
    buf = next
    view = new DataView(buf.buffer)
  }
}

/** A varint of an unsigned 32-bit number (protobufjs `uint32`; also a tag). */
export function v(n: number): void {
  n >>>= 0
  need(5)
  while (n > 127) {
    buf[pos++] = (n & 127) | 128
    n >>>= 7
  }
  buf[pos++] = n
}

/** A varint of 64 bits given as two unsigned 32-bit halves. */
function v64(lo: number, hi: number): void {
  need(10)
  while (hi) {
    buf[pos++] = (lo & 127) | 128
    lo = ((lo >>> 7) | (hi << 25)) >>> 0
    hi >>>= 7
  }
  v(lo)
}

/** `int32` and enums: a negative number takes ten bytes, as protobufjs writes it. */
export function i(n: number): void {
  if (n < 0) v64(n >>> 0, 0xffffffff)
  else v(n)
}

/** `sint32` */
export function z(n: number): void {
  v(((n << 1) ^ (n >> 31)) >>> 0)
}

/** `int64`, `uint64` given as a number (ts-proto `forceLong=false`) */
export function l(n: number): void {
  const neg = n < 0
  let lo = Math.abs(n) >>> 0
  let hi = Math.floor(Math.abs(n) / 4294967296) >>> 0
  if (neg) {
    hi = ~hi >>> 0
    lo = ~lo >>> 0
    if (++lo > 4294967295) {
      lo = 0
      hi = (hi + 1) >>> 0
    }
  }
  v64(lo, hi)
}

/** `sint64` given as a number */
export function zl(n: number): void {
  l(n < 0 ? -2 * n - 1 : 2 * n)
}

/** `float` */
export function f(n: number): void {
  need(4)
  view.setFloat32(pos, n, true)
  pos += 4
}

/** `double` */
export function d(n: number): void {
  need(8)
  view.setFloat64(pos, n, true)
  pos += 8
}

/** `fixed32`, `sfixed32` */
export function x32(n: number): void {
  need(4)
  view.setUint32(pos, n >>> 0, true)
  pos += 4
}

/** `fixed64`, `sfixed64` given as a number */
export function x64(n: number): void {
  x32(n)
  x32(Math.floor(n / 4294967296))
}

/** `string`, encoded as protobufjs's utf8 does (a lone surrogate takes three bytes). */
export function s(text: string): void {
  let len = 0
  for (let k = 0; k < text.length; k++) {
    const c = text.charCodeAt(k)
    if (c < 128) len += 1
    else if (c < 2048) len += 2
    else if ((c & 0xfc00) === 0xd800 && (text.charCodeAt(k + 1) & 0xfc00) === 0xdc00) {
      len += 4
      k++
    } else len += 3
  }
  v(len)
  need(len)
  for (let k = 0; k < text.length; k++) {
    let c = text.charCodeAt(k)
    if (c < 128) buf[pos++] = c
    else if (c < 2048) {
      buf[pos++] = (c >> 6) | 192
      buf[pos++] = (c & 63) | 128
    } else if ((c & 0xfc00) === 0xd800 && (text.charCodeAt(k + 1) & 0xfc00) === 0xdc00) {
      c = 0x10000 + ((c & 0x03ff) << 10) + (text.charCodeAt(++k) & 0x03ff)
      buf[pos++] = (c >> 18) | 240
      buf[pos++] = ((c >> 12) & 63) | 128
      buf[pos++] = ((c >> 6) & 63) | 128
      buf[pos++] = (c & 63) | 128
    } else {
      buf[pos++] = (c >> 12) | 224
      buf[pos++] = ((c >> 6) & 63) | 128
      buf[pos++] = (c & 63) | 128
    }
  }
}

/** `bytes` */
export function b(bytes: Uint8Array): void {
  v(bytes.length)
  need(bytes.length)
  buf.set(bytes, pos)
  pos += bytes.length
}

/** A length-delimited field: what `write` writes, after its length (protobufjs `fork`/`ldelim`). */
export function m<T>(write: (value: T) => void, value: T): void {
  const start = pos
  write(value)
  const len = pos - start
  let size = 1
  while (len >>> (7 * size) && size < 5) size++
  need(size)
  buf.copyWithin(start + size, start, pos)
  pos = start
  v(len)
  pos = start + size + len
}

/** What `write` writes for `value`, as a new array. */
export function encode<T>(write: (value: T) => void, value: T): Uint8Array {
  pos = 0
  write(value)
  return buf.slice(0, pos)
}
