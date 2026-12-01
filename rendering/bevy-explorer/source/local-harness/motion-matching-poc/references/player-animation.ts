import clips from './player-clips.ts'

type Piece = { key: string, alternate?: string, take: number, first: number, entry?:number, last: number, rate: number }
export const kinemaAnimation = 12
export const gaspCmcAnimation = 13
const banks: (Piece[] | undefined)[] = [clips.simple,clips.classic,undefined,clips.ponton,clips.voxell,clips.sousa,clips.orpan,clips.classic,clips.emm,clips.o3de,clips.itsashn,clips.gasp,clips.kinema,clips.gaspCmc]
const following=new Map<Piece,Piece>()
for (const bank of [clips.simple,clips.emm,clips.o3de]) {
  for (let i=1;i<bank.length;i++) if(bank[i].take===bank[i-1].take) following.set(bank[i-1],bank[i])
}
function takeBounds(bank: Piece[]) {
  return {
    start: bank.filter((clip,i,all)=>!i || clip.take !== all[i-1].take),
    end: bank.filter((clip,i,all)=>i===all.length-1 || clip.take !== all[i+1].take),
  }
}
const takes = new Map([[4,takeBounds(clips.voxell)],[5,takeBounds(clips.sousa)],[10,takeBounds(clips.itsashn)],[11,takeBounds(clips.gasp)],[kinemaAnimation,takeBounds(clips.kinema ?? [])],[gaspCmcAnimation,takeBounds(clips.gaspCmc ?? [])]])
const sounds: string[] = []
export function compactBankAssets(mode:number) {
  const pieces: Piece[] = banks[mode] ?? []
  return pieces.flatMap(piece=>(piece.alternate?[piece.key,piece.alternate]:[piece.key]).map(key=>'assets/player/'+key+'.glb'))
}
export function outgoingSousaTime(src:string,take:number,time:number) {
  const key=src.slice('assets/player/'.length,-4)
  const bank:Piece[]=clips.sousa
  const piece=bank.find(p=>p.key===key || p.alternate===key)
  if(!piece || piece.take!==take)return undefined
  const frame=takes.get(5)!.start[take].first+time*piece.rate
  if(frame<piece.first-1 || frame>piece.last+1)return undefined
  return Math.max(0,Math.min(piece.last-piece.first,frame-piece.first))/piece.rate
}

export function playerAnimation() {
  let current: Piece | undefined
  let previousFrame = -1
  let previousMode = -1
  let previousSelection = -1
  let alternate = false
  let transitionSeconds = 0
  return {
    reset() { current = undefined },
    upcoming() {
      const next=current && following.get(current)
      return next && previousFrame>=next.first-next.rate*.75 ? 'assets/player/'+next.key+'.glb' : undefined
    },
    sample(mode: number, frameOrTake: number, clipTime: number, selection: number,
      steps: number, idle: boolean, fade: number, feedback: {src:string, playbackTime:number} | undefined, exactTime=false) {
      const bank = banks[mode]
      if (!bank) { current = undefined; return undefined }
      const takeBank = takes.get(mode)
      const take = takeBank?.start[frameOrTake]
      const frame = take ? Math.min(takeBank.end[take.take].last,take.first + clipTime*take.rate) : frameOrTake
      const matches = (p:Piece) => {
        const next=following.get(p)
        return (!take || p.take===take.take) && frame>=(p.entry??p.first) && frame<(next?.entry??next?.first??p.last+1)
      }
      const piece = previousMode===mode && current && matches(current) ? current : bank.find(matches)
      if (!piece) { current=undefined; return undefined }
      const changed = previousMode!==mode || !current || current.key!==piece.key
      const jumped = previousMode!==mode || previousSelection!==selection ||
        (mode<10 && Math.abs(frame-previousFrame-steps*piece.rate/60)>1.1)
      const seconds = Math.max(0,Math.min(piece.last-piece.first,frame-piece.first))/piece.rate
      if (changed) alternate=false
      else if (piece.alternate && selection!==previousSelection) alternate=!alternate
      const src = 'assets/player/'+(alternate && piece.alternate || piece.key)+'.glb'
      // Keep the requested cursor current while the new asset loads. Once the
      // player confirms playback, its clock advances independently between jumps.
      const pending = feedback?.src !== src
      const drift = !pending && Math.abs(feedback.playbackTime-seconds) > Math.max(.07, (steps+1)/60)
      // Simple's long takes share one boundary key. The engine cursor can
      // advance past that key before the SDK publishes the next piece.
      // Sample the last few poses explicitly until the handoff.
      const holdSeam = mode===0 && following.has(piece) && piece.last-frame<=piece.rate*.1
      if (changed || jumped) transitionSeconds = jumped ? fade : 0
      previousMode=mode
      previousFrame=frame
      previousSelection=selection
      current=piece
      return { src, playbackTime:exactTime || holdSeam || changed || jumped || pending || drift ? seconds : undefined,
        transitionSeconds, loop:false, idle, speed:holdSeam ? 0 : 1, sounds }
    },
  }
}
