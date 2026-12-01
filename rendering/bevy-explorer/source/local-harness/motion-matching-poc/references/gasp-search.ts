type IndexAsset = {path: string, mirrored: boolean, first: number, count: number, startTime: number}
type PcaData = {dimensions: number, points: number, neighbors: number, expandedLimit: number}
type IndexData = {version: number, cardinality: number, poses: number, sampleHz: number,
  assets: IndexAsset[], pca?: PcaData}

export function gaspSearch(index: IndexData, data: Float32Array, pca?: Float32Array) {
  const dimensions = index.cardinality
  const stride = dimensions+3
  if (index.version!==1 || dimensions<1 || index.sampleHz<=0 || index.poses<1 ||
      data.length!==dimensions+index.poses*stride) throw Error('Invalid GASP Pose Search index')
  const weights=data.subarray(0,dimensions)
  const projection = index.pca && pca ? createProjection(index.pca,index.poses,weights,pca) : undefined

  function score(query: ArrayLike<number>, pose: number, costAddend?: number) {
    if (query.length!==dimensions || !Number.isInteger(pose) || pose<0 || pose>=index.poses) {
      throw Error('Invalid GASP Pose Search sample')
    }
    const start=dimensions+pose*stride
    let score=0
    for (let i=0; i<dimensions; i++) {
      const delta=(query[i]-data[start+i])*weights[i]
      score+=delta*delta
    }
    return score+(costAddend ?? data[start+dimensions])
  }

  function search(query: ArrayLike<number>, available?: (pose: number) => boolean) {
    if (query.length!==dimensions) throw Error('Unexpected GASP Pose Search query size')
    let winner=-1, cost=Infinity
    for (let pose=0; pose<index.poses; pose++) {
      const metadata=dimensions+pose*stride+dimensions
      if (data[metadata+2] || (available && !available(pose))) continue
      const next=score(query,pose)
      if (next<cost) { winner=pose; cost=next }
    }
    return {pose:winner,cost}
  }

  function source(pose: number) {
    if (!Number.isInteger(pose) || pose<0 || pose>=index.poses) throw Error('Invalid GASP pose index')
    const meta=dimensions+pose*stride+dimensions
    const asset=index.assets[data[meta+1]]
    if (!asset || pose<asset.first || pose>=asset.first+asset.count) throw Error('Missing GASP pose source')
    return {path:asset.path,mirrored:asset.mirrored,time:asset.startTime+(pose-asset.first)/index.sampleHz}
  }

  return {score,search,source,shortlist:projection}
}

function createProjection(pca: PcaData, poseCount: number, weights: Float32Array, data: Float32Array) {
  const {dimensions,points,neighbors,expandedLimit}=pca
  const cardinality=weights.length
  const values=cardinality*(dimensions+1)
  const map=values+points*dimensions
  if (dimensions<1 || points<1 || neighbors<1 || data.length!==map+poseCount) {
    throw Error('Invalid GASP PCA data')
  }
  const posesByPoint=Array.from({length:points},()=>[] as number[])
  for (let pose=0; pose<poseCount; pose++) {
    const point=data[map+pose]
    if (point<0) continue
    if (!posesByPoint[point]) throw Error('Invalid GASP PCA point')
    posesByPoint[point].push(pose)
  }
  const projected=new Float32Array(dimensions)
  const distance=new Float32Array(points)
  const indices=Array.from({length:points},(_,i)=>i)
  return (query: ArrayLike<number>, selectable?: (pose: number) => boolean) => {
    if (query.length!==cardinality) throw Error('Invalid GASP PCA query')
    for (let component=0; component<dimensions; component++) {
      let total=0
      const start=cardinality*(component+1)
      for (let i=0; i<cardinality; i++) total+=(query[i]*weights[i]-data[i])*data[start+i]
      projected[component]=total
    }
    for (let point=0; point<points; point++) {
      let total=0
      const start=values+point*dimensions
      for (let i=0; i<dimensions; i++) total+=(projected[i]-data[start+i])**2
      distance[point]=total
    }
    indices.sort((a,b)=>distance[a]-distance[b] || a-b)
    const shortlist=new Set<number>()
    for (const point of indices.slice(0,neighbors)) {
      for (const pose of posesByPoint[point]) {
        if (!selectable || selectable(pose)) shortlist.add(pose)
        if (expandedLimit && shortlist.size>=expandedLimit) return shortlist
      }
    }
    return shortlist
  }
}
