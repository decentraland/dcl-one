function rotate(x: number, y: number, z: number, pose: Float32Array, parent: number,
                sign: number, output: Float32Array, offset: number) {
  const qx = sign*pose[parent+3], qy = sign*pose[parent+4], qz = sign*pose[parent+5], qw = pose[parent+6]
  const tx = 2*(qy*z-qz*y), ty = 2*(qz*x-qx*z), tz = 2*(qx*y-qy*x)
  output[offset] = x+qw*tx+qy*tz-qz*ty
  output[offset+1] = y+qw*ty+qz*tx-qx*tz
  output[offset+2] = z+qw*tz+qx*ty-qy*tx
}

function compose(parentPose: Float32Array, parent: number, sign: number,
                 childPose: Float32Array, child: number, output: Float32Array) {
  const ax = sign*parentPose[parent+3], ay = sign*parentPose[parent+4]
  const az = sign*parentPose[parent+5], aw = parentPose[parent+6]
  const bx = childPose[child+3], by = childPose[child+4], bz = childPose[child+5], bw = childPose[child+6]
  output[child+3] = aw*bx+ax*bw+ay*bz-az*by
  output[child+4] = aw*by-ax*bz+ay*bw+az*bx
  output[child+5] = aw*bz+ax*by-ay*bx+az*bw
  output[child+6] = aw*bw-ax*bx-ay*by-az*bz
}

function parentSpace(world: Float32Array, local: Float32Array, parents: number[]) {
  for (let joint=0; joint<parents.length; joint++) {
    const child=joint*7, parent=parents[joint]*7
    if (parent<0) {
      for (let component=0; component<7; component++) local[child+component]=world[child+component]
      continue
    }
    rotate(world[child]-world[parent], world[child+1]-world[parent+1], world[child+2]-world[parent+2],
      world,parent,-1,local,child)
    compose(world,parent,-1,world,child,local)
  }
}

// Search uses the measured capsule-space pose. Interpolate parents and children
// in hierarchy space so a transition cannot collapse the limbs into the chord.
export function gaspPoseBlend(parents: number[]) {
  const outgoing = new Float32Array(parents.length*7)
  const incoming = new Float32Array(outgoing.length)
  return {
    capture(world: Float32Array) { parentSpace(world,outgoing,parents) },
    apply(world: Float32Array, fade: number) {
      if (fade>=1) return
      parentSpace(world,incoming,parents)
      for (let joint=0; joint<parents.length; joint++) {
        const i=joint*7, parent=parents[joint]*7
        const ax=outgoing[i], ay=outgoing[i+1], az=outgoing[i+2]
        const bx=incoming[i], by=incoming[i+1], bz=incoming[i+2]
        let x=ax+fade*(bx-ax), y=ay+fade*(by-ay), z=az+fade*(bz-az)
        const mixedLength=Math.hypot(x,y,z)
        if (parent>=0 && mixedLength>1e-6) {
          const length=Math.hypot(ax,ay,az)*(1-fade)+Math.hypot(bx,by,bz)*fade
          x*=length/mixedLength; y*=length/mixedLength; z*=length/mixedLength
        }
        const flip=outgoing[i+3]*incoming[i+3]+outgoing[i+4]*incoming[i+4]+
          outgoing[i+5]*incoming[i+5]+outgoing[i+6]*incoming[i+6]<0 ? -1 : 1
        for (let component=3; component<7; component++) {
          const c=i+component
          incoming[c]=outgoing[c]*(1-fade)+incoming[c]*fade*flip
        }
        const norm=Math.hypot(incoming[i+3],incoming[i+4],incoming[i+5],incoming[i+6]) || 1
        for (let component=3; component<7; component++) incoming[i+component]/=norm
        if (parent<0) {
          world[i]=x; world[i+1]=y; world[i+2]=z
          for (let component=3; component<7; component++) world[i+component]=incoming[i+component]
        } else {
          rotate(x,y,z,world,parent,1,world,i)
          world[i]+=world[parent]; world[i+1]+=world[parent+1]; world[i+2]+=world[parent+2]
          compose(world,parent,1,incoming,i,world)
        }
      }
    },
  }
}
