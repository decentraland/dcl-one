/** Environment-aware Motion Matching, UPC-ViRVIG/JLPM22, MIT (2025).
 * The no-dependencies main demo uses static circle obstacles and three predicted body ellipses. */
import { pontonPlayer } from './ponton'
import type { MatchingFrame } from './ponton'

type Circle = { x: number, z: number, radius: number, name: string }
type Joint = { name: string, parent: number, offset: { x: number, y: number, z: number } }
export type EmmMeta = {
  rows: number, joints: Joint[], mean: number[], deviation: number[], circles: Circle[],
  adaptive: number[], clips: [number,number,number][], float32RootRotations?: boolean
}

const staticSize = 27, dims = 36, threshold = .4
const f32 = Math.fround
const halfTable = Float32Array.from({length:65536}, (_, code) => {
  const exponent = (code >>> 10) & 31, mantissa = code & 1023
  return (code & 32768 ? -1 : 1) * (exponent ? 2 ** (exponent-15) * (1+mantissa/1024) : 2 ** -24 * mantissa)
})

export function emmDatabase(meta: EmmMeta, poseBytes: Uint8Array<ArrayBuffer>, featureBytes: Uint8Array<ArrayBuffer>) {
  const { rows, joints } = meta, bones = joints.length
  const legacyBytes = rows*(36+14*bones)
  const rootOffset = Math.ceil(legacyBytes/4)*4
  const poseSize = meta.float32RootRotations ? rootOffset+rows*16 : legacyBytes
  if (poseBytes.byteLength !== poseSize || featureBytes.byteLength !== rows*(4*dims+1)
      || meta.mean.length !== staticSize || meta.deviation.length !== staticSize)
    throw Error('EMM data does not match the Unity export')
  const linear = new Float32Array(poseBytes.buffer,poseBytes.byteOffset,rows*9)
  const rotations = new Int16Array(poseBytes.buffer,poseBytes.byteOffset+rows*36,rows*bones*4)
  const angular = new Uint16Array(poseBytes.buffer,poseBytes.byteOffset+rows*(36+8*bones), rows*bones*3)
  const rootRotations = meta.float32RootRotations
    ? new Float32Array(poseBytes.buffer,poseBytes.byteOffset+rootOffset,rows*4) : undefined
  const valid = new Uint8Array(featureBytes.buffer,featureBytes.byteOffset+rows*dims*4,rows)
  const features = new Float32Array(featureBytes.buffer,featureBytes.byteOffset,rows*dims)
  const mean = Float32Array.from(meta.mean), deviation = Float32Array.from(meta.deviation)
  const weights = new Float32Array(dims)
  weights.fill(.1,0,12)
  weights.fill(.2,12,staticSize)
  // Conservative lower bounds for the obstacle-free matcher, ordered as Unity's BVH.
  const blockSize = 64, blocks = Math.ceil(rows/blockSize)
  const minimum = new Float32Array(blocks*staticSize).fill(Infinity)
  const maximum = new Float32Array(blocks*staticSize).fill(-Infinity)
  for (let i=0; i<rows; i++) if (valid[i]) {
    const block = Math.floor(i/blockSize)*staticSize
    for (let j=0; j<staticSize; j++) {
      const value=features[i*dims+j]
      if (value < minimum[block+j]) minimum[block+j]=value
      if (value > maximum[block+j]) maximum[block+j]=value
    }
  }
  return { meta, joints, linear, rotations, angular, rootRotations, valid, features, mean, deviation, weights, dims,
    blockSize, blocks, minimum, maximum, poses: new Float32Array(0), stride: 0 }
}

/** The original five-iteration point-to-ellipse distance, including its inside-rectangle test. */
function distanceToEllipse(px: number, pz: number, ax: number, az: number, secondary: number) {
  let a=Math.max(1e-5,Math.hypot(ax,az)), b=Math.max(1e-5,Math.abs(secondary))
  let x=Math.abs((ax*px+az*pz)/a), y=Math.abs((-az*px+ax*pz)/a)
  if (b>a) { [a,b]=[b,a]; [x,y]=[y,x] }
  let distance: number
  if (x>0 && y>0) {
    const u=x/a, v=y/b, g=u*u+v*v-1
    if (Math.abs(g) < 1e-9) return 0
    const r=(a/b)**2, n=r*u
    let lo=v-1, hi=g<0 ? 0 : Math.hypot(n,v)-1, s=0
    for (let i=0; i<5; i++) {
      s=(lo+hi)/2
      if (Math.abs(s-lo)<1e-9 || Math.abs(s-hi)<1e-9) break
      const error=(n/(s+r))**2+(v/(s+1))**2-1
      if (error>0) lo=s
      else if (error<0) hi=s
      else break
    }
    distance=Math.hypot(r*x/(s+r)-x,y/(s+1)-y)
  } else if (y>0) distance=Math.abs(y-b)
  else if (a*x<a*a-b*b) {
    const fraction=a*x/(a*a-b*b)
    distance=Math.hypot(a*fraction-x,b*Math.sqrt(1-fraction*fraction))
  } else distance=Math.abs(x-a)
  return x<a && y<b ? 1e-6+(1e-9-1e-6)*distance/a : distance
}

