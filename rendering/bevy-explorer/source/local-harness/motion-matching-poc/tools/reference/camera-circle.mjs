// LOCOMOTION format 2 interpolates yaw, so holding W traverses every heading.
export const cameraCircle={
  format:2,id:'circle-camera',fps:60,camera_yaw:0,settle:1,duration:4.7,
  events:[{t:0,fwd:1,right:0},{t:4.2,fwd:0,right:0}],
  camera:[0,90,180,-90,0].map((yaw,i)=>({t:1.10+.59*i,yaw})),
}
export function cameraYawAt(scenario,time) {
  const keys=scenario.camera
  if(!keys?.length)return scenario.camera_yaw??0
  const next=keys.findIndex(k=>k.t>time)
  if(next===0)return keys[0].yaw
  if(next<0)return keys.at(-1).yaw
  const a=keys[next-1],b=keys[next],arc=(b.yaw-a.yaw+540)%360-180
  return a.yaw+arc*(time-a.t)/(b.t-a.t)
}
export function godotCameraCircle(){
  const events=[]
  for(let i=0;i<=Math.round(cameraCircle.events[1].t*60);i++){
    const t=i/60,angle=cameraYawAt(cameraCircle,t)*Math.PI/180
    const on=t<cameraCircle.events[1].t
    events.push({t,right:on?Math.sin(angle):0,fwd:on?Math.cos(angle):0})
  }
  return {...cameraCircle,format:1,camera:undefined,events}
}
