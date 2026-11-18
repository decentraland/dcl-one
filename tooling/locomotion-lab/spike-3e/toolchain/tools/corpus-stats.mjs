// Corpus estimate: lint a real scene's source with the converter (analysis only, nothing is emitted or copied)
// and attribute diagnostics to top-level functions.
//   node tools/corpus-stats.mjs <srcDir> <tsconfig>
import ts from 'typescript'
import fs from 'node:fs'
import path from 'node:path'
import { convert } from './to-as.mjs'

const dir = path.resolve(process.argv[2])
const files = fs.readdirSync(dir).filter((x) => x.endsWith('.ts')).map((x) => path.join(dir, x))
const { diags } = convert({ entry: files[0], tsconfig: path.resolve(process.argv[3]), lintOnly: true, files })
// ECS-typed values (components, raycast results, protobuf messages) leak `any`/unknown types and optional booleans;
// those disappear when the data arrives as step arguments, so they are attributed to the ECS bucket.
const ECS_RULES = new Set(['ecs-api', 'import', ...(process.env.STRICT ? [] : ['no-any', 'type'])])
const fns = []
let totalLines = 0
for (const file of files) {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2020, true)
  totalLines += sf.getLineAndCharacterOfPosition(sf.end).line + 1
  const add = (n, name) => {
    const a = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
    const b = sf.getLineAndCharacterOfPosition(n.end).line + 1
    fns.push({ file: path.basename(file), name, a, b, lines: b - a + 1 })
  }
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.body) add(st, st.name?.text ?? 'default')
    if (ts.isVariableStatement(st))
      for (const d of st.declarationList.declarations)
        if (d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) add(d, d.name.getText(sf))
  }
}
for (const fn of fns) {
  const ds = diags.filter((d) => d.file === fn.file && d.line >= fn.a && d.line <= fn.b)
  fn.ecs = ds.some((d) => ECS_RULES.has(d.rule))
  fn.lang = ds.filter((d) => d.kind === 'error' && !ECS_RULES.has(d.rule)).map((d) => d.rule)
  fn.rewrites = ds.filter((d) => d.kind === 'rewrite').length
}
const sum = (xs) => xs.reduce((a, b) => a + b.lines, 0)
const pure = fns.filter((f) => !f.ecs)
const pureOk = pure.filter((f) => !f.lang.length)
const pureBad = pure.filter((f) => f.lang.length)
const ecsLang = fns.filter((f) => f.ecs && f.lang.length)
const by = {}
for (const d of diags) by[`${d.kind} ${d.rule}`] = (by[`${d.kind} ${d.rule}`] || 0) + 1
console.log(`files ${files.length}, lines ${totalLines}, top-level functions ${fns.length} (${sum(fns)} lines)`)
console.log(`diagnostics by rule: ${JSON.stringify(by)}`)
console.log(`functions touching ECS / engine APIs (outside the cell contract): ${fns.length - pure.length} (${sum(fns.filter((f) => f.ecs))} lines)`)
console.log(`ECS-free functions: ${pure.length} (${sum(pure)} lines): convert automatically ${pureOk.length} (${sum(pureOk)} lines), blocked ${pureBad.length} (${sum(pureBad)} lines)`)
for (const f of pureBad) console.log(`  blocked: ${f.file} ${f.name} (${f.lines} lines): ${[...new Set(f.lang)].join(', ')}`)
console.log(`ECS functions that would also hit language blockers: ${ecsLang.length}: ${ecsLang.map((f) => `${f.name}[${[...new Set(f.lang)].join('/')}]`).join(', ')}`)
console.log(`rewrites applied: ${diags.filter((d) => d.kind === 'rewrite').length}`)
