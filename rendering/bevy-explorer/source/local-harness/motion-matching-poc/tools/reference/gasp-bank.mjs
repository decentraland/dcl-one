import assert from 'node:assert/strict'
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'

const [outputArg, ...directoryArgs] = process.argv.slice(2)
assert(outputArg && directoryArgs.length, 'Pass a local output directory followed by GASP trace directories')
const output = resolve(outputArg)
const directories = directoryArgs.map(path => resolve(path))
const names = [], segments = [], poses = []
const cmcAirLimits = new Map()
let movement

const yaw = ([,,,x,y,z,w]) => Math.atan2(2*(w*z+x*y), 1-2*(y*y+z*z))
const wrap = x => Math.atan2(Math.sin(x), Math.cos(x))
const gait = x => x.sprint ? 2 : x.walk ? 0 : 1
const moving = x => x.forward !== 0 || x.right !== 0
const angle = x => Math.atan2(x.right, x.forward)
const rotate = (x,z,a) => [x*Math.cos(a)+z*Math.sin(a), z*Math.cos(a)-x*Math.sin(a)]

let bones, feet
function velocity(row, orientation) {
  return rotate(row.velocity[1]/100,row.velocity[0]/100,-orientation)
}

function checkpoint(row, orientation) {
  const ground = row.actor[2]-row.capsuleHalfHeight
  const half = -orientation/2
  const sine = Math.sin(half), cosine = Math.cos(half)
  return bones.flatMap(name => {
    const [xx,yy,zz,qx,qy,qz,qw] = row.joints[name]
    const [x,z] = rotate((yy-row.actor[1])/100,(xx-row.actor[0])/100,-orientation)
    return [x,(zz-ground)/100,z,cosine*qy+sine*qx,cosine*qz+sine*qw,
      cosine*qx-sine*qy,cosine*qw-sine*qz]
  })
}

function clip(row) {
  const nodes = row.blendStackSources.find(source => source.role === 'main')?.nodes ?? []
  const node = nodes.find(n => n.asset && ['AnimNode_BlendStack','AnimNode_MotionMatching'].includes(n.kind))
  const name = node?.asset.split('.').pop() ?? ''
  let index = names.indexOf(name)
  if (index < 0) { index = names.length; names.push(name) }
  return [index,node?.phaseSec ?? 0]
}

function append(rows, id, kind, from, to, heading, goal) {
  const first = poses.length/(bones.length*7+5)
  for (const row of rows) {
    const basis = kind==='arc' ? yaw(row.actor) : heading
    poses.push(...velocity(row,basis),wrap(yaw(row.actor)-basis),...clip(row),...checkpoint(row,basis))
  }
  segments.push({id, kind, from, to, angle:wrap(goal-heading), first, count:rows.length})
}

function loopPair(rows, heading) {
  const cycle = rows.slice(Math.max(0,rows.length-150))
  assert(cycle.length >= 100, 'Need a long stable run for a clean cycle')
  const supports = cycle.map(row => {
    const p = checkpoint(row, heading)
    return feet.flatMap(i => p.slice(i*7,i*7+7))
  })
  let best = Infinity, begin = 0, end = 0
  for (let a = 2; a < supports.length-31; a++) {
    for (let b = a+30; b < Math.min(a+105,supports.length-2); b++) {
      const k = (left,right) => left.reduce((sum,x,j) => {
        const slot = j%7
        return sum + ((slot >= 3 && left[j-slot+6]*right[j-slot+6]<0 ? -x : x)-right[j])**2*(slot<3 ? 1 : .04)
      },0)
      const distance = k(supports[a],supports[b]) + .4*(k(supports[a-1],supports[b-1])+k(supports[a+1],supports[b+1]))
      if (distance<best) {best=distance; begin=a; end=b}
    }
  }
  assert(end > begin)
  return cycle.slice(begin,end)
}

