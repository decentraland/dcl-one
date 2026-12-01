import assert from 'node:assert/strict'
import {warpGaspTraversalTranslation} from '../../references/gasp-mover/traversal-warp.ts'

const dot = (a,b) => a.reduce((sum,value,i)=>sum+value*b[i],0)
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
const unit = v => {const length=Math.hypot(...v);return v.map(value=>value/length)}
const into = [0,0,0]

function reference(delta, remaining, target) {
  const forward = unit(remaining)
  let up = [0,0,1]
  if (Math.abs(forward[2]) > Math.abs(forward[0]) && Math.abs(forward[2]) >= Math.abs(forward[1]))
    up = [1,0,0]
  const right = unit(cross(up,forward))
  const basis = [forward,right,cross(forward,right)]
  const local = basis.map(axis=>dot(axis,delta))
  const goal = basis.map(axis=>dot(axis,target))
  const along = local[0]*goal[0]/Math.hypot(...remaining)
  const warped = [along,local[1]+along*Math.tan(Math.atan2(goal[1],goal[0])),
    local[2]+along*Math.tan(Math.atan2(goal[2],goal[0]))]
  return forward.map((_,i)=>dot(warped,basis.map(axis=>axis[i])))
}

for (const remaining of [[20,0,0],[0,20,1],[.1,1,20],[17,-3,19],[-21,7,2]]) {
  for (const delta of [[2,0,1],[.9,1,1.2],[-1,-1,0]]) {
    for (const target of [[-12,9,13],[25,-3,12],[4,2,-8]]) {
      const actual=warpGaspTraversalTranslation(delta,remaining,target,into)
      const expected=reference(delta,remaining,target)
      assert(Math.hypot(...actual.map((value,i)=>value-expected[i]))<1e-10)
    }
  }
}
assert.deepEqual(warpGaspTraversalTranslation([2,0,0],[20,0,0],[0,30,0],into),[0,3,0])
assert.deepEqual(warpGaspTraversalTranslation([0,2,3],[20,0,0],[10,20,30],into),[0,2,3])
assert.deepEqual(warpGaspTraversalTranslation([2,0,0],[20,0,0],[0,0,0],into),[0,0,0])
assert.deepEqual(warpGaspTraversalTranslation([0,0,0],[20,0,0],[10,20,30],into),[0,0,0])
console.log('Traversal Skew Warp matches scale-and-shear through horizontal, vertical and oblique motion.')
