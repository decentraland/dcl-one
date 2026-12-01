export type GaspPlanarToe = {x:number,y:number,z:number,yaw:number}

export type GaspFootPinSettings = {
  contactThreshold:number
  blendOutSeconds:number
  radiusCm:number
  maxYawRadians:number
}

const angle = (yaw:number)=>Math.atan2(Math.sin(yaw),Math.cos(yaw))

/** Flat-ground pin target from the stock biped RigVM graph, in Unreal world centimetres. */
export function createGaspPlanarFootPin(settings:Readonly<GaspFootPinSettings>) {
  if (!(settings.contactThreshold>=0 && settings.contactThreshold<=1) ||
      !(settings.blendOutSeconds>=0 && settings.radiusCm>=0 && settings.maxYawRadians>=0)) {
    throw new RangeError('Invalid GASP foot pin settings')
  }
  const pinned = {x:0,y:0,z:0,yaw:0}
  const pinAnimation = {x:0,y:0,z:0,yaw:0}
  const target = {x:0,y:0,z:0,yaw:0}
  let locked=false, weight=0

  function reset() {
    locked=false
    weight=0
  }

  function evaluate(animated:Readonly<GaspPlanarToe>) {
    if (weight>.99) {
      Object.assign(target,pinned)
    } else {
      const alpha=weight<.5 ? 4*weight**3 : 1-4*(1-weight)**3
      target.x=animated.x+(pinned.x-pinAnimation.x)*alpha
      target.y=animated.y+(pinned.y-pinAnimation.y)*alpha
      target.yaw=angle(animated.yaw+angle(pinned.yaw-animated.yaw)*alpha)
    }
    target.z=animated.z
    return target
  }

  function step(animated:Readonly<GaspPlanarToe>, contact:number, enabled:boolean, dt:number) {
    const wantsLock=enabled && contact>=settings.contactThreshold
    if(locked){
      if(wantsLock){
        Object.assign(pinAnimation,animated)
        const dx=pinned.x-animated.x,dy=pinned.y-animated.y
        const distance=Math.hypot(dx,dy)
        const radius=distance>settings.radiusCm?settings.radiusCm/distance:1
        pinned.x=animated.x+radius*dx
        pinned.y=animated.y+radius*dy
        pinned.z=animated.z
        const limit=settings.maxYawRadians
        const difference=angle(pinned.yaw-animated.yaw)
        pinned.yaw=angle(animated.yaw+Math.max(-limit,Math.min(limit,difference)))
      }else{
        locked=false
      }
    }else if(wantsLock && weight<=.5){
      Object.assign(pinned,weight<=.01?animated:evaluate(animated))
      Object.assign(pinAnimation,animated)
      locked=true
      weight=1
    }else{
      weight=settings.blendOutSeconds<=.0001||weight<.001?0:weight*(1-Math.min(1,dt/settings.blendOutSeconds))
    }
    return evaluate(animated)
  }

  return {reset,step,get locked(){return locked},get weight(){return weight}}
}
