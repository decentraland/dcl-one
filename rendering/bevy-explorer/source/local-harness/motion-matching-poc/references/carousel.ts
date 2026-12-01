// CarouselDancing/motion-matching-demo, Demo/Scenes/main.unity.
// The portable database is exported by the original Unity feature builder.
export type CarouselData = {
  frames: number, dimensions: number, fixedDt: number, names: string[], parents: number[],
  start: number[], stop: number[], mean: number[], scale: number[], weights: number[],
  moving: number[], rest: number[]
}

const f = Math.fround
type Linear = {p: number,v: number,a: number}
type Angular = {y: number,w: number,av: number}
const zero = (): Linear => ({p:0,v:0,a:0})
function decay(damping: number, dt: number) {
  const h=f(damping*dt)
  return f(1/(1+h+f(.48)*h*h+f(.235)*h*h*h))
}
function advance(l: Linear, target: number, damping: number, dt: number) {
  const j0=f(l.v-target), j1=f(l.a+f(j0*damping))
  const e=decay(damping,dt), t=f(j1/damping**2)
  return {
    p:f(f(f(f(f(e*f(-t+f((-j0-f(j1*dt))/damping)))+t)+f(j0/damping))+f(target*dt))+l.p),
    v:f(f(e*f(j0+f(j1*dt)))+target),
    a:f(e*f(l.a-f(f(j1*damping)*dt)))
  }
}
function rotate(a: Angular, target: number, damping: number, dt: number): Angular {
  const half=f(f(target)*.5), ty=f(Math.sin(half)), tw=f(Math.cos(half))
  const dy=f(a.y*tw-a.w*ty), dw=Math.abs(f(a.w*tw+a.y*ty))
  const j0=Math.abs(dy)<1e-8 ? 2*dy : 2*f(f(Math.acos(Math.min(1,dw)))*f(dy/f(Math.sqrt(f(dy*dy)))))
  const j1=f(a.av+f(j0*damping)), e=decay(damping,dt)
  const angle=f(e*f(j0+f(j1*dt)))*.5
  const magnitude=f(Math.sqrt(f(angle*angle)))
  const uy=magnitude<1e-8 ? angle : f(f(f(Math.sin(magnitude))/magnitude)*angle), uw=f(Math.cos(magnitude))
  return {y:f(uw*ty+uy*tw), w:f(uw*tw-uy*ty), av:f(e*f(a.av-f(f(j1*damping)*dt)))}
}
function axis(current: number,target: number,dt: number) {
  if(current*target<0) current=0
  return f(current+Math.max(-3*dt,Math.min(3*dt,target-current)))
}
function orientation(a: Angular) {return Math.atan2(2*a.w*a.y,1-2*a.y*a.y)}

