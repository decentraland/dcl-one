import { orpanCore, type CoreMeta } from './orpan-core.mjs'
import {fitOrpanFade} from './orpan-fade.ts'

export function orpanPlayer(meta:CoreMeta, data:Uint8Array) {
  const core=orpanCore(meta,data)
  const {P,S,R,ctrlPredict,setInput,sim,restart} = core
  let fittedFade=Number(P.half)*1.67835/(2*Math.LN2)
  const joints = meta.SYN.names.map((name,i)=>({name,parent:meta.SYN.parent[i]}))
  const state = new Float32Array(7+3*S.nb)
  const orientations = new Float32Array(4*S.nb)
  const path = new Float32Array(12)
  function snapshot() {
    state[0] = R.disp[0]
    state[1] = R.disp[2]
    state[2] = S.th[R.cf]+R.yaw
    state[5] = R.cf+R.ph
    state[6] = R.sw
    state.set(R.disp,7)
    const hy = Math.sin(R.yaw/2), hw = Math.cos(R.yaw/2)
    for (let i=0;i<S.nb;i++) {
      const a = 4*(R.cf*S.nb+i), b = 4*(Math.min(R.cf+1,S.N-1)*S.nb+i)
      const q = S.Q
      const dot = q[a]*q[b]+q[a+1]*q[b+1]+q[a+2]*q[b+2]+q[a+3]*q[b+3]
      const angle = Math.acos(Math.min(1,Math.abs(dot)))
      const sin = Math.sin(angle)
      const u = sin<1e-5 ? 1-R.ph : Math.sin((1-R.ph)*angle)/sin
      const v = (dot<0 ? -1 : 1)*(sin<1e-5 ? R.ph : Math.sin(R.ph*angle)/sin)
      const x=u*q[a]+v*q[b], y=u*q[a+1]+v*q[b+1], z=u*q[a+2]+v*q[b+2], w=u*q[a+3]+v*q[b+3]
      orientations[4*i]=hw*x+hy*z
      orientations[4*i+1]=hw*y+hy*w
      orientations[4*i+2]=hw*z-hy*x
      orientations[4*i+3]=hw*w-hy*y
    }
    const predicted = ctrlPredict(), c=Math.cos(state[2]), s=Math.sin(state[2])
    for (let i=0;i<3;i++) {
      const k=15+4*i
      const x=S.F[R.cf*S.D+k]*S.sd[2]+S.mean[k], z=S.F[R.cf*S.D+k+1]*S.sd[2]+S.mean[k+1]
      path[2*i]=predicted[i].x
      path[2*i+1]=predicted[i].z
      path[6+2*i]=x*c+z*s
      path[7+2*i]=-x*s+z*c
    }
  }
  snapshot()
  return {state,orientations,path,joints,settings:P,mannequin:meta.mannequin,
    get clipName() { return meta.source.names2[S.ci[R.cf]] },
    get speed() { return R.warp },
    get fittedFade() {return fittedFade},
    reset() { restart(); fittedFade=Number(P.half)*1.67835/(2*Math.LN2); snapshot(); state[3]=state[4]=0 },
    step(x:number,z:number,run:boolean,turn=0) {
      const ox=R.disp[0], oz=R.disp[2]
      const previousFrame=R.cf+R.ph,previousSpeed=R.warp,previousSwitch=R.sw
      setInput(x,z,run,turn)
      sim(1/60)
      if (R.sw!==previousSwitch) fittedFade=fitOrpanFade(core,previousFrame,previousSpeed)
      snapshot()
      state[3]=(R.disp[0]-ox)*60
      state[4]=(R.disp[2]-oz)*60
    },
  }
}
