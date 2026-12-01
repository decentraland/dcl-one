import { engine, Transform, GltfContainer, GltfNode, GltfContainerLoadingState, GltfNodeState,
  GltfNodeStateValue, VisibilityComponent, type Entity } from '@dcl/sdk/ecs'
import {Quaternion, Vector3} from '@dcl/sdk/math'

export type CarouselBind = {name:string,parent:number,offset:number[],local:number[],source:number,correction:number[]}[]
const vec=([x,y,z]:number[])=>({x,y,z})
const quat=([x,y,z,w]:number[])=>({x,y,z,w})

// Unity's source scene drives world orientation through two orthogonal source axes.
// The exported correction maps the Ch24 target axes into those source axes.
export function carouselSkinPose(data:CarouselBind) {
  const chain=data.map(b=>({...b,offset:vec(b.offset),local:quat(b.local),correction:quat(b.correction)}))
  const positions=chain.map(()=>Vector3.Zero()), rotations=chain.map(()=>Quaternion.Identity())
  function update(source:Float32Array) {
    for(let j=0;j<chain.length;j++){
      const b=chain[j]
      positions[j]=b.parent<0 ? Vector3.Zero() :
        Vector3.add(positions[b.parent],Vector3.rotate(b.offset,rotations[b.parent]))
      if(b.source>=0){
        const k=4*b.source
        const q={x:source[k],y:source[k+1],z:source[k+2],w:source[k+3]}
        rotations[j]=Quaternion.multiply(q,b.correction)
      } else rotations[j]=b.parent<0 ? b.local : Quaternion.multiply(rotations[b.parent],b.local)
    }
  }
  return {positions,rotations,update}
}

export function carouselSkin(parent:Entity,bind:CarouselBind) {
  const model=engine.addEntity()
  Transform.create(model,{parent})
  GltfContainer.create(model,{src:'assets/CarouselCh24.glb'})
  VisibilityComponent.create(model,{visible:false})
  const pose=carouselSkinPose(bind)
  const animated=bind.map((b,j)=>({b,j})).filter(({b})=>b.source>=0)
  const entities:Entity[]=[]
  let ready=false
  return {
    update(source:Float32Array){
      if(!entities.length){
        const paths=GltfContainerLoadingState.getOrNull(model)?.nodePaths??[]
        const matches=animated.map(({b})=>paths.find(path=>path.split('/').pop()===b.name))
        if(matches.some(path=>!path))return false
        for(const path of matches){
          const e=engine.addEntity()
          Transform.create(e,{parent:model})
          GltfNode.create(e,{path:path!})
          entities.push(e)
        }
      }
      if(!ready){
        ready=entities.every(e=>GltfNodeState.getOrNull(e)?.state===GltfNodeStateValue.GNSV_READY)
        if(!ready)return false
        VisibilityComponent.getMutable(model).visible=true
        console.log('[mm-references] original Carousel Ch24 skin ready')
      }
      pose.update(source)
      for(let i=0;i<entities.length;i++){
        const j=animated[i].j,t=Transform.getMutable(entities[i])
        t.position=pose.positions[j]
        t.rotation=pose.rotations[j]
      }
      return true
    },
    readPose(){
      return animated.map(({b},i)=>{
        const {position,rotation}=Transform.get(entities[i])
        return [b.name,position.x,position.y,position.z,rotation.x,rotation.y,rotation.z,rotation.w] as const
      })
    },
    dispose(){for(const e of entities)engine.removeEntity(e);engine.removeEntity(model)},
  }
}
