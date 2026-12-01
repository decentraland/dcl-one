import type { orpanCore } from './orpan-core.mjs'

// Bevy advances the outgoing clip during a linear crossfade. The native
// mannequin instead advances the incoming clip and decays a position and
// velocity offset. Approximate that spring with the available clip controls.
export function fitOrpanFade(core:ReturnType<typeof orpanCore>,outgoing:number,previousSpeed:number) {
  const {S,R,P}=core
  if (!P.inert) return 0
  const rate=30, stride=S.nb*3
  const half=Number(P.half)*(R.hl || 1), damping=2*Math.LN2/half
  const nominal=1.67835/damping
  const options=[0,nominal*.25,nominal*.5,nominal*.75,nominal,nominal*1.5,nominal*2]
  const cost=new Float64Array(options.length)
  // Signed heights are independent of the capsule's yaw and translation.
  // Include upper body to keep a hand gesture continuous through an idle cut.
  const joints=[0,5,9,13,15,16,17,19,20,21]
  const read=(frame:number,channel:number)=>{
    const i=Math.min(S.N-1,Math.floor(frame)), j=Math.min(i+1,S.N-1)
    const a=S.P[i*stride+channel]
    return a+(S.P[j*stride+channel]-a)*(frame-i)
  }
  for (let sample=1;sample<=12;sample++) {
    const t=sample*Math.min(.5,2.5*nominal)/12
    const e=Math.exp(-damping*t)
    for (const joint of joints) {
      const k=joint*3+1
      const before=read(outgoing+(t+1/60)*rate*previousSpeed,k)
      const after=read(R.cf+R.ph+t*rate*R.warp,k)
      const target=after+e*(R.off[k]+(R.vel[k]+damping*R.off[k])*t)
      for (let i=0;i<options.length;i++) {
        const a=options[i] ? Math.min(1,(t+1/60)/options[i]) : 1
        cost[i]+=(before+(after-before)*a-target)**2
      }
    }
  }
  let best=0
  for(let i=1;i<cost.length;i++) if(cost[i]<cost[best]) best=i
  return options[best]
}