export function emmPlayer(db: ReturnType<typeof emmDatabase>) {
  const {meta,features,weights,mean,deviation,linear,rotations,angular,rootRotations,valid} = db
  const bones=meta.joints.length
  let directionWeight=1, adaptiveStart=0
  const candidates: { horizon: number, x: number, z: number, radius: number }[]=[]
  const horizons=[1,.4,.1]
  function gather({frame,position,rotation}: MatchingFrame) {
    candidates.length=0
    const sin=2*(rotation.w*rotation.y+rotation.x*rotation.z), cos=1-2*(rotation.y*rotation.y+rotation.x*rotation.x)
    for (let h=0; h<3; h++) {
      const d=h*2
      const px=features[frame*dims+d]*deviation[d]+mean[d], pz=features[frame*dims+d+1]*deviation[d+1]+mean[d+1]
      for (const obstacle of meta.circles) {
        const dx=obstacle.x-position.x, dz=obstacle.z-position.z
        const x=cos*dx-sin*dz, z=sin*dx+cos*dz
        if ((x-px)**2+(z-pz)**2 < (1.3+obstacle.radius)**2)
          candidates.push({horizon:h,x,z,radius:obstacle.radius})
      }
    }
  }
  function obstacleScore(frame: number, multiplier: number, closest?: { value: number }) {
    let cost=0
    for (const c of candidates) {
      const d=2*c.horizon, row=frame*dims, e=row+staticSize+3*c.horizon
      const x=features[row+d]*deviation[d]+mean[d], z=features[row+d+1]*deviation[d+1]+mean[d+1]
      const distance=Math.max(1e-9,distanceToEllipse(c.x-x,c.z-z,features[e],features[e+1],features[e+2])-c.radius)
      if (distance < threshold) {
        cost -= (threshold-distance)**4*Math.log(Math.max(1e-9,distance/threshold))*horizons[c.horizon]*multiplier
        if (closest) closest.value=Math.min(closest.value,distance)
      }
    }
    return cost
  }
  function select(frame: MatchingFrame) {
    gather(frame)
    weights.fill(f32(.1*directionWeight),6,12)
    const {query}=frame, obstacleWeight=10*Math.max(.5,frame.targetSpeed)
    let best=frame.frame, min=Infinity
    function cost(row: number, length: number) {
      let sum=0
      for (let j=0;j<length && sum<min;j++) {
        const diff=f32(features[row*dims+j]-query[j])
        sum=f32(sum+f32(f32(diff*diff)*weights[j]))
      }
      return sum
    }
    function consider(row: number) {
      let value=cost(row,staticSize)
      if (value<min && candidates.length) value+=obstacleScore(row,obstacleWeight)
      if (value>=min) return false
      best=row; min=value
      return true
    }
    if (candidates.length) {
      const indices=meta.adaptive
      const start=Math.max(0,adaptiveStart-Math.floor(indices.length*.01))
      for (let k=0;k<indices.length;k++) {
        const a=(start+k)%indices.length, row=indices[a]
        if (!consider(row)) continue
        adaptiveStart=a
        const begin=(indices[Math.max(0,a-1)]+row)>>>1, end=(indices[Math.min(indices.length-1,a+1)]+row)>>>1
        for (let j=begin;j<end;j++) if (j!==row && valid[j]) consider(j)
      }
    } else {
      if (valid[best]) min=cost(best,12)
      for (let b=0;b<db.blocks;b++) {
        let bound=0
        for (let j=0;j<staticSize && bound<min;j++) {
          const idx=b*staticSize+j
          const distance=Math.max(0,db.minimum[idx]-query[j],query[j]-db.maximum[idx])
          bound+=distance*distance*weights[j]
        }
        if (bound>=min) continue
        for (let j=b*db.blockSize;j<Math.min((b+1)*db.blockSize,valid.length);j++)
          if (valid[j]) consider(j)
      }
    }
    return best
  }
  const player=pontonPlayer(db,{
    reset() { directionWeight=1; adaptiveStart=0 },
    rotation(frame,bone) {
      // The root quaternion feeds back into the next trajectory search.
      // Preserve its native precision while the rendered joints stay packed.
      if (bone===0 && rootRotations) {
        const k=frame*4
        return {x:rootRotations[k],y:rootRotations[k+1],z:rootRotations[k+2],w:rootRotations[k+3]}
      }
      const k=(frame*bones+bone)*4
      return { x:rotations[k]/32767,y:rotations[k+1]/32767,z:rotations[k+2]/32767,w:rotations[k+3]/32767 }
    },
    vector(frame,bone,block) {
      if (block===10) {
        const k=(frame*bones+bone)*3
        return {x:halfTable[angular[k]],y:halfTable[angular[k+1]],z:halfTable[angular[k+2]]}
      }
      const k=frame*9+(block===7 ? 6 : bone*3)
      return { x:linear[k],y:linear[k+1],z:linear[k+2] }
    },
    select,
    after(frame) {
      gather(frame)
      const closest={ value:Infinity }
      obstacleScore(frame.frame,1,closest)
      if (closest.value<threshold) directionWeight+=(Math.max(.01,1+Math.log10(closest.value/threshold))-directionWeight)/6
      else directionWeight=1
    },
  })
  return player
}
