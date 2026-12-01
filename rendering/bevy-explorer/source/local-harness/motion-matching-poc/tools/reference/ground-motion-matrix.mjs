import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {measureGround,oracleFailures} from './ground-motion-report.mjs'

const [folder,...selections]=process.argv.slice(2)
assert(folder && selections.length,'Pass a suite directory, followed by mode=report-folder[,fallback-folder] entries')
const root=resolve(folder)
const read=async file=>JSON.parse(await readFile(file,'utf8'))
const manifest=await read(join(root,'manifest.json'))
const modes=[]
for(const selection of selections){
  const [mode,targets]=selection.split('=')
  assert(mode && targets,'Invalid matrix selection '+selection)
  const directories=targets.split(',').map(dir=>resolve(root,dir))
  const outcomes=[]
  for(const {id,group,file} of manifest){
    const result={id,group,status:'missing'}
    for(const directory of directories) {
      try {
        const trace=await read(join(directory,file))
        assert.equal(trace.scenario,id)
        const summary=measureGround(trace.native,trace.synthetic)
        const failures=oracleFailures(summary)
        Object.assign(result,{status:failures.length?'failed':'passed',source:directory,summary,failures})
        break
      } catch (error) {
        if(error.code!=='ENOENT')throw error
      }
    }
    outcomes.push(result)
  }
  const totals={passed:0,failed:0,missing:0}
  for(const row of outcomes)totals[row.status]++
  const measured=outcomes.filter(row=>row.summary)
  const worst=measured.sort((a,b)=>b.summary.positionMax-a.summary.positionMax)[0]
  const entry={mode,totals,worst:worst&&{id:worst.id,positionMax:worst.summary.positionMax},outcomes}
  modes.push(entry)
  console.log(JSON.stringify({mode,totals,worst:entry.worst}))
}
await writeFile(join(root,'matrix.json'),JSON.stringify(modes,null,2)+'\n')
if(modes.some(mode=>mode.totals.failed||mode.totals.missing))process.exitCode=1
