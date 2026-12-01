type Vector = readonly [number, number, number]
type Result = [number, number, number]

const dot = (a: Vector,b: Vector) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2]
const norm = (v: Vector) => Math.hypot(v[0],v[1],v[2])

/** Warp a translated Skew Warp window in root-local centimetres. */
export function warpGaspTraversalTranslation(
  delta:Vector, remainingMotion:Vector, targetOffset:Vector, out:Result,
):Result {
  const deltaLength=norm(delta)
  const remainingLength=norm(remainingMotion)
  if(deltaLength<=.0002 || remainingLength<=.0002){
    out[0]=delta[0];out[1]=delta[1];out[2]=delta[2]
    return out
  }
  // Scaling and shearing in the remaining motion's coordinate frame changes
  // only the delta's longitudinal component. Its perpendicular motion stays
  // intact while the longitudinal fraction closes the endpoint difference.
  const remainingSquared=remainingLength*remainingLength
  const projectedTarget=dot(targetOffset,remainingMotion)
  if(Math.fround(projectedTarget/remainingSquared)===0){
    const fraction=deltaLength/remainingLength
    out[0]=targetOffset[0]*fraction
    out[1]=targetOffset[1]*fraction
    out[2]=targetOffset[2]*fraction
    return out
  }
  const fraction=dot(delta,remainingMotion)/remainingSquared
  out[0]=delta[0]+fraction*(targetOffset[0]-remainingMotion[0])
  out[1]=delta[1]+fraction*(targetOffset[1]-remainingMotion[1])
  out[2]=delta[2]+fraction*(targetOffset[2]-remainingMotion[2])
  return out
}
