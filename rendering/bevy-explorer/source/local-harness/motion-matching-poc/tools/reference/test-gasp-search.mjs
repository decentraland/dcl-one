import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gaspSearch } from '../../references/gasp-search.ts'

const [indexDirectory,source]=process.argv.slice(2)
assert(indexDirectory && source, 'Pass exported GASP indexes and native Pose Search queries')
const indexes=new Map()
for (const file of (await readdir(indexDirectory)).filter(name=>name.endsWith('.json'))) {
  const index=JSON.parse(await readFile(join(indexDirectory,file),'utf8'))
  const bytes=await readFile(join(indexDirectory,file.replace(/\.json$/,'.f32')))
  const data=new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4)
  const pca=index.pca && await readFile(join(indexDirectory,file.replace(/\.json$/,'.pca.f32')))
  const projection=pca && new Float32Array(pca.buffer,pca.byteOffset,pca.byteLength/4)
  indexes.set(index.objectId,{index,matcher:gaspSearch(index,data,projection)})
}

let total=0,maxCostError=0,searches=0,winners=0,allRowsWinners=0,skipped=0,pcaSearches=0,pcaRecalled=0,pcaWinners=0
const allRowsMisses={}
for (const line of (await readFile(source,'utf8')).trim().split(/\r?\n/)) {
  const sample=JSON.parse(line)
  const bank=indexes.get(sample.objectId)
  if (!bank) { skipped++; continue }
  const {matcher,index}=bank
  assert.equal(sample.query.length,index.cardinality)
  const eligible=new Set()
  let best
  for (const [pose,flags,cost,addend] of sample.candidates) {
    if (!(flags&7)) continue
    matcher.source(pose)
    maxCostError=Math.max(maxCostError,Math.abs(matcher.score(sample.query,pose,addend)-cost))
    total++
    if (flags&1) {
      eligible.add(pose)
      if (!best || cost<best.cost) best={pose,cost}
    }
  }
  if (best) {
    const actual=matcher.search(sample.query,pose=>eligible.has(pose))
    const allRows=matcher.search(sample.query)
    searches++
    winners+=Number(actual.pose===best.pose || Math.abs(actual.cost-best.cost)<.0001)
    if (allRows.pose===best.pose || Math.abs(allRows.cost-best.cost)<.0001) allRowsWinners++
    else {
      const flags=sample.candidates.find(([pose])=>pose===allRows.pose)?.[1] ?? 0
      allRowsMisses[flags]=(allRowsMisses[flags]??0)+1
    }
    if (matcher.shortlist) {
      const candidates=matcher.shortlist(sample.query)
      const projected=matcher.search(sample.query,pose=>candidates.has(pose))
      pcaSearches++
      pcaRecalled+=Number(candidates.has(best.pose))
      pcaWinners+=Number(projected.pose===best.pose || Math.abs(projected.cost-best.cost)<.0001)
    }
  }
}
console.log(JSON.stringify({indexes:indexes.size,skipped,candidates:total,maxCostError,
  searches,winners,allRowsWinners,allRowsMisses,pcaSearches,pcaRecalled,pcaWinners}))
assert(total>100 && maxCostError<.001,'Exported feature scores diverged from Unreal')
assert.equal(winners,searches,'Cost ranking differs on eligible native candidates')
assert.equal(pcaRecalled,pcaSearches,'PCA shortlist omitted a native winner')
