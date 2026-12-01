import {carouselPlayer,type CarouselData} from './carousel.ts'

// Unity imports Holden's mocap mirrored on X. Undo that mirror for the
// original skin, then rotate the world 180° to align the native and SDK camera.
export function carouselAvatar(meta:CarouselData,features:Float32Array,poses:Uint8Array) {
  const native=carouselPlayer(meta,features,poses)
  const state=new Float32Array(native.state.length)
  const orientations=new Float32Array(native.orientations.length)
  const path=new Float32Array(12)
  function update() {
    const src=native.state
    state.set(src)
    state[1]=-src[1]
    state[2]=Math.PI-src[2]
    state[4]=-src[4]
    for(let j=0;j<native.joints.length;j++) {
      state[9+j*3]=-src[9+j*3]
      const i=j*4,q=native.orientations
      orientations[i]=-q[i+2]
      orientations[i+1]=q[i+3]
      orientations[i+2]=-q[i]
      orientations[i+3]=q[i+1]
    }
    for(let j=0;j<3;j++) {
      path[2*j]=native.path[3*(j+1)]-src[0]
      path[2*j+1]=src[1]-native.path[3*(j+1)+2]
    }
  }
  update()
  return {state,orientations,nativeOrientations:native.orientations,path,joints:native.joints,settings:native.settings,dt:meta.fixedDt,
    reset(yaw:number) { native.reset(yaw); update() },
    step(right:number,forward:number,cameraYaw:number) {native.step(right,forward,cameraYaw);update()},
  }
}