for (const dir of directories) {
  for (const file of (await readdir(dir)).filter(name => name.endsWith('.headless.ndjson')).sort()) {
    if (file.startsWith('arc-camera-')) continue
    const rows = (await readFile(join(dir,file),'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
    const header = rows.shift(), complete = rows.pop()
    movement ??= header.movement
    assert(['Mover','CMC'].includes(movement))
    assert.equal(header.movement,movement,'Keep the two stock controllers in separate banks')
    assert.equal(complete.frames, rows.length)
    if (file.startsWith('live-loop-')) {
      // The long straight calibration can leave the original test floor at sprint speed.
      const edge = rows.findIndex(row=>!row.grounded)
      if (edge>=0) rows.length=edge
    }
    assert(file.startsWith('jump-') || rows.every(row => row.grounded))
    if (!bones) {
      bones=Object.keys(rows[0].joints)
      feet=['foot_l','ball_l','foot_r','ball_r','pelvis'].map(bone => bones.indexOf(bone))
      assert(feet.every(i => i >= 0))
      const begin = rows.slice(12,55)
      append(begin, 'idle', 'idle', -1,-1,yaw(begin[0].actor),yaw(begin[0].actor))
    }
    if (file.startsWith('circle-camera')) {
      const onset = rows.findIndex((row,i)=>i>0 && row.input.cameraYawDegrees!==rows[i-1].input.cameraYawDegrees)
      const release = rows.findIndex((row,i)=>i>onset && !moving(row.input))
      assert(onset>0 && release>onset)
      const sign = Math.sign(rows[onset].input.cameraYawDegrees-rows[onset-1].input.cameraYawDegrees)
      append(rows.slice(onset,release),header.tape.name,'arc',1,1,0,sign*Math.PI/2)
      continue
    }
    if (file.startsWith('jump-')) {
      if (movement!=='CMC' && file.includes('-air-')) continue
      const trigger = rows.findIndex(row=>row.input.jump)
      const airborne = rows.findIndex((row,i)=>i>=trigger && !row.grounded)
      const landed = rows.findIndex((row,i)=>i>airborne && row.grounded)
      assert(trigger>0 && airborne>=trigger && landed>airborne, 'No complete grounded jump in '+file)
      const from = moving(rows[trigger].input) ? gait(rows[trigger].input) : -1
      const basis = yaw(rows[trigger].actor)
      const id = header.tape.name
      const beforeJump = rows[trigger-1].input, atJump = rows[trigger].input
      const steadyLaunch = beforeJump.forward===atJump.forward && beforeJump.right===atJump.right
      if (!file.includes('-air-') && (movement!=='CMC' || steadyLaunch)) {
        append(rows.slice(trigger,landed+16),id,'jump',from,from,basis,basis)
        const motion=segments.at(-1)
        motion.air = rows.slice(trigger,landed).map((row,i)=>(row.actor[2]-rows[trigger+i-1].actor[2])*.6)
        if (movement==='CMC' && from>=0) {
          motion.direction=angle(atJump)
          const inFlight=rows.slice(airborne,landed)
          if (inFlight.every(row=>row.input.forward===atJump.forward &&
              row.input.right===atJump.right && gait(row.input)===from)) {
            const cap=Math.max(...inFlight.map(row=>Math.hypot(row.velocity[0],row.velocity[1])/100))
            cmcAirLimits.set(from+':'+motion.direction,[from,motion.direction,cap])
          }
        }
      }
      if (movement==='CMC') {
        const input = rows[landed].input
        const to = moving(input) ? gait(input) : -1
        const goal = to<0 ? basis : angle(input)+input.cameraYawDegrees*Math.PI/180
        const next = rows.findIndex((row,i)=>i>landed && (row.input.forward!==input.forward ||
          row.input.right!==input.right || gait(row.input)!==gait(input)))
        const end = Math.min(next<0 ? rows.length : next,landed+42)
        append(rows.slice(landed,end),id+'-land','land',from,to,basis,goal)
        segments.at(-1).entryVelocity = velocity(rows[landed-1],basis)
      }
      continue
    }
    const edges = []
    for (let i=1;i<rows.length;i++) {
      const before=rows[i-1].input, after=rows[i].input
      if (!moving(before) && !moving(after)) continue
      if (before.forward===after.forward && before.right===after.right && gait(before)===gait(after)) continue
      edges.push(i)
    }
    for (let i=0;i<edges.length;i++) {
      const start = edges[i]
      const before = rows[start-1], after = rows[start]
      const beforeMoves = moving(before.input), afterMoves = moving(after.input)
      const beforeAngle = angle(before.input), afterAngle = angle(after.input)
      const base = beforeMoves ? beforeAngle : yaw(before.actor)
      const goal = afterMoves ? afterAngle : base
      const kind = !beforeMoves ? 'start' : !afterMoves ? 'stop' :
        Math.abs(wrap(beforeAngle-afterAngle))>.3 ? 'turn' : 'gait'
      const end = edges[i+1] ?? rows.length
      const length = kind==='start' || kind==='gait' ? Math.min(end-start,105) : end-start
      const from = beforeMoves ? gait(before.input) : -1, to = afterMoves ? gait(after.input) : -1
      append(rows.slice(start,start+length), header.tape.name+'-'+kind+'-'+start,kind,from,to,base,goal)
      segments.at(-1).direction = afterMoves ? afterAngle : beforeAngle
      if (header.tape.name.startsWith('live-loop-') && kind==='start') {
        append(loopPair(rows.slice(start,end),goal),header.tape.name,'loop',to,to,goal,goal)
        segments.at(-1).direction = afterAngle
      }
    }
  }
}

assert(segments.some(s=>s.kind==='turn' && Math.abs(s.angle)>3))
assert(new Set(segments.filter(s=>s.kind==='loop').map(s=>s.to)).size===3)
await mkdir(output,{recursive:true})
const bank = new Float32Array(poses)
const glb = await readFile(join(output,'GaspMannequin.glb'))
assert.equal(glb.toString('ascii',0,4),'glTF')
const {nodes} = JSON.parse(glb.toString('utf8',20,20+glb.readUInt32LE(12)))
const parentByChild = new Map(nodes.flatMap(node => (node.children ?? []).map(i=>[nodes[i].name,node.name])))
const parents = bones.map(name => bones.indexOf(parentByChild.get(name)))
assert.equal(parents.filter(parent => parent<0).length,1)
assert(parents.every((parent,i) => parent<i))
await writeFile(join(output,'motion.json'),JSON.stringify({version:1,rate:60,movement,bones,parents,feet,names,segments,
  ...(movement==='CMC' ? {airLimits:[...cmcAirLimits.values()]} : {})}))
await writeFile(join(output,'motion.bin'),Buffer.from(bank.buffer))
const channels = bones.length*7, stride = channels+5, frameCount = bank.length/stride
const scalars = new Float32Array(frameCount*5), transforms = new Int16Array(frameCount*channels)
for (let frame=0;frame<frameCount;frame++) {
  const begin = frame*stride
  scalars.set(bank.subarray(begin,begin+5),frame*5)
  for (let channel=0;channel<channels;channel++) {
    const value = Math.round(bank[begin+5+channel]*(channel%7<3 ? 10000 : 32767))
    assert(Math.abs(value)<=32767, `Out-of-range transform sample ${frame}:${channel}`)
    transforms[frame*channels+channel] = value
  }
}
const packed = Buffer.concat([Buffer.from(scalars.buffer),Buffer.from(transforms.buffer)])
await writeFile(join(output,'motion-packed.bin'),packed)
console.log(`${segments.length} native segments, ${bones.length} joints, ${packed.length} packed / ${bank.byteLength} raw bytes`)
