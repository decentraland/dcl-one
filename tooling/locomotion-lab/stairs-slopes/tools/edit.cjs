// node edit.cjs <file> <edits.json|-> : [[old, new], ...] exact replacements on LF text, written back with CRLF.
const fs = require('fs');
const [file, spec] = process.argv.slice(2);
let s = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const edits = JSON.parse(spec === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(spec, 'utf8'));
for (const [a, b] of edits) {
  const n = s.split(a).length - 1;
  if (n !== 1) { console.error(`edit not unique/missing (${n}): ${a.slice(0, 80)}`); process.exit(1); }
  s = s.replace(a, () => b);
}
fs.writeFileSync(file, s.replace(/\n/g, '\r\n'));
console.log(`${file}: ${edits.length} edits`);
