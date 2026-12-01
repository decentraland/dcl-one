// Open 3D Engine MotionMatching gem, ControllableCharacter graph (EMotionFX).
type Node = {median?:number,children?:(Node|null)[],rows?:number[]}
type Joint = {name:string,parent:number,bind:number[],base:number[],offsets:number[]}
type Clip = {name:string,first:number,count:number,duration:number}
export type O3deData = {format:number,joints:Joint[],clips:Clip[],stride:number,tree:Node,costs:number[],gapFrames?:number[],
  graph:{lowestCostSearchFrequency:number},trajectory:{pastTimeRange:number,futureTimeRange:number,pastCostFactor:number,futureCostFactor:number}}
const f=Math.fround, dims=59, rowWidth=61
const wrap=(v:number)=>Math.atan2(Math.sin(v),Math.cos(v))
const clamp=(x:number,min:number,max:number)=>Math.max(min,Math.min(max,x))
const mix=(a:number,b:number,t:number)=>a+t*(b-a)
export function o3deSearch(data:O3deData,features:Float32Array) {
  const rowCount=features.length/rowWidth
  if(!Number.isInteger(rowCount)||data.costs.length!==5)throw Error('Invalid O3DE feature bank')
  function candidates(q:Float32Array){
    let node=data.tree,depth=0
    while(node.children){
      const side=q[44+depth]<=node.median! ? 0:1
      if(!node.children[side])break
      node=node.children[side]!; depth++
    }
    if(!node.rows?.length)throw Error('Empty O3DE KD bucket')
    return node.rows
  }
  function trajectory(q:Float32Array,row:number,start:number,step:number,count:number){
    let cost=0,dx=0,dy=0
    for(let j=0;j<count;j++){
      const k=start+step*j,p=row+k,x=features[p]-q[k],y=features[p+1]-q[k+1]
      if(j){
        const ax=features[p+2],ay=features[p+3],bx=q[k+2],by=q[k+3]
        const norm=Math.sqrt((ax*ax+ay*ay)*(bx*bx+by*by))
        const angle=norm ? Math.abs(1-(ax*bx+ay*by)/norm) : 0
        cost+=Math.sqrt(x*x+y*y)+Math.hypot(x-dx,y-dy)+angle
      }
      dx=x;dy=y
    }
    return cost
  }
  function search(q:Float32Array){
    let row=0,cost=Infinity
    const ids=candidates(q)
    for(const id of ids){
      const at=id*rowWidth
      if(features[at+60]>=data.clips[features[at+59]].duration-1)continue
      let value=0
      for(let i=0;i<5;i++){
        const k=44+3*i,a=features[at+k]-q[k],b=features[at+k+1]-q[k+1],c=features[at+k+2]-q[k+2]
        value+=(a*a+b*b+c*c)*data.costs[i]
      }
      if(value>=cost)continue
      value+=trajectory(q,at,12,-4,4)*data.trajectory.pastCostFactor
      if(value>=cost)continue
      value+=trajectory(q,at,20,4,6)*data.trajectory.futureCostFactor
      if(value<cost){row=id;cost=value}
    }
    return {row,cost,candidates:ids.length}
  }
  return {search,candidates}
}

