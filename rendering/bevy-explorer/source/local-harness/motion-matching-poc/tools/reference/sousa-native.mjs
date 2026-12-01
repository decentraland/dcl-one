import {spawnSync} from 'node:child_process'
import {statSync} from 'node:fs'
import {resolve} from 'node:path'

// The pinned Windows plugin occasionally returns a NaN pose during warm-up.
// Retry only a rejected startup. Failures after the first input remain failures.
export function runSousa(args, trace, options={}) {
  const exe=resolve(import.meta.dirname,'../../.local/sousa-reference/Godot_v4.6-stable_win64_console.exe')
  for(let attempt=1; ; attempt++) {
    const run=spawnSync(exe,args,{windowsHide:true,encoding:'utf8',timeout:60000,...options})
    if(run.status===0)return
    const empty=statSync(trace,{throwIfNoEntry:false})?.size===0
    const nanCrash=run.status===0xc0000005 && /\(nan, nan, nan\)/i.test(run.stderr)
    if(attempt>=3 || !empty || !(run.status===4 || nanCrash))
      throw Error('Godot replay failed: '+(run.error ?? (run.status+' '+run.stderr?.slice(-1600))))
    console.warn('Godot rejected its idle warm-up. Retrying '+trace)
  }
}
