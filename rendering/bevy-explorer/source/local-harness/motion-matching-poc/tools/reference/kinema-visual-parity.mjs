import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createKinemaQueryPose } from '../../references/controllers/kinema/query-pose.ts'

const ground = resolve(import.meta.dirname,'../../.local/ground-parity')
const oracle = resolve(ground,'kinema-visual-oracle')
const cases = process.argv.slice(2)
assert(cases.length && cases.every(id=>/^[\w-]+$/.test(id)), 'Pass native visual case names')
const data = JSON.parse(await readFile(resolve(ground,'kinema-build/kinema-visual-bank.json'),'utf8'))
const lines = async file => (await readFile(file,'utf8')).trim().split(/\r?\n/)
const reports = []

for (const name of cases) {
  const [roots,[header,...frames]] = await Promise.all(['unity','poses'].map(kind=>lines(resolve(oracle,name,kind+'.jsonl'))))
  const names = header.split('\t')
  const nativeIndices = data.joints.map(joint=>names.indexOf(joint.name))
  assert(nativeIndices.every(i=>i>=0) && roots.length===frames.length, 'Incomplete native skeleton capture')
  const pose = createKinemaQueryPose(data)
  const hip = data.joints.findIndex(joint=>joint.name.endsWith(':Hips'))
  assert(hip>=0)
  let jumps=0, samples=0, squared=0, max=0, maxAngle=0, footSquared=0, feet=0, worst
  for (const [i,text] of frames.entries()) {
    const root=JSON.parse(roots[i]), native=JSON.parse(text)
    assert(root.tick===i && native.tick===i)
    const yaw=2*Math.atan2(root.rotation.y,root.rotation.w)*180/Math.PI
    pose.sample(root.clip,root.phase,native.jumps!==jumps,native.dt,root.position.x,root.position.z,yaw)
    jumps=native.jumps
    const {worldPosition:aHip}=pose.joints[hip], bHip=native.positions[nativeIndices[hip]]
    for (const [index,nativeIndex] of nativeIndices.entries()) {
      const {worldPosition:a,worldRotation:q}=pose.joints[index]
      const b=native.positions[nativeIndex], r=native.rotations[nativeIndex]
      const error=Math.hypot((a.x-aHip.x)-(b.x-bHip.x),(a.y-aHip.y)-(b.y-bHip.y),(a.z-aHip.z)-(b.z-bHip.z))
      if (error>max) { max=error; worst={tick:i,bone:names[nativeIndex]} }
      squared+=error**2
      samples++
      const dot=Math.abs(q.x*r.x+q.y*r.y+q.z*r.z+q.w*r.w)/Math.hypot(q.x,q.y,q.z,q.w)/Math.hypot(r.x,r.y,r.z,r.w)
      maxAngle=Math.max(maxAngle,2*Math.acos(Math.min(1,dot))*180/Math.PI)
      if (/(?:Foot|ToeBase)$/.test(names[nativeIndex])) { footSquared+=error**2; feet++ }
    }
  }
  reports.push({name,frames:frames.length,boneSamples:samples,jumps,rmsM:Math.sqrt(squared/samples),maxM:max,
    maxDegrees:maxAngle,footRmsM:Math.sqrt(footSquared/feet),worst,pass:max<0.0015 && maxAngle<0.15})
}
await writeFile(resolve(oracle,'summary.json'),JSON.stringify(reports,null,2)+'\n')
reports.forEach(report=>console.log(JSON.stringify(report)))
if (reports.some(report=>!report.pass)) process.exitCode=1
