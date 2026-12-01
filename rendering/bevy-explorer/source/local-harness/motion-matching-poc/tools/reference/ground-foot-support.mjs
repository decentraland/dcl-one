import assert from 'node:assert/strict'

const flatDistance = (a,b) => Math.hypot(a.x-b.x,a.z-b.z)
const deltaError = (a,a0,b,b0) => Math.hypot(a.x-a0.x-(b.x-b0.x),a.z-a0.z-(b.z-b0.z))

// Select the intervals where the native ball joint stays low and nearly still.
// Measure the same foot at those times in both tracks, in world metres.
export function groundFootSupport(expected, actual, keys) {
  assert(expected.length===actual.length && expected.length>10)
  const intervals=[]
  for (const key of keys) {
    const height=expected.filter(r=>Math.hypot(r.vx,r.vz)>.2).map(r=>r[key].y-r.floor).sort((a,b)=>a-b)
    if (!height.length) continue
    const low=height[Math.floor((height.length-1)*.15)]
    const qualifies=i=>{
      const current=expected[i], before=expected[i-1]
      return Math.hypot(current.vx,current.vz)>.2 && current[key].y-current.floor < low+.035 &&
        flatDistance(current[key],before[key])/(current.t-before.t)<.18
    }
    for (let first=1;first<expected.length;) {
      if (!qualifies(first)) {first++;continue}
      let end=first+1
      while (end<expected.length && qualifies(end)) end++
      if (end-first>=5) {
        const a0=expected[first][key], b0=actual[first][key]
        let nativeDrift=0, measuredDrift=0, error=0
        for (let i=first+1;i<end;i++) {
          const a=expected[i][key], b=actual[i][key]
          nativeDrift=Math.max(nativeDrift,flatDistance(a,a0))
          measuredDrift=Math.max(measuredDrift,flatDistance(b,b0))
          error=Math.max(error,deltaError(a,a0,b,b0))
        }
        intervals.push({joint:key,from:expected[first].t,to:expected[end-1].t,
          samples:end-first,nativeDrift,measuredDrift,error})
      }
      first=end
    }
  }
  const worst=intervals.reduce((max,row)=>!max || row.error>max.error ? row : max,null)
  return {intervals,worst}
}
