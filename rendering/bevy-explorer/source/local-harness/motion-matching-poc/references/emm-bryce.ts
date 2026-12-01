import { engine, GltfContainer, GltfContainerLoadingState, GltfNode, GltfNodeState,
  GltfNodeStateValue, Transform, VisibilityComponent, type Entity } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import bryce from './bryce-bind'
import joe,{floor as joeSole} from './joe-bind'

/** Display the original MainDemo skin. Unity's humanoid target positions follow Bryce's own bone lengths. */
export function createPontonSkin(parent: Entity,isJoe:boolean) {
  const bind=isJoe ? joe : bryce
  const name=isJoe?'Joe':'Bryce'
  const model=engine.addEntity()
  Transform.create(model,{parent})
  GltfContainer.create(model,{src:'assets/'+name+'.glb'})
  VisibilityComponent.create(model,{visible:false})
  const entities: Entity[]=[]
  const positions=bind.map(()=>Vector3.Zero()), rotations=bind.map(()=>Quaternion.Identity())
  const align=bind.map(b=>Quaternion.create(b.align[0],b.align[1],b.align[2],b.align[3]))
  const offset=bind.map(b=>Vector3.create(b.offset[0],b.offset[1],b.offset[2]))
  let ready=false
  let correction=0
  let currentPose=false
  const torso=isJoe ? ['Hips','LeftArm','RightArm']
    .map(name=>bind.findIndex(b=>b.name.endsWith(':'+name))) : []
  const soles=isJoe && joeSole ? bind.flatMap((b,i)=>b.name.includes('ToeBase') ? [{
    i,offset:Vector3.create(joeSole.x*b.scale[0],joeSole.y*b.scale[1],joeSole.z*b.scale[2]),
  }] : []) : []
  function evaluate(state: Float32Array, pose: Float32Array) {
    for (let i=0;i<bind.length;i++) {
      const b=bind[i], j=b.source, q=j*4
      rotations[i]=Quaternion.multiply(Quaternion.create(pose[q],pose[q+1],pose[q+2],pose[q+3]),align[i])
      if (b.parent<0) positions[i]=Vector3.create(state[7+3*j]-state[0],state[8+3*j],state[9+3*j]-state[1])
      else positions[i]=Vector3.add(positions[b.parent],Vector3.rotate(offset[i],rotations[b.parent]))
    }
  }
  function advance(state: Float32Array, pose: Float32Array) {
    if (soles.length!==2) return
    evaluate(state,pose)
    currentPose=true
    const floor=Math.min(...soles.map(({i,offset})=>positions[i].y+Vector3.rotate(offset,rotations[i]).y))
    // Unity updates the .99 running average once per original motion-matching tick.
    correction=.99*correction+.01*Math.max(0,-floor)
  }
  function reset() {
    currentPose=false
    correction=0
  }
  function update(state: Float32Array, pose: Float32Array) {
    if (!entities.length) {
      const paths=GltfContainerLoadingState.getOrNull(model)?.nodePaths ?? []
      const pathsByName=new Map(paths.map(p=>[p.split('/').pop(),p]))
      if (bind.some(b=>!pathsByName.has(b.name))) return false
      for (const b of bind) {
        const entity=engine.addEntity()
        Transform.create(entity,{parent:model,scale:Vector3.create(b.scale[0],b.scale[1],b.scale[2])})
        GltfNode.create(entity,{path:pathsByName.get(b.name)!})
        entities.push(entity)
      }
    }
    if (!ready) {
      ready=entities.every(e=>GltfNodeState.getOrNull(e)?.state===GltfNodeStateValue.GNSV_READY)
      if (!ready) return false
      VisibilityComponent.getMutable(model).visible=true
      console.log('[mm-references] '+(isJoe?'Ponton':'EMM')+' original '+name+' ready · '+entities.length+' humanoid joints')
    }
    if (!currentPose) evaluate(state,pose)
    for(let i=0;i<bind.length;i++) {
      const t=Transform.getMutable(entities[i])
      t.position={...positions[i],y:positions[i].y+correction}
      t.rotation=rotations[i]
    }
    return true
  }
  function dispose() {
    for (const entity of entities) engine.removeEntity(entity)
    engine.removeEntity(model)
  }
  function readPose() {
    return bind.map((b, i) => {
      const {position,rotation}=Transform.get(entities[i])
      return [String(b.source),position.x,position.y,position.z,rotation.x,rotation.y,rotation.z,rotation.w] as const
    })
  }
  function torsoDirection(state:Float32Array, pose:Float32Array) {
    if(torso.length!==3 || torso.some(i=>i<0)) return undefined
    if(!currentPose) evaluate(state,pose)
    const [hip,left,right]=torso.map(i=>positions[i])
    const axis=Vector3.subtract(Vector3.scale(Vector3.add(left,right),.5),hip)
    return {x:axis.x,y:axis.y,z:-axis.z}
  }
  return {model,update,advance,reset,dispose,readPose,torsoDirection}
}
