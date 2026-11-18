// Normalise every file in a directory to CRLF (the tracked movement-scene files are CRLF, -text).
import fs from 'node:fs'
import path from 'node:path'
const dir = process.argv[2]
for (const f of fs.readdirSync(dir)) {
  const p = path.join(dir, f); const s = fs.readFileSync(p, 'utf8')
  const t = s.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
  if (t !== s) { fs.writeFileSync(p, t); console.log('crlf', f) }
}