export function o3dePlayer(meta:O3deData,features:Float32Array,poses:Uint8Array) {
  const {joints,clips,stride}=meta
  const size=joints.length
  const poseCount=clips[clips.length-1].first+clips[clips.length-1].count
  const gapStart=stride*poseCount
  if(meta.format!==1 || features.length%rowWidth || poses.length!==gapStart+(meta.gapFrames?.length??0)*60)throw Error('Invalid Rin bank')
  const bytes=new DataView(poses.buffer,poses.byteOffset,poses.byteLength)
  const matcher=o3deSearch(meta,features),rows=features.length/rowWidth
  const poseFeatures=new Int32Array(poseCount)
  for(let r=0;r<rows;r++){
    const offset=r*rowWidth,take=features[offset+59],time=features[offset+60]
    poseFeatures[clips[take].first+Math.round(time*30)]=r+1
  }
  for(const [i,dense] of (meta.gapFrames??[]).entries())poseFeatures[dense]=-1-i
  const state=new Float32Array(7+size*3),orientations=new Float32Array(size*4),path=new Float32Array(12)
  const query=new Float32Array(dims),world=new Float32Array(size*10)
  const root=joints.findIndex(j=>j.name==='root')
  const settings={targetDistance:6,searchFrequency:meta.graph.lowestCostSearchFrequency,positionBias:2,rotationBias:3}
  const inputTick=f(1/60)
  const aPose=new Float32Array(10),bPose=new Float32Array(10)
  const rootA=new Float32Array(10),rootB=new Float32Array(10)
  const history=new Float32Array(64*4)
  let historyIndex=0,actorX=0,actorY=0,heading=0,age=0,blendAge=0,weight=1
  let spawnYaw=0,worldCos=1,worldSin=0,halfCos=1,halfSin=0
  let take=0,time=0,prevTake=0,prevTime=0,selection=-1,switches=0
  let count=0,cost=0,firstExtract=true
  type Span={a:number,b:number,t:number}
  function span(clip:number,time:number):Span {
    const c=clips[clip],key=clamp(time*30,0,c.count-1),start=Math.floor(key)
    return {a:(c.first+start)*stride,b:(c.first+Math.min(start+1,c.count-1))*stride,t:key-start}
  }
  function readPose(j:number,s:Span,res:Float32Array){
    const {offsets,base}=joints[j], [p,q,scale]=offsets
    for(let k=0;k<3;k++){
      res[k]=p<0?base[k]:mix(bytes.getFloat32(s.a+p+k*4,true),bytes.getFloat32(s.b+p+k*4,true),s.t)
      res[7+k]=scale<0?base[7+k]:mix(bytes.getFloat32(s.a+scale+k*4,true),bytes.getFloat32(s.b+scale+k*4,true),s.t)
    }
    if(q<0){for(let k=3;k<7;k++)res[k]=base[k];return}
    let dot=0
    for(let k=0;k<4;k++)dot+=bytes.getInt16(s.a+q+k*2,true)*bytes.getInt16(s.b+q+k*2,true)
    const sign=dot<0?-1:1
    for(let k=0;k<4;k++)res[k+3]=mix(bytes.getInt16(s.a+q+k*2,true),sign*bytes.getInt16(s.b+q+k*2,true),s.t)/32767
    const norm=Math.hypot(res[3],res[4],res[5],res[6])
    for(let k=3;k<7;k++)res[k]/=norm
  }
  function blend(a:Float32Array,b:Float32Array,t:number){
    let dot=0
    for(let k=3;k<7;k++)dot+=a[k]*b[k]
    const sign=dot<0?-1:1
    for(let k=0;k<10;k++)a[k]=mix(a[k],(k>=3&&k<7?sign:1)*b[k],t)
    const norm=Math.hypot(a[3],a[4],a[5],a[6]);for(let k=3;k<7;k++)a[k]/=norm
  }
  function emitPose(){
    const current=span(take,time),previous=span(prevTake,prevTime),sin=Math.sin(heading/2),cos=Math.cos(heading/2)
    for(let j=0;j<size;j++){
      const parent=joints[j].parent,i=j*10,h=parent*10
      if(selection<0)aPose.set(joints[j].bind)
      else {
        readPose(j,current,aPose)
        if(weight<1){readPose(j,previous,bPose);blend(aPose,bPose,1-weight)}
      }
      if(j===root){aPose[0]=aPose[1]=0;aPose[3]=aPose[4]=aPose[5]=0;aPose[6]=1}
      const x=parent<0?0:world[h+3],y=parent<0?0:world[h+4],z=parent<0?sin:world[h+5],w=parent<0?cos:world[h+6]
      const px=aPose[0]*(parent<0?1:world[h+7]),py=aPose[1]*(parent<0?1:world[h+8]),pz=aPose[2]*(parent<0?1:world[h+9])
      const tx=2*(y*pz-z*py),ty=2*(z*px-x*pz),tz=2*(x*py-y*px)
      world[i]=(parent<0?actorX:world[h])+px+w*tx+y*tz-z*ty
      world[i+1]=(parent<0?actorY:world[h+1])+py+w*ty+z*tx-x*tz
      world[i+2]=(parent<0?0:world[h+2])+pz+w*tz+x*ty-y*tx
      const a=aPose[3],b=aPose[4],c=aPose[5],d=aPose[6]
      world[i+3]=w*a+x*d+y*c-z*b;world[i+4]=w*b+y*d+z*a-x*c
      world[i+5]=w*c+z*d+x*b-y*a;world[i+6]=w*d-x*a-y*b-z*c
      for(let k=7;k<10;k++)world[i+k]=aPose[k]*(parent<0?1:world[h+k])
      const pp=7+3*j,qq=4*j
      state[pp]=worldCos*world[i]+worldSin*world[i+1]
      state[pp+1]=world[i+2]
      state[pp+2]=worldCos*world[i+1]-worldSin*world[i]
      orientations[qq]=-halfCos*world[i+3]-halfSin*world[i+4]
      orientations[qq+1]=-halfCos*world[i+5]+halfSin*world[i+6]
      orientations[qq+2]=-halfCos*world[i+4]+halfSin*world[i+3]
      orientations[qq+3]=halfCos*world[i+6]+halfSin*world[i+5]
    }
  }
  function rootDelta(take:number,now:number,dt:number){
    readPose(root,span(take,Math.max(0,now-dt)),rootA);readPose(root,span(take,now),rootB)
    const old=2*Math.atan2(rootA[5],rootA[6]),next=2*Math.atan2(rootB[5],rootB[6]),d=wrap(next-old)
    const first=firstExtract?span(take,0):null
    const dx=rootB[0]-rootA[0],dy=rootB[1]-rootA[1]
    const a=heading-old,cs=Math.cos(a),sn=Math.sin(a)
    if(first)readPose(root,first,rootA)
    return [cs*dx-sn*dy,sn*dx+cs*dy,d+(first?2*Math.atan2(rootA[5],rootA[6]):0)]
  }
  function poseQuery() {
    const c=clips[take],last=c.first+c.count-1
    let a=c.first+clamp(Math.floor(time*30),0,c.count-1),b=Math.min(last,a+1)
    // Version-one banks without the gap table keep their original sparse interpolation.
    while(a>c.first && !poseFeatures[a])a--
    while(b<last && !poseFeatures[b])b++
    if(!poseFeatures[a])a=b
    if(!poseFeatures[b])b=a
    const ia=poseFeatures[a],ib=poseFeatures[b]
    const keyTime=(dense:number,entry:number)=>entry>0?features[(entry-1)*rowWidth+60]:Math.min(c.duration,(dense-c.first)/30)
    const start=keyTime(a,ia),duration=keyTime(b,ib)-start,t=duration>0?clamp((time-start)/duration,0,1):0
    const feature=(entry:number,k:number)=>entry>0?features[(entry-1)*rowWidth+44+k]:
      bytes.getFloat32(gapStart+((-entry-1)*15+k)*4,true)
    for(let k=0;k<15;k++)query[44+k]=mix(feature(ia,k),feature(ib,k),t)
  }
  function trajectory(right:number,forward:number,cameraYaw:number){
    const cs=Math.cos(heading),sn=Math.sin(heading),fx=-sn,fy=cs
    historyIndex=(historyIndex+1)%64
    history.set([actorX,actorY,fx,fy],historyIndex*4)
    function put(k:number,x:number,y:number,dx:number,dy:number){
      query[k]=cs*(x-actorX)+sn*(y-actorY);query[k+1]=cs*(y-actorY)-sn*(x-actorX)
      query[k+2]=cs*dx+sn*dy;query[k+3]=cs*dy-sn*dx
    }
    for(let j=0;j<4;j++){
      const t=(64+historyIndex-j*meta.trajectory.pastTimeRange/(3*inputTick))%64,a=Math.floor(t)*4,b=((Math.floor(t)+1)%64)*4,w=t-Math.floor(t)
      put((3-j)*4,mix(history[a],history[b],w),mix(history[a+1],history[b+1],w),mix(history[a+2],history[b+2],w),mix(history[a+3],history[b+3],w))
    }
    const cy=Math.cos(cameraYaw),sy=Math.sin(cameraYaw)
    const gx=(cy*right+sy*forward)*settings.targetDistance,gy=(cy*forward-sy*right)*settings.targetDistance
    const distance=Math.hypot(gx,gy),dead=Math.abs(gx)<.2&&Math.abs(gy)<.2
    const angle=dead?0:Math.atan2(-gx,gy)
    let px=actorX,py=actorY,dx=fx,dy=fy
    for(let j=0;j<6;j++){
      const t=j/5
      if(dead){px=actorX+t*gx;py=actorY+t*gy;dx=0;dy=1}
      else if(j){
        const w=1-(1-t)**settings.positionBias,step=distance/meta.trajectory.futureTimeRange/5
        px+=mix(dx,gx/distance,w)*step;py+=mix(dy,gy/distance,w)*step
        const rot=heading+wrap(angle-heading)*(1-(1-t)**settings.rotationBias)
        dx=-Math.sin(rot);dy=Math.cos(rot)
      }
      put(20+j*4,px,py,dx,dy)
      if(j===1||j===3||j===5){
        const i=j-1,x=px-actorX,y=py-actorY
        path[i]=worldCos*x+worldSin*y;path[i+1]=worldCos*y-worldSin*x
      }
    }
  }
  function reset(yaw=0){
    actorX=actorY=age=blendAge=time=take=prevTime=prevTake=switches=0
    // The source level and its idle trajectory both start facing +Y.
    // Keep its history in spawn-local axes and map outputs into SDK space.
    spawnYaw=yaw;worldCos=Math.cos(yaw);worldSin=Math.sin(yaw)
    halfCos=Math.cos(yaw/2);halfSin=Math.sin(yaw/2)
    heading=0;weight=1;selection=-1;firstExtract=true
    for(let j=0;j<64;j++)history.set([0,0,0,1],4*j)
    state.fill(0);state[2]=yaw;path.fill(0);query.fill(0);emitPose()
  }
  function step(right:number,forward:number,cameraYaw=0,dt=inputTick){
    trajectory(right,forward,cameraYaw-spawnYaw)
    time=f(Math.min(clips[take].duration,time+dt));prevTime=f(Math.min(clips[prevTake].duration,prevTime+dt))
    age=f(age+dt)
    const interval=f(1/settings.searchFrequency)
    if(weight<1){blendAge=f(blendAge+dt);weight=Math.min(1,blendAge/interval)}
    if(age>=interval){
      poseQuery()
      const result=matcher.search(query),r=result.row*rowWidth,nextTake=features[r+59],nextTime=features[r+60]
      count=result.candidates;cost=result.cost
      const initial=selection<0?0:selection,same=features[initial*rowWidth+59]===nextTake && Math.abs(time-nextTime)<.1
      if(result.row!==initial && !same){
        prevTake=take;prevTime=time;take=nextTake;time=nextTime;selection=result.row;switches++
        blendAge=weight=0
      }
      age=0
    }
    let vx=0,vy=0,turn=0
    if(selection>=0){
      const curr=rootDelta(take,time,dt),prev=weight<1?rootDelta(prevTake,prevTime,dt):curr
      // PostUpdate's extraction blend has the opposite argument order to Output's pose blend.
      const delta=weight<=0?prev:weight>=1?curr:[mix(curr[0],prev[0],weight),mix(curr[1],prev[1],weight),mix(curr[2],prev[2],weight)]
      vx=delta[0]/dt;vy=delta[1]/dt;turn=delta[2]
      firstExtract=false;actorX+=delta[0];actorY+=delta[1];heading=wrap(heading+turn)
    }
    state.set([worldCos*actorX+worldSin*actorY,worldCos*actorY-worldSin*actorX,wrap(spawnYaw-heading),
      worldCos*vx+worldSin*vy,worldCos*vy-worldSin*vx,
      clips[take].first+Math.min(clips[take].count-1,time*30),switches])
    emitPose()
  }
  reset()
  return {state,orientations,path,joints,settings,query,step,reset,get take(){return take},get clipTime(){return time},
    get previousTake(){return prevTake},get previousTime(){return prevTime},get blendWeight(){return weight},
    get selectedRow(){return selection},get candidates(){return count},get searchCost(){return cost}}
}
