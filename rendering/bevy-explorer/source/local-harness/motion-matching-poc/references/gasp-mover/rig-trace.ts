const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Record each position to 0.1 mm and each quaternion component to 1/32767. */
export function encodeGaspRigTrace(sample:readonly (readonly [string,...number[]])[]) {
  const bytes=new Uint8Array(sample.length*14)
  const view=new DataView(bytes.buffer)
  for(const [bone,joint] of sample.entries()) {
    if(joint.length!==8)return undefined
    for(let i=0;i<7;i++) {
      const component=joint[i+1]
      if(typeof component!=='number')return undefined
      const value=Math.round(component*(i<3?10000:32767))
      if(!Number.isFinite(value)||value< -32768||value>32767)return undefined
      view.setInt16(bone*14+i*2,value,true)
    }
  }
  let encoded=''
  for(let i=0;i<bytes.length;i+=3) {
    const word=(bytes[i]<<16)|((bytes[i+1]??0)<<8)|(bytes[i+2]??0)
    encoded+=alphabet[word>>18]+alphabet[(word>>12)&63]+
      (i+1<bytes.length?alphabet[(word>>6)&63]:'=')+(i+2<bytes.length?alphabet[word&63]:'=')
  }
  return encoded
}