export function carouselPlayer(data: CarouselData, features: Float32Array, poses: Uint8Array) {
  const n=data.names.length, dims=data.dimensions, stride=data.moving.length*12+(n-1)*8
  if(dims!==27 || data.weights.some(w=>w!==1) || features.length!==data.frames*dims ||
    poses.byteLength!==data.frames*stride || data.parents[0]!==-1) throw Error('Invalid Carousel bank')
  const bytes=new DataView(poses.buffer,poses.byteOffset,poses.byteLength)
  const joints=data.names.map((name,j)=>({name,parent:data.parents[j]}))
  const state=new Float32Array(7+n*3), orientations=new Float32Array(n*4), path=new Float32Array(12)
  const moving=data.names.map((_,i)=>data.moving.indexOf(i))
  const query=new Float32Array(dims), dirs=new Float32Array(8)
  const dt=data.fixedDt
  const settings={speed:10,velocityHalfLife:.27,rotationHalfLife:.27,predictionDistance:40,searchInterval:.1}
  let frame=0, searches=0, x=zero(), z=zero(), r:Angular={y:0,w:1,av:0}
  let horizontal=0,vertical=0,timer=f(settings.searchInterval)

  // Adjacent mocap samples are strongly correlated. An interval per feature is a
  // lower bound for every candidate in the block, preserving the native winner.
  const block=32, blocks=Math.ceil(data.frames/block)
  const low=new Float32Array(blocks*dims).fill(Infinity)
  const high=new Float32Array(blocks*dims).fill(-Infinity)
  for(let i=0;i<data.frames;i++){
    const offset=Math.floor(i/block)*dims
    for(let k=0;k<dims;k++){
      const v=features[i*dims+k]
      if(v<low[offset+k]) low[offset+k]=v
      if(v>high[offset+k]) high[offset+k]=v
    }
  }
  function distance(row:number,limit:number) {
    let sum=0
    for(let k=0;k<dims;k++){
      const d=f(query[k]-features[row*dims+k])
      sum=f(sum+f(d*d))
      if(sum>=limit) break
    }
    return sum
  }
  function select(next: number) {
    for(let k=0;k<15;k++){
      const raw=f(f(features[frame*dims+k]*data.scale[k])+data.mean[k])
      query[k]=f(f(raw-data.mean[k])/data.scale[k])
    }
    const sin=2*r.w*r.y,cos=1-2*r.y*r.y
    const put=(i:number,v:number)=>{query[i]=f(f(f(v)-data.mean[i])/data.scale[i])}
    for(let j=0;j<3;j++){
      // Unity's query uses predictions 0, 1, 2 while the baked features sample 20, 40, 60.
      const dx=path[3*j]-x.p,dz=path[3*j+2]-z.p
      put(15+j*2,cos*dx-sin*dz); put(16+j*2,sin*dx+cos*dz)
      put(21+j*2,cos*dirs[2*j]-sin*dirs[2*j+1]); put(22+j*2,sin*dirs[2*j]+cos*dirs[2*j+1])
    }
    let best=next, cost=distance(best,Infinity)
    for(let b=0;b<blocks;b++){
      let bound=0
      for(let k=0;k<dims;k++){
        const i=b*dims+k,d=f(Math.max(0,low[i]-query[k],query[k]-high[i]))
        bound=f(bound+f(d*d))
        if(bound>=cost) break
      }
      if(bound>=cost) continue
      for(let i=b*block,end=Math.min(data.frames,i+block);i<end;i++){
        const d=distance(i,cost)
        if(d<cost) {best=i;cost=d}
      }
    }
    return best
  }
  function pose() {
    state.set([x.p,z.p,orientation(r),x.v,z.v,frame,searches,x.p,0,z.p])
    orientations.set([0,r.y,0,r.w])
    const base=frame*stride, qbase=base+data.moving.length*12
    for(let j=1;j<n;j++){
      const parent=data.parents[j], p=7+parent*3, out=7+j*3, q=parent*4, loc=qbase+(j-1)*8
      const a=orientations[q],b=orientations[q+1],c=orientations[q+2],d=orientations[q+3]
      const pos=base+12*moving[j]
      const px=moving[j]<0 ? data.rest[3*j] : bytes.getFloat32(pos,true)
      const py=moving[j]<0 ? data.rest[3*j+1] : bytes.getFloat32(pos+4,true)
      const pz=moving[j]<0 ? data.rest[3*j+2] : bytes.getFloat32(pos+8,true)
      const tx=2*(b*pz-c*py),ty=2*(c*px-a*pz),tz=2*(a*py-b*px)
      state[out]=state[p]+px+d*tx+b*tz-c*ty
      state[out+1]=state[p+1]+py+d*ty+c*tx-a*tz
      state[out+2]=state[p+2]+pz+d*tz+a*ty-b*tx
      const lx=bytes.getInt16(loc,true)/32767,ly=bytes.getInt16(loc+2,true)/32767
      const lz=bytes.getInt16(loc+4,true)/32767,lw=bytes.getInt16(loc+6,true)/32767
      const scale=1/Math.hypot(lx,ly,lz,lw)
      orientations[j*4]=scale*(d*lx+a*lw+b*lz-c*ly)
      orientations[j*4+1]=scale*(d*ly+b*lw+c*lx-a*lz)
      orientations[j*4+2]=scale*(d*lz+c*lw+a*ly-b*lx)
      orientations[j*4+3]=scale*(d*lw-a*lx-b*ly-c*lz)
    }
  }
  function reset(yaw=0) {
    x=zero();z=zero();r={y:f(Math.sin(yaw/2)),w:f(Math.cos(yaw/2)),av:0}
    frame=searches=horizontal=vertical=0;timer=f(settings.searchInterval);path.fill(0);pose()
  }
  function step(right:number,forward:number,cameraYaw=0) {
    horizontal=axis(horizontal,right,dt);vertical=axis(vertical,forward,dt)
    const length=Math.hypot(horizontal,vertical)

    const cs=Math.cos(cameraYaw),sn=Math.sin(cameraYaw)
    const sx=length ? f(horizontal/f(length)) : 0,sz=length ? f(vertical/f(length)) : 0
    const gx=f(cs*sx+sn*sz),gz=f(cs*sz-sn*sx)
    const cos=1-f(r.y*2*r.y),sin=f(r.w*f(2*r.y)),magnitude=f(Math.max(Math.abs(horizontal),Math.abs(vertical))*settings.speed)
    const lx=f(f(cos*gx-sin*gz)*magnitude),lz=f(f(cos*gz+sin*gx)*magnitude)
    const vx=f(cos*lx+sin*lz), vz=f(cos*lz-sin*lx)
    const magnitudeWorld=f(Math.hypot(vx,vz))
    let target=magnitudeWorld>1e-5 ? f(Math.atan2(f(vx/magnitudeWorld),f(vz/magnitudeWorld))) : cameraYaw
    // AngleAxis receives Mathf.Atan2 converted to degrees then back to radians in Unity.
    target=f(f(f(f(target)*f(180/Math.PI))/180)*f(Math.PI))
    const damping=f(2*f(Math.LN2)/f(f(settings.velocityHalfLife)+f(.00001)))
    const turnDamping=f(2*f(Math.LN2)/f(f(settings.rotationHalfLife)+f(.00001)))
    const ahead=f(dt*settings.predictionDistance)
    let px=x,pz=z
    for(let j=0;j<4;j++){
      const rotation=j ? rotate(r,target,damping,f(j*ahead)) : r
      dirs[j*2]=2*rotation.w*rotation.y; dirs[j*2+1]=1-2*rotation.y*rotation.y
      if(j){px=advance(px,vx,damping,ahead);pz=advance(pz,vz,damping,ahead)}
      path[3*j]=px.p;path[3*j+2]=pz.p
    }
    const range=data.stop.findIndex(stop=>frame<stop),next=Math.min(frame+1,data.stop[range]-1)
    if(timer>0) timer=f(timer-dt)
    if(next===frame || timer<=0){frame=select(next);searches++;timer=f(settings.searchInterval)}
    x=advance(x,vx,damping,dt);z=advance(z,vz,damping,dt);r=rotate(r,target,turnDamping,dt)
    if(++frame>=data.frames){frame=data.frames-1;timer=0}
    pose()
  }
  reset()
  return {state,orientations,path,joints,settings,step,reset}
}
