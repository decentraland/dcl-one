import {mul} from '../itsashn-math.ts'
import {createPoseQuery,type PoseChannel,type PoseQuaternion,type PoseQueryFrame,type PoseTransform} from './pose-query.ts'

const position='PSC_Traversal_Pos_C'
const heading='PSC_Traversal_Head_C'
const attach='attach'
const identity=[0,0,0,0,0,0,1] as const

/** Freeze the native pose-history channels at the input edge, before async geometry replies. */
export function createGaspTraversalQuery(cardinality:number,channels:readonly PoseChannel[]) {
  if(channels.filter(channel=>channel.type===position).length!==1||
      channels.filter(channel=>channel.type===heading).length!==1)
    throw new Error('Expected the stock GASP traversal attach channels')
  const query=createPoseQuery(cardinality,channels.map(channel=>{
    if(channel.type===position)return {...channel,type:'PoseSearchFeatureChannel_Position',blueprintOverride:false}
    if(channel.type===heading)return {...channel,type:'PoseSearchFeatureChannel_Heading',blueprintOverride:false}
    return channel
  }))

  return (history:PoseQueryFrame)=>{
    const snapshot=new Map<string,PoseTransform>()
    const key=(role:string,bone:string,time:number)=>role+'|'+bone+'|'+time
    query({...history,worldBone:(role,bone,time)=>{
      if(bone===attach)return identity
      const id=key(role,bone,time)
      const point=snapshot.get(id)??[...history.worldBone(role,bone,time)] as PoseTransform
      snapshot.set(id,point)
      return point
    }})
    return (front:PoseTransform,meshRotation:PoseQuaternion)=>{
      const ledge:PoseTransform=[front[0],front[1],front[2],
        ...mul([front[3],front[4],front[5],front[6]],[...meshRotation])]
      return query({...history,worldBone:(role,bone,time)=>{
        if(bone===attach)return ledge
        const point=snapshot.get(key(role,bone,time))
        if(!point)throw new Error('Incomplete GASP traversal pose history')
        return point
      }})
    }
  }
}
