import {gaspSearch} from '../gasp-search.ts'
import {eligibleChooserRows,type ChooserContext,type ChooserTable} from './pose-chooser.ts'

export type GaspTraversalChooserData = {
  root:string
  tables:readonly (ChooserTable & {actions?:readonly number[]})[]
}

/** Source geometry and movement context determine which montage rows enter Pose Search. */
export function createGaspTraversalChooser(meta:GaspTraversalChooserData,
  index:Parameters<typeof gaspSearch>[0],data:Float32Array) {
  const tables=new Map(meta.tables.map(table=>[table.path,table]))
  const root=tables.get(meta.root)
  if(!root?.actions)throw new Error('Missing GASP traversal Chooser root')
  const actions=root.actions
  const matcher=gaspSearch(index,data)
  const available=new Uint8Array(index.poses)
  const byAsset=new Map<string,(typeof index.assets)[number][]>()
  for(const asset of index.assets){
    let rows=byAsset.get(asset.path)
    if(!rows)byAsset.set(asset.path,rows=[])
    rows.push(asset)
  }

  function eligible(table:ChooserTable,context:ChooserContext) {
    for(const filter of table.filters){
      if(context[filter.key]===undefined)throw new Error('Missing GASP traversal context '+filter.key)
    }
    return eligibleChooserRows(table,context)
  }

  function choose(context:ChooserContext,vector:ArrayLike<number>) {
    for(const rootRow of eligible(root!,context)){
      const table=tables.get(root!.rows[rootRow].nested??'')
      if(!table)throw new Error('Missing GASP traversal Chooser branch')
      available.fill(0)
      const eligibleMontages=[]
      for(const row of eligible(table,context)){
        const candidate=table.rows[row]
        if(!candidate.path||!candidate.bank)continue
        const ranges=byAsset.get(candidate.path)
        if(!ranges)throw new Error('Missing GASP traversal pose ranges')
        eligibleMontages.push(candidate.path)
        for(const {first,count} of ranges)available.fill(1,first,first+count)
      }
      const result=matcher.search(vector,pose=>available[pose]!==0)
      if(result.pose>=0)return {...result,...matcher.source(result.pose),action:actions[rootRow],eligibleMontages}
    }
  }
  return {choose}
}
