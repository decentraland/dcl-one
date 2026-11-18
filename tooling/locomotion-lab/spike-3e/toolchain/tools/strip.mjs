// Drop custom sections (debug info, names) from a wasm module.
import fs from 'node:fs'
const b = fs.readFileSync(process.argv[2])
const out = [b.subarray(0, 8)]
let i = 8
const leb = () => { let r = 0, s = 0, x; do { x = b[i++]; r |= (x & 0x7f) << s; s += 7 } while (x & 0x80); return r >>> 0 }
while (i < b.length) {
  const start = i, id = b[i++], len = leb(), end = i + len
  if (id !== 0) out.push(b.subarray(start, end))
  i = end
}
fs.writeFileSync(process.argv[3], Buffer.concat(out))
