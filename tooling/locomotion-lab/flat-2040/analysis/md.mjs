// markdown summary tables from cmp.json: node md.mjs cmp.json
import fs from 'node:fs'
const R = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const f = (x, d = 3) => x.toFixed(d).replace('.', ',')
for (const [set, o] of Object.entries(R)) {
  console.log(`\n**${set}** (${o.paired} пар сценарий×fps; старые ${o.oldN}, новые ${o.newN} прогонов)\n`)
  console.log('| метрика | n | mean\|d\| | max\|d\| | разброс старых | \|d\|/разброс | soft | flag |')
  console.log('|---|---|---|---|---|---|---|---|')
  const by = {}
  for (const r of o.rows.filter((r) => r.d != null)) (by[r.m.replace(/^j\d+\./, '')] ??= []).push(r)
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
  for (const [m, rs] of Object.entries(by)) {
    const ad = mean(rs.map((r) => Math.abs(r.d))), sp = mean(rs.map((r) => r.oS))
    console.log(`| ${m} | ${rs.length} | ${f(ad)} | ${f(Math.max(...rs.map((r) => Math.abs(r.d))))} | ${f(sp)} | ${sp > 1e-6 ? f(ad / sp, 2) : '-'} | ${rs.filter((r) => r.soft).length} | ${rs.filter((r) => r.flag).length} |`)
  }
}
