import {
  AssetLoad, AssetLoadLoadingState, LoadingState, AvatarBase, AvatarEquippedData, AvatarShape, AvatarMovement, AvatarMovementInfo, engine, GltfContainer, GltfContainerLoadingState, GltfNode, GltfNodeState,
  GltfNodeStateValue, InputAction, inputSystem, Material, MeshRenderer, PointerEventType, Transform, VisibilityComponent,
  UiText, UiTransform, YGPositionType, YGUnit, type Entity,
} from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { TextDecoder } from '@dcl/sdk/text-codec'
import { readFile } from '~system/Runtime'
import createSimple, { type SimpleCore } from './simple-core.mjs'
import createHolden, { type HoldenCore } from './holden-core.mjs'
import simpleParents from './simple-skeleton.ts'
import assets,{gaspBoth,gaspCmc,gaspEnabled,gaspFreestyle,gaspGroundDrive,gaspInputFrames,gaspLiveEnabled,gaspWorldLane,groundedMovement,itsAshnEnabled,kinemaEnabled,nativeRigTrace} from './reference-assets.ts'
import { referenceDebug, orpanKeys, carouselKeys, o3deKeys, itsAshnKeys, gaspKeys } from './debug-panel.ts'
import { movementGizmos } from './gizmos.ts'
import { retargetAvatar } from './retarget.ts'
import { pontonDatabase, pontonPlayer } from './ponton.ts'
import { voxellPlayer } from './voxell.ts'
import { sousaPlayer, type SousaData } from './sousa.ts'
import {createSousaSkin} from './sousa-skin.ts'
import {createSimpleSkin} from './simple-skin.ts'
import { orpanPlayer } from './orpan.ts'
import { orpanMannequin } from './orpan-mannequin.ts'
import { carouselAvatar } from './carousel-avatar.ts'
import {carouselSkin,type CarouselBind} from './carousel-skin.ts'
import {emmPlayer,emmDatabase,type EmmMeta} from './emm.ts'
import {emmFootprints} from './emm-footprints.ts'
import {createPontonSkin} from './emm-bryce.ts'
import {o3dePlayer,type O3deData} from './o3de.ts'
import {createO3deSkin} from './o3de-skin.ts'
import {source as o3deHumanoid} from './o3de-bind.ts'
import {itsAshnPlayer,type ItsAshnData} from './itsashn.ts'
import {gaspPlayer,type GaspData} from './gasp.ts'
import {createGaspMoverWorldLane} from './gasp-mover/world-lane.ts'
import {encodeGaspRigTrace} from './gasp-mover/rig-trace.ts'
import {createGaspMoverGroundDrive,type GaspMoverControl} from './gasp-mover/ground.ts'
import {createGaspMoverLive,type GaspLiveManifest} from './gasp-mover/live.ts'
import {createGaspTraversalDiagnostics} from './gasp-mover/traversal-diagnostics.ts'
import {createGaspFloorProbe} from './gasp-mover/traversal-probes.ts'
import {createGaspTraversalScenePlayback} from './gasp-mover/traversal-scene-playback.ts'
import {installGaspAvatarPose,type GaspAvatarPose} from './gasp-mover/avatar-pose-wire.ts'
import {createGaspAvatarRetarget} from './gasp-mover/avatar-retarget.ts'
import {createGaspMovementFrameStream,installGaspMovementFrames,type GaspMovementInputRequest,
  type GaspMovementInputTail} from './gasp-mover/avatar-movement-frames.ts'
import {joints as avatarJoints} from './dcl-bind.ts'
import {source as gaspRetargetSource,rest as gaspRetargetRest} from './gasp-bind.ts'
import {kinemaOriginal,kinemaReference} from './kinema-reference.ts'
import type {KinemaQueryPoseSource} from './controllers/kinema/query-pose.ts'
import replay from './voxell-running-turns.ts'
import { playerAnimation,compactBankAssets,gaspCmcAnimation,kinemaAnimation,outgoingSousaTime } from './player-animation.ts'

const TICK = 1 / 60
const GASP_CLOCK_BOOT_FRAMES = 1
const radians = Math.PI / 180
const down = { x: 0, y: -1, z: 0 }
const velocity = { x: 0, y: -1.5, z: 0 }
const axis = (positive: InputAction, negative: InputAction) =>
  Number(inputSystem.isPressed(positive)) - Number(inputSystem.isPressed(negative))

export function main() {
  const ui = engine.addEntity()
  UiTransform.create(ui)
  Object.assign(UiTransform.getMutable(ui), {
    positionType: YGPositionType.YGPT_ABSOLUTE, positionTop: 14, positionTopUnit: YGUnit.YGU_POINT,
    positionLeft: 25, positionLeftUnit: YGUnit.YGU_PERCENT,
  })
  UiText.create(ui, { value: 'Loading Simple Motion Matching', fontSize: 18 })
  start(ui)
}

async function readAsset(asset: typeof assets[number]) {
  const binary = new Uint8Array(asset.bytes)
  // Each SDK read crosses the scene-worker boundary. Bound concurrent 1 MiB
  // responses while assembling directly into the final contiguous allocation.
  for (let first=0;first<asset.chunks;first+=4) {
    await Promise.all(Array.from({length:Math.min(4,asset.chunks-first)},async (_,j)=>{
      const i=first+j, offset=i*asset.chunkBytes
      const data=await readFile({fileName:`data/${asset.base}-${i}.bin`})
      if(data.content.byteLength!==Math.min(asset.chunkBytes,asset.bytes-offset)) throw Error('Incomplete asset '+asset.name)
      binary.set(data.content,offset)
    }))
  }
  return binary
}

async function loadAsset(core: SimpleCore, asset: typeof assets[number]) {
  core.FS.writeFile('/' + asset.name, await readAsset(asset), { canOwn: true })
}

async function dataFile(path:string) {
  const asset=assets.find(item=>item.name===path)
  if (!asset) throw Error('Missing reference asset '+path)
  return readAsset(asset)
}

function start(ui: ReturnType<typeof engine.addEntity>) {
  const modes = [
    'Simple Motion Matching', 'Holden Classic', 'Holden Learned', 'Ponton · ExampleThirdPerson',
    'Voxell · BruteForce KNN', 'Sousa · Godot Motion Matching', 'OrpanAp · Motion Matching Playground',
    'CarouselDancing · Unity', 'Environment-aware Motion Matching', 'O3DE · Controllable Character',
  ]
  const itsAshnMode = itsAshnEnabled ? modes.push('ItsAshn · Godot Motion Matching')-1 : -1
  const gaspMode = gaspEnabled ? modes.push('Epic · Game Animation Sample 5.8'+(gaspLiveEnabled ? ' Mover · Live experiment' : gaspCmc ? ' CMC' : gaspBoth ? ' Mover' : ''))-1 : -1
  const gaspCmcMode = gaspBoth ? modes.push('Epic · Game Animation Sample 5.8 CMC')-1 : -1
  const kinemaMode = kinemaEnabled ? modes.push('Kinema · Locomotion Demo')-1 : -1
  const isGaspMode = (index:number) => index===gaspMode || index===gaspCmcMode
  const animationBank = (index:number) => index===kinemaMode ? kinemaAnimation : index===gaspCmcMode ? gaspCmcAnimation : index===gaspMode ? 11 : index
  let mode = 0
  let switching = false
  let switchingHeld = false
  let resetHeld = false
  let simple: SimpleCore | undefined
  let holden: HoldenCore | undefined
  let learnedWeightsLoaded=false
  let ponton: ReturnType<typeof pontonPlayer> | undefined
  let voxell: ReturnType<typeof voxellPlayer> | undefined
  let sousa: ReturnType<typeof sousaPlayer> | undefined
  let orpan: ReturnType<typeof orpanPlayer> | undefined
  let carousel: ReturnType<typeof carouselAvatar> | undefined
  let emm:ReturnType<typeof emmPlayer> | undefined
  let o3de:ReturnType<typeof o3dePlayer> | undefined
  let o3deClips:string[]=[]
  let itsAshn:ReturnType<typeof itsAshnPlayer> | undefined
  let gasp:ReturnType<typeof gaspPlayer> | undefined
  let gaspMotor:ReturnType<typeof createGaspMoverGroundDrive> | undefined
  let gaspLive:ReturnType<typeof createGaspMoverLive> | undefined
  let gaspTraversal:ReturnType<typeof createGaspTraversalDiagnostics> | undefined
  let gaspFloorProbe:ReturnType<typeof createGaspFloorProbe>|undefined
  let gaspTrackingFall=false
  let gaspTraversalPlayback:ReturnType<typeof createGaspTraversalScenePlayback> | undefined
  let gaspAvatarPose:ReturnType<typeof createGaspAvatarRetarget> | undefined
  const gaspFrameStream=createGaspMovementFrameStream()
  const gaspRecentSteps:number[]=[]
  const gaspRecentBatches:boolean[]=[]
  const gaspNextDisplacement={x:0,y:0,z:0}
  const gaspTraversalStep={x:0,z:0,speed:0}
  const gaspTraversalFeet={x:0,y:0,z:0}
  const traversalDirection={x:0,y:0,z:0}
  let gaspJumpHeld=false,gaspJumpPending=false
  let gaspStrafeAvailable=false,gaspStrafe=false
  let gaspAimAvailable=false,gaspAim=false
  let gaspAirOriginY:number|undefined
  let gaspInputTime=0
  let gaspRigTraceRun=-1
  let gaspWarmup:{run:number,initialYaw:number,initialCameraYaw:number,frozenCount:number,clockBootFrames:number,
    warmup:[number|null,number,number][]}|undefined
  if(gaspInputFrames)installGaspMovementFrames(AvatarMovement.schema,AvatarMovementInfo.schema)
  const gaspLane = createGaspMoverWorldLane()
  let gaspLaneNeedsSeed = true
  let kinema:ReturnType<typeof kinemaReference> | undefined
  let gaspParents:number[]=[]
  let footprints:ReturnType<typeof emmFootprints> | undefined
  let core: SimpleCore | undefined
  let state: Float32Array | undefined
  let positionScale = .01
  const text = (value: string) => { UiText.getMutable(ui).value = value }
  const rig = engine.addEntity()
  Transform.create(rig)
  const bones: {entity: ReturnType<typeof engine.addEntity>, parent: number, child: number}[] = []
  let model: Entity | undefined
  let modelJoints: string[] = []
  const joints: Entity[] = []
  let mannequin:ReturnType<typeof orpanMannequin> | undefined
  let pontonSkin:ReturnType<typeof createPontonSkin> | undefined
  let sousaSkin:ReturnType<typeof createSousaSkin> | undefined
  let simpleSkin:ReturnType<typeof createSimpleSkin> | undefined
  let rin:ReturnType<typeof createO3deSkin> | undefined
  let ch24:ReturnType<typeof carouselSkin> | undefined
  let kinemaSkin:ReturnType<typeof kinemaOriginal> | undefined
  let orientations: Float32Array | undefined
  let debugPath: Float32Array | undefined
  const itsAshnForecast=new Float32Array(12)
  let skinReady = false
  const retarget = retargetAvatar()
  const animation = playerAnimation()
  let preloading: { entity: Entity, src: string, age: number, done: boolean } | undefined
  let lastAnimation: ReturnType<typeof animation.sample>
  let compactPreload:Entity | undefined
  let nextPiece: {entity:Entity,src:string} | undefined
  const readyClips=new Set<string>()
  let profileAvatar: Entity | undefined
  let previousBase: ReturnType<typeof AvatarBase.getOrNull> = null
  let previousOutfit: ReturnType<typeof AvatarEquippedData.getOrNull> = null
  const gizmos = movementGizmos()
  const inspector = referenceDebug(modes, index => {
    if (!switching && mode !== index) void select(index)
  }, (selected,i,value) => {
    if (selected < 3) core?._set_option(i,value)
    const pontonFamily=selected===3 ? ponton : selected===8 ? emm : undefined
    if (pontonFamily) {
      const keys = ['speed','positionHalfLife','yawHalfLife','blendHalfLife','searchFrames'] as const
      pontonFamily.settings[keys[i]] = value
    }
    if (selected === 4 && voxell) {
      const keys = ['walk','run','response','blend','threshold','predictionThreshold','preset'] as const
      voxell.settings[keys[i]] = value
    }
    if (selected === 5 && sousa) {
      const keys = ['speed','halfLife','blend','frequency','rootMotion'] as const
      sousa.settings[keys[i]] = value
    }
    if (selected === 6 && orpan) orpan.settings[orpanKeys[i]] = value
    if (selected === 7 && carousel && i<carouselKeys.length) carousel.settings[carouselKeys[i]] = value
    if (selected === 9 && o3de) o3de.settings[o3deKeys[i]]=value
    if (selected === itsAshnMode && itsAshn) itsAshn.settings[itsAshnKeys[i]]=value
    if (isGaspMode(selected) && gasp) gasp.settings[gaspKeys[i]]=value
  })
  const heading = { x: 0, y: 0, z: 0 }
  let previous: Vector3 | undefined
  let groundOrigin: {x:number,z:number} | undefined
  let previousGroundInput: {x:number,z:number,strafe:number,sprint:number,yaw:number} | undefined
  let remainder = 0
  let parityWarmup: number | undefined
  let traceTicks=-1
  let traceBatch:(number|string)[][]=[]
  let traceRun=0
  let voxellStartYaw=0
  let itsAshnStartYaw=0
  let replayTick: number | undefined
  let replayEvent = 0
  let toeIndices: number[] = []
  async function select(next: number) {
    switching = true
    if (state) AvatarMovement.deleteFrom(engine.PlayerEntity)
    text('Loading ' + modes[next])
    inspector.setMode(next, 'Loading ' + modes[next])
    try {
      let parents: ArrayLike<number> = simpleParents
      let carouselBind:CarouselBind | undefined
      if (next === 0) {
        if (!simple) {
          const loaded = await createSimple()
          await loadAsset(loaded, assets[0])
          if (!loaded._initialize()) throw Error('Simple database initialization failed')
          loaded.FS.unlink('/simple.db')
          simple = loaded
        }
        core = simple
        positionScale = .01
      } else if (next < 3) {
        const learned=next===2
        if (!holden || (learned && !learnedWeightsLoaded)) {
          const loaded = holden ?? await createHolden()
          if (!holden) loaded.FS.mkdir('/resources')
          const files = assets.filter(asset => asset.name.startsWith('resources/') &&
            (asset.name==='resources/database.bin' ? !holden : learned))
          for (const asset of files) await loadAsset(loaded, asset)
          loaded._set_learned(Number(learned))
          if (!loaded._initialize()) throw Error('Holden database initialization failed')
          for (const asset of files) loaded.FS.unlink('/' + asset.name)
          holden = loaded
          learnedWeightsLoaded=learned
        }
        holden._set_learned(Number(learned))
        core = holden
        const pointer = holden._skeleton() / 4
        parents = holden.HEAP32.subarray(pointer, pointer + 23)
        positionScale = 1
      } else if (next === 3) {
        if (!ponton) {
          const find = (extension: string) => {
            const asset = assets.find(item => item.name === 'JLData.' + extension)
            if (!asset) throw Error('JLData.' + extension + ' missing')
            return readAsset(asset)
          }
          const poses = await find('mmpose')
          const features = await find('mmfeatures')
          const skeleton = await find('mmskeleton')
          ponton = pontonPlayer(pontonDatabase(poses, features, skeleton))
        }
        parents = ponton.joints.map(joint => joint.parent)
        core = undefined
        positionScale = 1
      } else if (next === 4) {
        if (!voxell) {
          const asset = assets.find(item => item.name === 'voxell.json')
          if (!asset) throw Error('Voxell motion database missing')
          voxell = voxellPlayer(JSON.parse(new TextDecoder().decode(await readAsset(asset))))
        }
        parents = voxell.joints.map(joint => joint.parent)
        core = undefined
        positionScale = 1
      } else if (next === 5) {
        if (!sousa) {
          const load = (file: string) => dataFile('sousa/'+file)
          const meta: SousaData = JSON.parse(new TextDecoder().decode(await load('samples.json')))
          const features = new Float32Array((await load('features.bin')).buffer)
          const choices = new Int32Array((await load('clips.bin')).buffer)
          const times = new Float32Array((await load('times.bin')).buffer)
          const tree = new Int32Array((await load('tree.bin')).buffer)
          sousa = sousaPlayer(meta,features,choices,times,tree,await load('samples.bin'))
        }
        parents = sousa.joints.map(joint => joint.parent)
        core = undefined
        positionScale = 1
      } else if (next === 6) {
        if (!orpan) {
          const load = (name:string) => dataFile('orpan/'+name)
          orpan = orpanPlayer(JSON.parse(new TextDecoder().decode(await load('meta.json'))),await load('database.bin'))
        }
        parents=orpan.joints.map(joint=>joint.parent)
        core=undefined
        positionScale=1
      } else if (next===7) {
        carouselBind=JSON.parse(new TextDecoder().decode(await dataFile('carousel/ch24-bind.json')))
        if (!carousel) {
          const load = (name:string) => dataFile('carousel/'+name)
          carousel=carouselAvatar(JSON.parse(new TextDecoder().decode(await load('meta.json'))),
            new Float32Array((await load('features.bin')).buffer),await load('poses.bin'))
        }
        parents=carousel.joints.map(joint=>joint.parent)
        core=undefined
        positionScale=1
      } else if (next===8) {
        if (!emm) {
          const meta:EmmMeta=JSON.parse(new TextDecoder().decode(await dataFile('emm/meta.json')))
          const terrain=groundedMovement ? {...meta,circles:[]} : meta
          emm=emmPlayer(emmDatabase(terrain,await dataFile('emm/poses.bin'),await dataFile('emm/features.bin')))
          footprints=emmFootprints(meta.circles)
        }
        parents=emm.joints.map(joint=>joint.parent)
        core=undefined
        positionScale=1
      } else if (next===9) {
        if(!o3de) {
          const meta:O3deData=JSON.parse(new TextDecoder().decode(await dataFile('o3de/meta.json')))
          o3de=o3dePlayer(meta,new Float32Array((await dataFile('o3de/features.bin')).buffer),await dataFile('o3de/poses.bin'))
          o3deClips=meta.clips.map(c=>c.name)
        }
        parents=o3de.joints.map(j=>j.parent)
        core=undefined
        positionScale=1
      } else if (next===itsAshnMode) {
        if (!itsAshn) {
          const meta:ItsAshnData=JSON.parse(new TextDecoder().decode(await dataFile('itsashn/itsashn.json')))
          itsAshn=itsAshnPlayer(meta,await dataFile('itsashn/itsashn.bin'))
        }
        parents=itsAshn.joints.map(joint=>joint.parent)
        core=undefined
        positionScale=1
      } else if (isGaspMode(next)) {
        if (gaspLiveEnabled && next===gaspMode) {
          const meta:GaspLiveManifest=JSON.parse(new TextDecoder().decode(await dataFile('gasp-live/manifest.json')))
          const [clips,roots,banks]=await Promise.all([
            dataFile('gasp-live/clips.bin'),dataFile('gasp-live/root-tracks.bin'),
            Promise.all(meta.banks.map(async (index,i)=>{
              const prefix='gasp-live/bank-'+i
              const [data,pca]=await Promise.all([dataFile(prefix+'.f32'),
                index.pca ? dataFile(prefix+'.pca.f32') : undefined])
              return {index,data:new Float32Array(data.buffer),pca:pca && new Float32Array(pca.buffer)}
            })),
          ])
          let traversalData:Parameters<typeof createGaspTraversalDiagnostics>|undefined
          let traversalPlayback:typeof gaspTraversalPlayback
          if(assets.some(asset=>asset.name==='gasp-traversal/chooser.json')){
            const [chooser,index,bank]=await Promise.all(['chooser.json','PSD_Traversal.json','PSD_Traversal.f32']
              .map(file=>dataFile('gasp-traversal/'+file)))
            const decoder=new TextDecoder()
            traversalData=[JSON.parse(decoder.decode(index)),new Float32Array(bank.buffer),
              JSON.parse(decoder.decode(chooser))]
            if(assets.some(asset=>asset.name==='gasp-traversal/montages.json')){
              const [montages,manifest,raw,root,timing]=await Promise.all(
                ['montages.json','clips.json','clips.bin','root-tracks.bin','clip-timing.json']
                .map(file=>dataFile('gasp-traversal/'+file)))
              traversalPlayback=createGaspTraversalScenePlayback(JSON.parse(decoder.decode(manifest)),raw,
                JSON.parse(decoder.decode(timing)),root,JSON.parse(decoder.decode(montages)).montages)
            }
          }
          const live=createGaspMoverLive(meta,clips,roots,banks,Math.random)
          const avatarPose=createGaspAvatarRetarget(avatarJoints,gaspRetargetSource,gaspRetargetRest,{
            rotation:{x:Math.SQRT1_2,y:0,z:0,w:Math.SQRT1_2},
            translation:{x:0,y:0,z:0},scale:.01,hips:{x:0,y:0,z:-100},
          })
          installGaspAvatarPose(AvatarMovement.schema)
          const traversal=traversalData&&createGaspTraversalDiagnostics(
            traversalData[0],traversalData[1],traversalData[2],traversalPlayback?.landingOffsets)
          const floorProbe=traversalData&&createGaspFloorProbe()
          gaspTraversal?.dispose()
          gaspFloorProbe?.dispose()
          gaspTraversal=traversal
          gaspTraversalPlayback=traversalPlayback
          gaspFloorProbe=floorProbe
          gaspLive=live
          gaspAvatarPose=avatarPose
          gaspStrafeAvailable=Boolean(meta.aimOffset)
          gaspAimAvailable=Boolean(meta.aimOffset&&meta.additiveLeans?.side)
          gasp=undefined
          gaspMotor=undefined
          gaspParents=gaspLive.joints.map(joint=>joint.parent)
        } else if (gaspGroundDrive && !gaspCmc && next!==gaspCmcMode) {
          gaspMotor=createGaspMoverGroundDrive()
          gasp=undefined
          gaspParents=[]
        } else {
          const directory = next===gaspCmcMode ? 'gasp-cmc' : 'gasp'
          const meta:GaspData=JSON.parse(new TextDecoder().decode(await dataFile(directory+'/motion.json')))
          gasp=gaspPlayer(meta,await dataFile(directory+'/motion.bin'))
          gaspParents=meta.parents
          gaspMotor=undefined
        }
        parents=gaspParents
        core=undefined
        positionScale=1
      } else if (next===kinemaMode) {
        const [bank, visual] = await Promise.all([dataFile('kinema/locomotion.bin'),dataFile('kinema/kinema-visual-bank.json')])
        const fullPose:KinemaQueryPoseSource = JSON.parse(new TextDecoder().decode(visual))
        kinema=kinemaReference(bank,fullPose)
        parents=kinema.joints.map(joint=>joint.parent)
        core=undefined
        positionScale=1
      }
      mode = next
      if (compactPreload!==undefined) engine.removeEntity(compactPreload)
      compactPreload=undefined
      if (nextPiece) engine.removeEntity(nextPiece.entity)
      nextPiece=undefined
      readyClips.clear()
      if (!groundedMovement && (next===3 || next===4 || next===6 || next===7 || next===itsAshnMode ||
          isGaspMode(next)&&!(gaspLiveEnabled&&next===gaspMode) || next===kinemaMode)) {
        // These small banks can change clips before the selected asset finishes streaming.
        compactPreload=engine.addEntity()
        AssetLoad.create(compactPreload,{assets:compactBankAssets(animationBank(next))})
      }
      // Keep only the active database reachable. Switching through the catalog
      // otherwise retains every pose bank and both WASM heaps for this session.
      if (next!==0) simple=undefined
      if (next!==1 && next!==2) {holden=undefined;learnedWeightsLoaded=false}
      if (next!==3) ponton=undefined
      if (next!==4 && voxell) {
        gizmos.poses({x:0,y:0,z:0},voxell.candidateOffset,voxell.joints,undefined)
        voxell=undefined
      }
      if (next!==5) sousa=undefined
      if (next!==6) orpan=undefined
      if (next!==7) carousel=undefined
      if (next!==8) {emm=undefined; footprints?.clear(); footprints=undefined}
      if (next!==9) {o3de=undefined; o3deClips=[]}
      if (next!==itsAshnMode) itsAshn=undefined
      if (!isGaspMode(next)) {gasp=undefined;gaspMotor=undefined;gaspParents=[]}
      if(next!==gaspMode || !gaspLiveEnabled) {
        gaspLive=undefined;gaspAvatarPose=undefined;gaspStrafeAvailable=false;gaspAimAvailable=false
        gaspTraversal?.dispose()
        gaspTraversal=undefined
        gaspFloorProbe?.dispose()
        gaspFloorProbe=undefined
        gaspTrackingFall=false
        gaspTraversalPlayback=undefined
      }
      if (next!==kinemaMode) kinema=undefined
      if (preloading) engine.removeEntity(preloading.entity)
      preloading = undefined
      lastAnimation = undefined
      parityWarmup = undefined
      traceTicks=-1
      traceBatch=[]
      animation.reset()
      replayTick = undefined
      inspector.debug.replay = false
      inspector.applySettings(next)
      previous = undefined
      gaspLaneNeedsSeed = true
      gaspFrameStream.reset()
      gaspRecentSteps.length=0
      gaspRecentBatches.length=0
      gaspJumpHeld=gaspJumpPending=false
      gaspStrafe=false
      gaspAim=false
      gaspAirOriginY=undefined
      gaspWarmup=undefined
      if (core) {
        const pointer = core._state() / 4
        state = core.HEAPF32.subarray(pointer, pointer + 7 + parents.length * 3)
        const orientationOffset = core._orientations() / 4
        orientations = core.HEAPF32.subarray(orientationOffset, orientationOffset + parents.length * 4)
        const debugOffset = core._debug_path() / 4
        debugPath = core.HEAPF32.subarray(debugOffset, debugOffset + 12)
      } else if (gaspMotor) {
        state = new Float32Array(7)
        orientations = new Float32Array(0)
        debugPath = new Float32Array(0)
      } else {
        const player = mode === 3 ? ponton : mode === 4 ? voxell : mode === 5 ? sousa : mode === 6 ? orpan : mode===7 ? carousel : mode===8 ? emm : mode===9 ? o3de : isGaspMode(mode) ? gaspLive??gasp : mode===kinemaMode ? kinema : itsAshn
        state = player?.state
        orientations = player?.orientations
        debugPath = player?.path
      }
      gizmos.clear()
      if(groundedMovement) {
        text(modes[mode]+(gaspMotor ? ' · Live ground motor' : ' · Ground movement'))
        inspector.setMode(mode,modes[mode])
        console.log('[mm-references] ready: '+modes[mode])
        return
      }
      for (const joint of joints) engine.removeEntity(joint)
      joints.length = 0
      if (model !== undefined) engine.removeEntity(model)
      model = undefined
      skinReady = false
      const useHoldenModel = next > 0 && next < 3
      if (useHoldenModel || next === 4 || next===itsAshnMode || isGaspMode(next)) {
        modelJoints = useHoldenModel
          ? Array.from({ length: 23 }, (_, i) => 'Joint_' + String(i).padStart(2, '0'))
          : (isGaspMode(next) ? (gaspLive??gasp)!.joints : next===itsAshnMode ? itsAshn!.joints : voxell!.joints).map(joint => joint.name)
        if (next===4) toeIndices = ['Model_LeftToeBase','Model_RightToeBase'].map(name=>modelJoints.indexOf(name))
        model = engine.addEntity()
        const transform = Transform.create(model, { parent: rig })
        if (next===itsAshnMode) transform.rotation = Quaternion.fromEulerDegrees(0,180,0)
        GltfContainer.create(model, { src: useHoldenModel ? 'assets/Holden.glb' : next===4 ? 'assets/Voxell.glb' : isGaspMode(next) ? 'assets/GaspMannequin.glb' : 'assets/ItsAshn.glb' })
        VisibilityComponent.create(model, { visible: false })
      }
      for (const bone of bones) engine.removeEntity(bone.entity)
      bones.length = 0
      mannequin?.dispose()
      mannequin=next===6 ? orpanMannequin(rig,orpan!.mannequin) : undefined
      simpleSkin?.dispose()
      simpleSkin=next===0 ? createSimpleSkin(rig) : undefined
      pontonSkin?.dispose()
      pontonSkin=next===8 || next===3 ? createPontonSkin(rig,next===3) : undefined
      sousaSkin?.dispose()
      sousaSkin=next===5 ? createSousaSkin(rig) : undefined
      rin?.dispose()
      rin=next===9 ? createO3deSkin(rig,o3de!.joints) : undefined
      ch24?.dispose()
      ch24=carouselBind ? carouselSkin(rig,carouselBind) : undefined
      kinemaSkin?.dispose()
      kinemaSkin=next===kinemaMode ? kinemaOriginal(rig) : undefined
      for (let i = 0; !mannequin && !kinemaSkin && i < parents.length; i++) {
        if (next===9 && !o3deHumanoid.includes(i)) continue
        let parent = parents[i]
        while (next===9 && parent>=0 && !o3deHumanoid.includes(parent)) parent=parents[parent]
        if (parent < 0) continue
        const entity = engine.addEntity()
        Transform.create(entity, { parent: rig })
        MeshRenderer.setCylinder(entity, 1, .18)
        Material.setPbrMaterial(entity, { albedoColor: { r: .90, g: .66, b: .38, a: 1 }, roughness: .8 })
        bones.push({ entity, parent: parent * 3 + 7, child: i * 3 + 7 })
      }
      const controls = mode === 0 ? ' · Shift run · Ctrl strafe' : mode < 3 || mode===8 ? ' · Ctrl walk' : mode === 6 ? ' · Shift run · 1/2 turn' : mode === 4 ? ' · Shift run' : mode===itsAshnMode ? ' · Shift sprint · Ctrl walk' : ' · WASD'
      text((mode===itsAshnMode ? 'ItsAshn' : modes[mode]) +
        (isGaspMode(mode) ? ' · Shift sprint · Ctrl walk'+(!gaspLive||gaspLive.airState ? ' · Space jump' : '')+
          (gaspStrafeAvailable ? ' · 3 strafe' : '')+(gaspAimAvailable?' · Hold 4 aim':'') : controls) + ' · E next · F reset')
      inspector.setMode(mode, modes[mode], mode === 4)
      console.log('[mm-references] ready: ' + modes[mode])
    } catch (error) {
      text('Failed to load ' + modes[next])
      inspector.setMode(mode, 'Failed to load ' + modes[next])
      console.log('[mm-references] startup failed: ' + String(error))
    } finally {
      switching = false
    }
  }
  void select(0)
  engine.addSystem(dt => {
    const switchKey = inputSystem.isPressed(InputAction.IA_PRIMARY)
    const resetKey = inputSystem.isPressed(InputAction.IA_SECONDARY)
    if (switchKey && !switchingHeld && !switching) void select((mode + 1) % modes.length)
    const reset = resetKey && !resetHeld
    switchingHeld = switchKey
    resetHeld = resetKey
    if (switching || !state || !orientations || !debugPath) return
    gaspAim=gaspAimAvailable&&inputSystem.isPressed(InputAction.IA_ACTION_6)
    if (mode===7 && inputSystem.isTriggered(InputAction.IA_ACTION_4,PointerEventType.PET_DOWN)) inspector.toggleCarouselPrecise()
    if(gaspStrafeAvailable&&inputSystem.isTriggered(InputAction.IA_ACTION_5,PointerEventType.PET_DOWN)){
      gaspStrafe=!gaspStrafe
      console.log('[mm-references] GASP strafe '+(gaspStrafe?'on':'off'))
    }
    const player = Transform.getOrNull(engine.PlayerEntity)
    const camera = Transform.getOrNull(engine.CameraEntity)
    const info = AvatarMovementInfo.getOrNull(engine.PlayerEntity)
    if (!player || !camera || !info) return
    const position = player.position
    const firstAtSpawn = !previous
    const changedParcelPosition = previous && Vector3.distanceSquared(previous, position) > 9
    if (changedParcelPosition) gaspLaneNeedsSeed = true
    if (changedParcelPosition) {
      gaspAirOriginY=undefined
      gaspFloorProbe?.reset()
      gaspTrackingFall=false
    }
    if (changedParcelPosition) gaspTraversal?.reset()
    if (reset || (parityWarmup === undefined && (!previous || changedParcelPosition))) {
      groundOrigin = undefined
      previousGroundInput = undefined
      if (core) core._reset(-Quaternion.toEulerAngles(player.rotation).y * radians)
      else if (mode === 4) voxell?.reset(Math.PI - Quaternion.toEulerAngles(camera.rotation).y * radians)
      else if (mode === 5) {
        if (parityWarmup === undefined) sousa?.reset()
      }
      else if (mode===6 && parityWarmup===undefined) orpan?.reset()
      else if (mode===7 && parityWarmup===undefined) carousel?.reset(Quaternion.toEulerAngles(camera.rotation).y*radians)
      else if (mode===8 && parityWarmup===undefined) emm?.reset()
      else if (mode===9 && parityWarmup===undefined) o3de?.reset(Quaternion.toEulerAngles(camera.rotation).y*radians)
      else if (mode===itsAshnMode && parityWarmup===undefined) itsAshn?.reset(Quaternion.toEulerAngles(camera.rotation).y*radians)
      else if (mode===kinemaMode) kinema?.reset()
      else if (ponton) {
        ponton.reset()
        pontonSkin?.reset()
      }
      remainder = 0
      gizmos.clear()
    }
    previous = { ...position }
    const x = axis(InputAction.IA_RIGHT, InputAction.IA_LEFT)
    const z = axis(InputAction.IA_FORWARD, InputAction.IA_BACKWARD)
    const length = Math.hypot(x, z) || 1
    const sprint = Number(inputSystem.isPressed(InputAction.IA_MODIFIER))
    const strafe = Number(inputSystem.isPressed(InputAction.IA_WALK))
    const jumpPressed = isGaspMode(mode) && inputSystem.isPressed(InputAction.IA_JUMP)
    const jump = jumpPressed && !gaspLive
    const sceneYaw = Quaternion.toEulerAngles(camera.rotation).y * radians
    const usesGaspFrames=gaspInputFrames&&Boolean(gaspLive||gaspMotor)
    const inputTail=usesGaspFrames?(info as typeof info & {movementInput?:GaspMovementInputTail}).movementInput:undefined
    if (gaspMotor && firstAtSpawn) gaspMotor.reset(0,0,Quaternion.toEulerAngles(player.rotation).y*radians,sceneYaw,GASP_CLOCK_BOOT_FRAMES)
    if (gaspLive && firstAtSpawn) gaspLive.reset(Quaternion.toEulerAngles(player.rotation).y*radians,sceneYaw,{clockBootFrames:GASP_CLOCK_BOOT_FRAMES})
    const inputX = (x*Math.cos(sceneYaw) + z*Math.sin(sceneYaw)) / length
    const inputZ = (z*Math.cos(sceneYaw) - x*Math.sin(sceneYaw)) / length
    const isHolden = mode > 0 && mode < 3
    const isPonton = mode === 3
    const isVoxell = mode === 4
    const isSousa = mode === 5
    const isOrpan = mode === 6
    const turn=isOrpan ? axis(InputAction.IA_ACTION_3,InputAction.IA_ACTION_4) : 0
    const isCarousel = mode === 7
    const isEmm = mode === 8
    const isO3de = mode === 9
    const isGasp = isGaspMode(mode)
    const showGaspLane = gaspLive || gaspWorldLane && isGasp && !gaspCmc && mode!==gaspCmcMode
    const isItsAshn = mode === itsAshnMode
    const isKinema = mode === kinemaMode
    const cameraYaw = (mode ? 0 : Math.PI) - sceneYaw
    const elapsed = info.previousStepTime || info.stepTime || dt
    const isCppReference = mode === 0 || isHolden && (mode === 1 || nativeRigTrace || !!groundedMovement)
    const canArm = isCppReference || isPonton || isVoxell || isSousa || isOrpan || isCarousel || isEmm || isO3de || isItsAshn || isGasp || isKinema
    const captureInput = canArm
    const traceLimit=gaspFreestyle&&gaspLive?7200:480
    if ((reset || (inspector.debug.replay && !isVoxell)) && canArm) {
      if (isCppReference) core!._reset(0)
      else if (isPonton) {
        ponton!.reset()
        pontonSkin?.reset()
      }
      else if (isVoxell) { voxellStartYaw=sceneYaw; voxell!.reset(Math.PI-sceneYaw); replayTick=undefined }
      else if (isO3de) o3de!.reset(sceneYaw)
      else if (isItsAshn) { itsAshnStartYaw=sceneYaw; itsAshn!.reset(itsAshnStartYaw) }
      else if (gaspLive) gaspLive.reset(0,sceneYaw,{clockBootFrames:GASP_CLOCK_BOOT_FRAMES})
      else if (gaspMotor) gaspMotor.reset(0,0,0,sceneYaw,GASP_CLOCK_BOOT_FRAMES)
      else if (isGasp) gasp!.reset(sceneYaw)
      else if (isKinema) kinema!.reset()
      else if (isEmm) emm!.reset()
      else if (isCarousel) carousel!.reset(sceneYaw)
      else if (isOrpan) orpan!.reset()
      else sousa!.reset()
      gaspLaneNeedsSeed = true
      if(usesGaspFrames)gaspFrameStream.reset(inputTail)
      gaspRecentSteps.length=0
      gaspRecentBatches.length=0
      gaspJumpHeld=jumpPressed
      gaspJumpPending=false
      gaspTraversal?.reset()
      gaspFloorProbe?.reset()
      gaspTrackingFall=false
      if(gaspStrafe){
        gaspStrafe=false
        console.log('[mm-references] GASP strafe off')
      }
      gaspAirOriginY=undefined
      gaspInputTime=0
      animation.reset()
      remainder = 0
      parityWarmup = isCarousel ? 50 : 60
      if (captureInput) {
        traceTicks=-1;traceBatch=[];traceRun++
        gaspWarmup=gaspLive?{run:traceRun,initialYaw:0,initialCameraYaw:sceneYaw,frozenCount:0,
          clockBootFrames:GASP_CLOCK_BOOT_FRAMES,warmup:[]}:undefined
        const base=AvatarBase.getOrNull(engine.PlayerEntity)
        const outfit=AvatarEquippedData.getOrNull(engine.PlayerEntity)
        if (base && outfit) console.log('[mm-capture-outfit] '+JSON.stringify({
          run:traceRun,body:base.bodyShapeUrn,wearables:outfit.wearableUrns,
        }))
      }
      inspector.debug.replay = false
    }
    const gaspAirAtStart=gaspLive?.airState
    if(gaspTraversal){
      const moving=Boolean(inputX||inputZ)
      traversalDirection.x=moving?inputX:Math.sin(state[2])
      traversalDirection.z=moving?inputZ:Math.cos(state[2])
      gaspTraversal.update(position,traversalDirection,elapsed,moving)
    }
    if(gaspAirAtStart&&gaspLive){
      if(parityWarmup===undefined || parityWarmup===0){
        if(!gaspJumpHeld && (jumpPressed || inputSystem.isTriggered(InputAction.IA_JUMP,PointerEventType.PET_DOWN)))
          gaspJumpPending=true
      }
      gaspJumpHeld=jumpPressed
      const verticalSpeed=info.actualVelocity?.y
      if(gaspAirOriginY===undefined)gaspAirOriginY=position.y-gaspAirAtStart.height
      if(!gaspLive.traversalMoving&&verticalSpeed!==undefined){
        const resting=!gaspAirAtStart.airborne&&!gaspAirAtStart.landed&&Math.abs(verticalSpeed)<.08
        const observedHeight=position.y-gaspAirOriginY
        const walkingHeight=gaspLive.walkingHeight!
        const belowSupport=observedHeight<gaspAirAtStart.supportHeight+walkingHeight-.08
        if(gaspFloorProbe&&parityWarmup===undefined){
          if(!gaspTrackingFall&&belowSupport&&verticalSpeed<-.15){
            gaspLive.leaveSupport?.(observedHeight,verticalSpeed)
            gaspTrackingFall=true
          }
          if(gaspTrackingFall){
            const floor=gaspFloorProbe.poll(position)
            if(floor!==undefined)gaspLive.observeFloor?.(floor-gaspAirOriginY)
            if(gaspAirAtStart.airborne&&Math.abs(verticalSpeed)<.08&&observedHeight<=gaspAirAtStart.height+.08){
              gaspLive.observeFloor?.(observedHeight)
            }
            if(gaspAirAtStart.airborne)gaspFloorProbe.request(position)
            else{
              gaspFloorProbe.reset()
              gaspTrackingFall=false
            }
          }else if(resting&&Math.abs(gaspAirAtStart.height-observedHeight)>=.08){
            gaspLive.observeFloor?.(observedHeight)
          }else if(resting)gaspAirOriginY=position.y-gaspAirAtStart.height
        }else if(resting)gaspAirOriginY=position.y-gaspAirAtStart.height
      }
    }
    function recordGaspWarmup() {
      if(!gaspWarmup)return
      const {warmup,...metadata}=gaspWarmup
      for(let offset=0;offset<warmup.length;offset+=10) {
        console.log('[mm-gasp-warmup] '+JSON.stringify({...metadata,offset,total:warmup.length,warmup:warmup.slice(offset,offset+10)}))
      }
      gaspWarmup=undefined
    }
    if (!inputTail && parityWarmup === 0 && (x || z || turn || jump || gaspJumpPending)) {
      parityWarmup = undefined
      if (captureInput) traceTicks=0
      recordGaspWarmup()
    }
    if (inspector.debug.replay && isVoxell && skinReady) {
      voxell!.reset(Math.PI)
      parityWarmup=undefined
      remainder = 0
      replayTick = -Math.round(replay.settle*replay.fps)
      replayEvent = 0
      gizmos.clear()
      inspector.debug.replay = false
      console.log('[mm-references] Voxell reference replay started')
    }
    if (x || z || reset) replayTick = undefined
    let gizmoX = inputX, gizmoZ = inputZ
    let steps = 0, vx = 0, vy = 0, vz = 0
    const sample = {x,z,strafe,sprint,yaw:sceneYaw}
    const old = previousGroundInput ?? sample
    if(groundedMovement==='edges')previousGroundInput=sample
    // Recover normal slow/background frames, but bound work after tab suspension.
    remainder = Math.min(.25, remainder + elapsed)
    const tick=isCarousel ? carousel!.dt : TICK
    const consumedGroundInput:number[][]|undefined=groundedMovement && (traceTicks>=0||inputTail) ? [] : undefined
    let gaspStepDt=0,gaspStepX=0,gaspStepZ=0,gaspStepY=0,gaspJumpSampled=false
    function advanceGasp(control:Readonly<GaspMoverControl>,delta:number) {
      if(gaspLive){
        if(control.jump&&gaspTraversal&&groundOrigin&&gaspAirOriginY!==undefined){
          const airborne=!!gaspLive.airState?.airborne
          let feet=position,speed=Math.hypot(state![3],state![4])
          if(!airborne){
            // Stock Enhanced Input checks the sweep after the current walking
            // step. Keep the pre-trigger pose history while predicting that step.
            gaspLive.predictStepDisplacement(delta,gaspTraversalStep)
            gaspTraversalFeet.x=position.x+gaspTraversalStep.x
            gaspTraversalFeet.y=position.y
            gaspTraversalFeet.z=position.z+gaspTraversalStep.z
            feet=gaspTraversalFeet
            speed=gaspTraversalStep.speed
          }
          const chosen=gaspTraversal.inspect(feet,traversalDirection,{...groundOrigin,y:gaspAirOriginY},
            gaspLive.traversalQueryFrame(),speed,airborne)
          if(chosen){
            console.log('[mm-gasp-traversal] '+JSON.stringify(chosen))
            const action=gaspTraversalPlayback?.prepare(chosen)
            if(action)gaspLive.queueTraversal(action)
          }
        }
        const heightBefore=gaspLive.airState?.height
        const rotationMode=gaspAim?'aim':gaspStrafe?'strafe':undefined
        gaspLive.step(rotationMode?{...control,rotationMode}:control,delta)
        const height=gaspLive.airState?.height
        if(heightBefore!==undefined&&height!==undefined)gaspStepY=(height-heightBefore)/delta
      }
      else if(gaspMotor){
        const {x,z,yaw,vx,vz}=gaspMotor.step(control,delta)
        state![0]=x;state![1]=z;state![2]=yaw
        state![3]=vx;state![4]=vz
      }
    }
    const armGasp=()=>console.log('[mm-references] GASP parity start armed')
    if(inputTail){
      remainder=0
      const inputSamples:number[][]=[]
      const lastFrame=inputTail.frames[inputTail.frames.length-1]?.frame
      gaspFrameStream.drain(inputTail,(control,delta,source)=>{
        // Jump comes from the scene's SDK input stream. Use it once on the
        // newest stamped step instead of rewriting already sampled inputs.
        const jumpThisStep=gaspJumpPending&&delta>0&&source.frame===lastFrame
        if(parityWarmup===0&&(control.right||control.forward||jumpThisStep)){
          parityWarmup=undefined
          traceTicks=0
          recordGaspWarmup()
        }
        if(parityWarmup===undefined){
          if(traceTicks>=0){
            const row=[source.frame,source.dt,source.buttons,source.cameraYaw]
            if(jumpThisStep||gaspStrafe||gaspAim)row.push(Number(jumpThisStep))
            if(gaspStrafe||gaspAim)row.push(Number(gaspStrafe))
            if(gaspAim)row.push(1)
            inputSamples.push(row)
            gaspInputTime+=delta
          }
          if(delta===0)return
          const beforeX=state![0],beforeZ=state![1]
          if(jumpThisStep){
            advanceGasp({...control,jump:true},delta)
            gaspJumpPending=false
            gaspJumpSampled=true
          }else advanceGasp(control,delta)
          gaspStepDt=delta
          gaspStepX=state![0]-beforeX
          gaspStepZ=state![1]-beforeZ
          gaspRecentSteps.push(delta)
          if(gaspRecentSteps.length>5)gaspRecentSteps.shift()
          consumedGroundInput?.push([control.right,control.forward,Number(control.walk),Number(control.sprint),control.cameraYaw/radians])
          vx+=state![3]
          vz+=state![4]
          steps++
        }else if(parityWarmup>0 && delta>0) {
          gaspWarmup?.warmup.push([source.frame,delta,control.cameraYaw])
          advanceGasp({right:0,forward:0,cameraYaw:control.cameraYaw,walk:false,sprint:false},delta)
          if(--parityWarmup===0)armGasp()
        }else if(gaspWarmup&&parityWarmup===0){
          gaspWarmup.frozenCount++
        }
      })
      if(inputSamples.length) {
        console.log('[mm-gasp-input] '+JSON.stringify({run:traceRun,through:gaspFrameStream.request.acknowledgedFrame,
          dropped:gaspFrameStream.dropped,time:gaspInputTime,samples:inputSamples}))
      }
    }
    while (!inputTail && remainder + 1e-7 >= tick) {
      const previousStep=groundedMovement==='edges' && remainder>=2*tick-1e-7
      const input=previousStep?old:sample
      const stepLength=Math.hypot(input.x,input.z)||1
      const stepYaw=previousStep ? old.yaw+Math.atan2(Math.sin(sceneYaw-old.yaw),Math.cos(sceneYaw-old.yaw))*
        Math.max(0,1-(remainder-tick)/Math.max(elapsed,tick)) : sceneYaw
      const stepX=previousStep?(input.x*Math.cos(stepYaw)+input.z*Math.sin(stepYaw))/stepLength:inputX
      const stepZ=previousStep?(input.z*Math.cos(stepYaw)-input.x*Math.sin(stepYaw))/stepLength:inputZ
      consumedGroundInput?.push([input.x,input.z,input.strafe,input.sprint,stepYaw/radians])
      if (parityWarmup !== undefined && canArm) {
        if (parityWarmup > 0) {
          if (isCppReference) core!._step(0,0,0,0,cameraYaw)
          else if (isPonton) {
            ponton!.step(0,0)
            pontonSkin?.advance(state,orientations)
          }
          else if (isVoxell) voxell!.step(0,0,false)
          else if (isO3de) o3de!.step(0,0,sceneYaw)
          else if (isItsAshn) itsAshn!.step(0,0)
          else if (gaspLive||gaspMotor) {
            gaspWarmup?.warmup.push([null,tick,stepYaw])
            advanceGasp({right:0,forward:0,cameraYaw:stepYaw,walk:false,sprint:false},tick)
          }
          else if (isGasp) gasp!.step(0,0)
          else if (isKinema) kinema!.step({right:0,forward:0,cameraYaw:stepYaw/radians,walk:false,sprint:false})
          else if (isEmm) emm!.step(0,0)
          else if (isCarousel) carousel!.step(0,0,sceneYaw)
          else if (isOrpan) orpan!.step(0,0,false)
          else sousa!.step(0,0)
          if (--parityWarmup === 0) {
            const names = ['Simple','Classic','Learned','Ponton','Voxell','Sousa','OrpanAp','Carousel','EMM','O3DE','ItsAshn']
            console.log('[mm-references] '+(isKinema ? 'Kinema' : isGasp ? 'GASP' : names[mode])+' parity start armed')
          }
        } else if (gaspWarmup) gaspWarmup.frozenCount++
      } else if (core) core._step(input.x/stepLength,input.z/stepLength,isHolden?input.strafe:input.sprint,
        isHolden?0:input.strafe,(mode ? 0 : Math.PI)-stepYaw)
      else if (isVoxell) {
        let run = Boolean(input.sprint)
        if (replayTick !== undefined) {
          if (replayTick >= Math.round(replay.duration*replay.fps)) break
          while (replayEvent+1 < replay.events.length && replayTick >= Math.round(replay.events[replayEvent+1].t*replay.fps)) replayEvent++
          const event = replay.events[replayEvent]
          gizmoX = replayTick < 0 ? 0 : event.right
          gizmoZ = replayTick < 0 ? 0 : event.fwd
          run = replayTick >= 0 && event.sprint
          replayTick++
        }
        voxell?.step(replayTick===undefined?stepX:gizmoX, replayTick===undefined?-stepZ:-gizmoZ,
          run, inspector.debug.enabled && inspector.debug.candidates,
          inspector.debug.enabled && inspector.debug.poses)
      }
      else if (isSousa) sousa?.step(-stepX,stepZ)
      else if (isOrpan) orpan?.step(stepX,-stepZ,Boolean(input.sprint),turn)
      else if (isCarousel) carousel?.step(input.x,input.z,stepYaw)
      else if (isEmm) emm?.step(stepX,stepZ,Boolean(input.strafe))
      // The O3DE input graph scales each axis by six. Keyboard diagonals
      // retain both axis amplitudes and request a longer goal vector.
      else if (isO3de) o3de?.step(input.x,input.z,stepYaw)
      else if (isItsAshn) itsAshn?.step(stepX,stepZ,Boolean(input.strafe),Boolean(input.sprint))
      else if (gaspLive||gaspMotor) {
        advanceGasp({right:input.x,forward:input.z,cameraYaw:stepYaw,
          walk:Boolean(input.strafe),sprint:Boolean(input.sprint),jump:gaspJumpPending},tick)
        gaspJumpPending=false
      }
      else if (isGasp) gasp?.step(stepX,stepZ,Boolean(input.strafe),Boolean(input.sprint),jump,
        Math.abs(info.actualVelocity?.y ?? 0)<.09,stepYaw)
      else if (isKinema) kinema!.step({right:input.x,forward:input.z,cameraYaw:stepYaw/radians,
        walk:Boolean(input.strafe),sprint:Boolean(input.sprint)})
      else if (ponton) {
        ponton.step(stepX,stepZ)
        pontonSkin?.advance(state,orientations)
      }
      remainder -= tick
      vx += state[3]
      vz += state[4]
      if (gasp) vy+=gasp.verticalSpeed
      steps++
    }
    const xSign = mode === 0 || isSousa ? -1 : 1
    const zSign = isHolden || isVoxell || isOrpan || isCarousel ? -1 : 1
    velocity.x = xSign * positionScale * (steps ? vx/steps : state[3])
    velocity.y = gasp && parityWarmup===undefined ? steps ? vy/steps : gasp.verticalSpeed : -1.5
    velocity.z = zSign * positionScale * (steps ? vz/steps : state[4])
    const gaspAir=gaspLive?.airState
    if(gaspAir&&gaspAirOriginY!==undefined&&parityWarmup===undefined&&
        (gaspAir.airborne||gaspAir.landed||gaspLive?.traversalMoving)){
      const applyTime=inputTail?info.stepTime||elapsed:elapsed
      const targetY=gaspAirOriginY+gaspAir.height
      const stepVelocity=steps?gaspStepY:gaspAir.vy
      velocity.y=stepVelocity+(targetY-position.y-stepVelocity*applyTime)/Math.max(applyTime,.05)
    }else if(gaspJumpSampled&&gaspLive&&gaspStepDt>0&&gaspFrameStream.dropped===0){
      // The sampled edge queues its impulse for Mover's next step. Explorer
      // can consume the scene reply on that same step, even on a two-frame drain.
      gaspLive.predictStepDisplacement(gaspStepDt,gaspNextDisplacement)
      if(gaspNextDisplacement.y>0)velocity.y=gaspNextDisplacement.y/gaspStepDt
    }
    // F arms a bounded diagnostic capture. Keep the actual worker input and
    // the number of fixed ticks delivered per render frame for native replay.
    if (!groundedMovement && captureInput && traceTicks>=0 && steps) {
      traceTicks+=steps
      if (isCppReference) {
        traceBatch.push([Date.now(),traceTicks,steps,x/length,z/length,isHolden?strafe:sprint,
          isHolden?0:strafe,cameraYaw,state[5],state[6],state[2],state[8+3*5],state[8+3*(isHolden?9:11)]])
      } else if (isSousa) {
        traceBatch.push([Date.now(),traceTicks,steps,inputX,inputZ,state[5],sousa!.clipTime,state[2]])
      } else if (isVoxell) {
        const c=Math.cos(voxellStartYaw), s=Math.sin(voxellStartYaw)
        traceBatch.push([Date.now(),traceTicks,steps,inputX*c-inputZ*s,inputZ*c+inputX*s,sprint,
          state[5],voxell!.clipTime,state[2],voxellStartYaw,state[8+3*toeIndices[0]],state[8+3*toeIndices[1]]])
      } else if (isEmm || isPonton) {
        traceBatch.push([Date.now(),traceTicks,steps,inputX,inputZ,isEmm ? strafe : 0,state[5],state[2]])
      } else if (isCarousel) {
        traceBatch.push([Date.now(),traceTicks,steps,x,z,sceneYaw,state[5],Math.PI-state[2],
          state[8+3*5],state[8+3*9],state[0],-state[1]])
      } else if (isO3de) {
        traceBatch.push([Date.now(),traceTicks,steps,inputX*length,inputZ*length,o3de!.selectedRow,o3de!.take,
          o3de!.clipTime,o3de!.previousTake,o3de!.previousTime,o3de!.blendWeight,state[2]])
      } else if (isItsAshn) {
        traceBatch.push([Date.now(),traceTicks,steps,inputX,inputZ,strafe,sprint,state[5],itsAshn!.clipTime,state[2],itsAshnStartYaw])
      } else if (gaspLive) {
        const row:(number|string)[]=[Date.now(),traceTicks,steps,inputX,inputZ,strafe,sprint,state[5],gaspLive.phase,
          state[2],state[0],state[1],velocity.x,velocity.z,gaspLive.clip,gaspLive.currentState]
        const frame=gaspFrameStream.request.acknowledgedFrame
        if(inputTail&&frame!==undefined){
          row.push(frame,gaspInputTime)
          if(gaspAir)row.push(gaspAir.height,Number(gaspAir.airborne))
        }
        traceBatch.push(row)
      } else if (isGasp) {
        traceBatch.push([Date.now(),traceTicks,steps,inputX,inputZ,strafe,sprint,state[5],gasp!.time,
          state[2],state[0],state[1],velocity.x,velocity.z,gasp!.clip,gasp!.phase,velocity.y,Number(jump)])
      } else if (isKinema) {
        traceBatch.push([Date.now(),traceTicks,steps,x,z,sceneYaw/radians,state[5],kinema!.time,state[2],state[0],state[1],state[6]])
      } else {
        traceBatch.push([Date.now(),traceTicks,steps,inputX,-inputZ,sprint,state[5],state[6],
          state[8+3*17],state[8+3*21],velocity.x,velocity.z,turn])
      }
      // DesktopDriver truncates each console entry at 2,000 characters.
      // Four full-precision rows fit even when both input axes are fractional.
      if (traceBatch.length===4 || traceTicks>=traceLimit) {
        const traceName = isKinema ? 'kinema' : isGasp ? 'gasp' : ['simple','classic','learned','ponton','voxell','sousa','orpan','carousel','emm','o3de','itsashn'][mode]
        console.log('[mm-'+traceName+'-trace] '+JSON.stringify([traceRun,traceBatch]))
        traceBatch=[]
      }
    }
    if (parityWarmup === 0) velocity.x = velocity.z = 0
    if(groundedMovement || gaspLive && inputTail){
      if(groundedMovement!=='baseline' && parityWarmup===undefined && groundOrigin){
        const rootX=xSign*positionScale*(state[0]+remainder*state[3])
        const rootZ=zSign*positionScale*(state[1]+remainder*state[4])
        // Explorer holds the last issued velocity between scene updates.
        // The stamped solver root is already at the end of the current physics
        // step. Correct only the error left after that step's velocity integral.
        const applyTime=inputTail?info.stepTime||0:0
        // A long frame still integrates velocity over its full delta. Keep the
        // correction gain at most one even when the previous update was short.
        let horizon=inputTail?Math.max(applyTime,.05):Math.max(.05,Math.min(.12,elapsed*2))
        // Mover integrates whole milliseconds. Use realized displacement per
        // stamped frame rather than the velocity at the end of that frame.
        let targetVX=xSign*positionScale*(gaspStepDt?gaspStepX/gaspStepDt:state[3])
        let targetVZ=zSign*positionScale*(gaspStepDt?gaspStepZ/gaspStepDt:state[4])
        let appliedVX=targetVX,appliedVZ=targetVZ
        let nextDt=0
        if(gaspLive&&applyTime>0&&steps>0) {
          gaspRecentBatches.push(steps>1)
          if(gaspRecentBatches.length>6)gaspRecentBatches.shift()
        }
        if(gaspLive&&!gaspLive.traversalMoving&&!gaspAir?.airborne&&!gaspAir?.landed&&applyTime>0&&steps>1&&gaspFrameStream.dropped===0&&info.requestedVelocity){
          // A batch indicates a missed reply deadline. The current frame can
          // still use the held command. Mover has already cached the input
          // for its next step, so only that step's duration needs estimating.
          const sortedSteps=[...gaspRecentSteps].sort((a,b)=>a-b)
          const typicalSteps=sortedSteps.length>=3?sortedSteps.slice(1,-1):sortedSteps
          nextDt=typicalSteps.reduce((sum,step)=>sum+step,0)/typicalSteps.length
          gaspLive.predictStepDisplacement(nextDt,gaspNextDisplacement)
          targetVX=xSign*positionScale*gaspNextDisplacement.x/nextDt
          targetVZ=zSign*positionScale*gaspNextDisplacement.z/nextDt
          appliedVX=info.requestedVelocity.x
          appliedVZ=info.requestedVelocity.z
          horizon=Math.max(nextDt,.05)
        }
        const remainingX=rootX+groundOrigin.x-position.x,remainingZ=rootZ+groundOrigin.z-position.z
        const afterHeldX=remainingX-appliedVX*applyTime,afterHeldZ=remainingZ-appliedVZ*applyTime
        if(nextDt>0 && applyTime>nextDt*1.5 &&
            gaspRecentBatches.filter(Boolean).length*3<gaspRecentBatches.length*2) {
          // A rare batch during a long frame may still get a same-frame reply.
          // Give equal position-error weight to immediate and next-frame use.
          velocity.x=(remainingX+afterHeldX+targetVX*nextDt)/(applyTime+nextDt)
          velocity.z=(remainingZ+afterHeldZ+targetVZ*nextDt)/(applyTime+nextDt)
        }else{
          velocity.x=targetVX+afterHeldX/horizon
          velocity.z=targetVZ+afterHeldZ/horizon
        }
      }else{
        groundOrigin={x:position.x-xSign*positionScale*state[0],z:position.z-zSign*positionScale*state[1]}
      }
    }
    // Voxell's forward is +Z in Bevy world coordinates. The Explorer player faces local -Z.
    const orientation = ((isPonton || isEmm || isO3de || isGasp || isKinema ? -state[2] : state[2]) / radians + (isHolden || isVoxell || isOrpan || isCarousel ? 540 : 360)) % 360
    if (groundedMovement) {
      // Compare capsule heading in SDK X/Z space. AvatarMovement applies the
      // opposite sign from the heading reported by the movement trace.
      const groundFacing=isPonton ? -ponton!.movementYaw/radians :
        isVoxell || isSousa || isOrpan || isItsAshn ? -orientation : orientation
      const requestedFacing=(groundFacing%360+360)%360
      if (traceTicks>=0) {
        traceTicks+=steps
        const row=[Date.now(),traceTicks,steps,x,z,strafe,sprint,sceneYaw/radians,elapsed,
          xSign*positionScale*state[0],zSign*positionScale*state[1],xSign*positionScale*state[3],zSign*positionScale*state[4],
          requestedFacing,velocity.x,velocity.z,consumedGroundInput??[]]
        // Keep each record below the console transport's per-entry limit.
        console.log('[mm-ground-trace] '+JSON.stringify([traceRun,[row]]))
      }
      const request:Parameters<typeof AvatarMovement.createOrReplace>[1] & {inputFrames?:GaspMovementInputRequest}={
        velocity,groundDirection:down,orientation:requestedFacing,
      }
      if(usesGaspFrames)request.inputFrames=gaspFrameStream.request
      AvatarMovement.createOrReplace(engine.PlayerEntity,request)
      return
    }
    const idle = !gizmoX && !gizmoZ && Math.hypot(velocity.x,velocity.z)<.18
    const exactCarouselTime=isCarousel && inspector.carouselPrecise()
    const clipTime = isVoxell ? voxell!.clipTime : isSousa ? sousa!.clipTime :
      isItsAshn ? itsAshn!.clipTime-itsAshn!.clips[state[5]].t0 : gasp ? gasp.time : isKinema ? kinema!.time : 0
    let selectedAnimation = gaspLive ? undefined : animation.sample(animationBank(mode),state[5],clipTime,
      state[6],steps,idle,isOrpan ? orpan!.fittedFade : isGasp ? gasp!.settings.blend : isKinema ? .15 : inspector.playerFade(),
      info.activeAnimationState,exactCarouselTime || isItsAshn || isGasp || isKinema)
    if (selectedAnimation && isOrpan) selectedAnimation.speed = orpan!.speed
    if (selectedAnimation && isCarousel) selectedAnimation.speed=exactCarouselTime ? 0 : 1/(60*tick)
    if (selectedAnimation && (isItsAshn || isGasp || isKinema)) selectedAnimation.speed=0
    // Prime just the next contiguous piece of a long take before its seam.
    // Keep its handle through the first frame that consumes it.
    const upcoming=animation.upcoming()
    if (nextPiece && nextPiece.src!==upcoming && (upcoming || nextPiece.src!==selectedAnimation?.src)) {
      engine.removeEntity(nextPiece.entity)
      readyClips.delete(nextPiece.src)
      nextPiece=undefined
    }
    if (upcoming && !nextPiece) {
      nextPiece={entity:engine.addEntity(),src:upcoming}
      AssetLoad.create(nextPiece.entity,{assets:[upcoming]})
    }
    if (nextPiece && !readyClips.has(nextPiece.src) && AssetLoadLoadingState.has(nextPiece.entity)) {
      for(const event of AssetLoadLoadingState.get(nextPiece.entity))
        if(event.asset===nextPiece.src && event.currentState===LoadingState.FINISHED) readyClips.add(event.asset)
    }
    // Keep playing the previous matched clip while the new GLB streams.
    // Retain only the selected piece, even when the inspector changes modes.
    if (compactPreload!==undefined && AssetLoadLoadingState.has(compactPreload)) {
      for (const event of AssetLoadLoadingState.get(compactPreload))
        if (event.currentState===LoadingState.FINISHED) readyClips.add(event.asset)
    }
    const previousAnimation=lastAnimation
    const wanted=selectedAnimation?.src
    if (canArm && selectedAnimation && !readyClips.has(selectedAnimation.src)) {
      const src = selectedAnimation.src
      if (src !== preloading?.src) {
        if (preloading) engine.removeEntity(preloading.entity)
        preloading = {entity:engine.addEntity(),src,age:0,done:false}
        AssetLoad.create(preloading.entity,{assets:[src]})
      }
      if (!preloading.done) {
        preloading.age += dt
        if (AssetLoadLoadingState.has(preloading.entity)) {
          for (const event of AssetLoadLoadingState.get(preloading.entity)) {
            if (event.asset === src && event.currentState >= LoadingState.NOT_FOUND) preloading.done = true
          }
        }
        // Older clients may not publish preload feedback.
        if (preloading.age >= 1) preloading.done = true
      }
      if (!preloading.done && lastAnimation) selectedAnimation = {...lastAnimation, playbackTime:undefined}
    }
    if (selectedAnimation) {
      // Godot's blending queue samples each outgoing animation at the time it
      // was interrupted. Stop that player cursor before crossfading to the next.
      if (isSousa && previousAnimation && wanted!==previousAnimation.src && sousa!.outgoing &&
          (selectedAnimation.src===previousAnimation.src || (previousAnimation.speed!==0 && sousa!.incomingWeight<.5))) {
        const old=sousa!.outgoing, time=outgoingSousaTime(previousAnimation.src,old.take,old.time)
        if(time!==undefined) selectedAnimation={...previousAnimation,speed:0,playbackTime:time}
      }
      if (isSousa && previousAnimation && selectedAnimation.transitionSeconds>0) {
        selectedAnimation.transitionSeconds=previousAnimation.src===selectedAnimation.src
          ? previousAnimation.transitionSeconds : sousa!.remainingFade()
      }
      lastAnimation=selectedAnimation
    }
    const movement: Parameters<typeof AvatarMovement.createOrReplace>[1] &
      {localPose?:GaspAvatarPose,inputFrames?:GaspMovementInputRequest} = {
      velocity,groundDirection:down,orientation,animation:selectedAnimation,
    }
    if(usesGaspFrames)movement.inputFrames=gaspFrameStream.request
    if (gaspLive?.clip && gaspAvatarPose) {
      const pose=gaspAvatarPose(gaspLive.componentPose)
      movement.localPose=pose
      if(gaspFreestyle&&traceTicks>0&&steps){
        const {rawHipsOffset,hipsOffset,rotations}=pose
        const frame=gaspFrameStream.request.acknowledgedFrame
        const bones=rotations.map(({bone,rotation:{x,y,z,w}})=>[bone,...[x,y,z,w].map(value=>Math.round(value*32767))])
        console.log('[mm-gasp-player-frame] '+JSON.stringify({run:traceRun,frame,tick:traceTicks,
          montage:gaspLive.traversalPose,rawHipsOffset,hipsOffset,bones}))
      }
    }
    AvatarMovement.createOrReplace(engine.PlayerEntity,movement)
    const target = Transform.getMutable(retarget.model).position
    target.x = position.x - Math.cos(sceneYaw) * 1.04
    target.y = position.y-(gaspLive?.airPoseLift??0)
    target.z = position.z + Math.sin(sceneYaw) * 1.04
    if (inspector.debug.profile) {
      const base = AvatarBase.getOrNull(engine.PlayerEntity)
      const outfit = AvatarEquippedData.getOrNull(engine.PlayerEntity)
      if (base?.bodyShapeUrn && outfit) {
        if (profileAvatar === undefined) {
          profileAvatar = engine.addEntity()
          Transform.create(profileAvatar)
        }
        if (base !== previousBase || outfit !== previousOutfit) {
          AvatarShape.createOrReplace(profileAvatar, {id:'reference-profile', name:'', bodyShape:base.bodyShapeUrn,
            skinColor:base.skinColor, eyeColor:base.eyesColor, hairColor:base.hairColor, wearables:[...outfit.wearableUrns],
            forceRender:[...(outfit.forceRender ?? [])], emotes:[]})
          previousBase = base
          previousOutfit = outfit
          console.log('[mm-references] SDK profile shape · ' + base.bodyShapeUrn + ' · ' + outfit.wearableUrns.length + ' wearables')
        }
        const shapeTransform = Transform.getMutable(profileAvatar)
        shapeTransform.position = { ...target, y:position.y }
        shapeTransform.rotation = { ...player.rotation }
      }
    } else if (profileAvatar !== undefined) {
      engine.removeEntity(profileAvatar)
      profileAvatar = undefined
      previousBase = previousOutfit = null
    }
    retarget.update(isKinema ? 10 : isGasp ? 9 : isItsAshn ? 8 : isO3de ? 7 : isEmm ? 6 : isOrpan ? 5 : isSousa ? 4 : isVoxell ? 3 : isPonton ? 2 : isHolden || isCarousel ? 1 : 0,
      state, orientations, profileAvatar === undefined, isPonton ? pontonSkin?.torsoDirection(state,orientations) : undefined)
    footprints?.update(position,state,inspector.debug.obstacles)
    if (inspector.debug.expanded) {
      const clip = isVoxell ? voxell?.clips[state[5]]?.split(/[\\/]/).pop() : isSousa ? sousa?.clips[state[5]]?.name : isOrpan ? orpan?.clipName : isO3de ? o3deClips[o3de!.take] : undefined
      inspector.update(state[5], Math.hypot(velocity.x, velocity.z),
        isHolden ? (state[6] ? 'Learned' : 'Classic') :
          gaspLive ? gaspLive.currentState+(gaspAim?' · Aim':gaspStrafe?' · Strafe':'')+' · '+state[5]+' layers' : gasp ? gasp.segment.kind+' · '+gasp.phase.toFixed(2)+' s' : state[6] + ' matches',
        isKinema ? kinema!.clip : gaspLive?.clip ?? gasp?.clip ?? (isItsAshn ? itsAshn?.clips[state[5]]?.name : clip))
    }
    // The original skeleton stays visible beside the Explorer avatar.
    const origin = Transform.getMutable(rig).position
    if (showGaspLane) {
      // The replay teleports to its start after arming. Anchor to that spawn
      // during warm-up, then keep the lane fixed throughout the actual take.
      if (gaspLaneNeedsSeed || parityWarmup!==undefined) {
        gaspLane.reset(position, sceneYaw, state[0], state[1])
        gaspLaneNeedsSeed = false
      }
      gaspLane.place(origin, state[0], state[1])
    } else {
      origin.x = position.x + Math.cos(sceneYaw) * .90
      origin.y = position.y
      origin.z = position.z - Math.sin(sceneYaw) * .90
    }
    mannequin?.update(state)
    const recordingRig=nativeRigTrace && steps>0 && traceTicks>0
    function recordRig(sample: readonly (readonly [string, ...number[]])[] | undefined) {
      if(!sample?.length || !state) return
      const wall=Date.now()
      const round=(value:number)=>+value.toFixed(5)
      if(gaspLive){
        const data=encodeGaspRigTrace(sample)
        const packet='[mm-gasp-rig-frame] '+JSON.stringify({run:traceRun,tick:traceTicks,wall,total:sample.length,
          selection:state[5],root:[state[0],state[1],state[2]].map(round),
          lane:[origin.x,origin.y,origin.z].map(round),player:[position.x,position.y,position.z].map(round),data})
        if(data&&packet.length<1960){
          if(gaspRigTraceRun!==traceRun){
            gaspRigTraceRun=traceRun
            console.log('[mm-gasp-rig-bones] '+JSON.stringify({run:traceRun,names:sample.map(row=>row[0])}))
          }
          console.log(packet)
          return
        }
      }
      // Keep each transport packet below the DevTools console line limit.
      for(let first=0;first<sample.length;first+=8) {
        const joints=sample.slice(first,first+8).map(([name,...values])=>[name,...values.map(x=>+x.toFixed(6))])
        console.log('[mm-right-rig] '+JSON.stringify({run:traceRun,tick:traceTicks,wall,total:sample.length,first,
          selection:state[5],root:[state[0],state[1],state[2]],
          lane:showGaspLane?[origin.x,origin.y,origin.z]:undefined,
          player:showGaspLane?[position.x,position.y,position.z]:undefined,joints}))
      }
    }
    if(recordingRig && mannequin) recordRig(mannequin.readPose())
    const yaw = state[2]
    if (isItsAshn && inspector.debug.enabled && inspector.debug.paths) {
      // Native trajectory has one history sample before three future samples.
      for (let i=0;i<3;i++) {
        itsAshnForecast[2*i]=debugPath[3*(i+1)]-state[0]
        itsAshnForecast[2*i+1]=debugPath[3*(i+1)+2]-state[1]
      }
    }
    if (isKinema && inspector.debug.enabled && inspector.debug.paths) kinema!.forecast()
    gizmos.update(origin, isItsAshn ? itsAshnForecast : debugPath, positionScale, xSign, zSign, {
      x: gizmoX, z: gizmoZ, vx: velocity.x, vz: velocity.z,
      facing: {x:xSign*Math.sin(yaw), y:0, z:zSign*Math.cos(yaw)},
    }, inspector.debug, !isHolden && !isCarousel && !isO3de && !isItsAshn, isVoxell ? voxell?.candidates : undefined,
      isVoxell && inspector.debug.candidates ? voxell?.candidateOffset : undefined)
    if (voxell) gizmos.poses(origin,voxell.candidateOffset,voxell.joints,
      isVoxell && inspector.debug.enabled && inspector.debug.poses ? voxell.posePreview : undefined)
    if (simpleSkin?.update(state,orientations) || pontonSkin?.update(state,orientations) || sousaSkin?.update(state,orientations) || rin?.update(state,orientations) || kinemaSkin?.update(state,orientations) ||
      (ch24 && carousel && ch24.update(carousel.nativeOrientations))) {
      if (!skinReady) for (const bone of bones) VisibilityComponent.createOrReplace(bone.entity,{visible:false})
      skinReady=true
      if (recordingRig) recordRig(simpleSkin?.readPose() ?? pontonSkin?.readPose() ??
        sousaSkin?.readPose() ?? rin?.readPose() ?? kinemaSkin?.readPose() ?? ch24?.readPose())
      if (traceTicks>=traceLimit) traceTicks=-1
      return
    }
    if (model !== undefined && orientations) {
      if (!joints.length) {
        const paths = GltfContainerLoadingState.getOrNull(model)?.nodePaths ?? []
        const pathsByJoint = modelJoints.map(name => paths.find(path => path.split('/').pop() === name))
        if (pathsByJoint.every(path => path !== undefined)) for (const path of pathsByJoint) {
          const joint = engine.addEntity()
          Transform.create(joint, { parent: model })
          GltfNode.create(joint, { path })
          joints.push(joint)
        }
      }
      if (!skinReady && joints.length && joints.every(joint =>
        GltfNodeState.getOrNull(joint)?.state === GltfNodeStateValue.GNSV_READY)) {
        skinReady = true
        VisibilityComponent.getMutable(model).visible = true
        for (const bone of bones) VisibilityComponent.createOrReplace(bone.entity, { visible: false })
        console.log('[mm-references] original ' + (isGasp ? 'GASP' : isItsAshn ? 'ItsAshn' : isVoxell ? 'Voxell' : 'Holden') + ' skin ready')
      }
      if (skinReady) {
        for (let i = 0; i < joints.length; i++) {
          const t = Transform.getMutable(joints[i])
          const p = 7 + i * 3, q = i * 4
          t.position.x = state[p] - state[0]
          t.position.y = state[p + 1]
          if (isGasp) {
            // Undo the basis rotation that Epic's glTF exporter baked into the model.
            t.position.z = state[p + 2] - state[1]
            t.rotation.x = Math.SQRT1_2*(orientations[q]+orientations[q+2])
            t.rotation.y = Math.SQRT1_2*(orientations[q+1]-orientations[q+3])
            t.rotation.z = Math.SQRT1_2*(orientations[q+2]-orientations[q])
            t.rotation.w = Math.SQRT1_2*(orientations[q+3]+orientations[q+1])
            continue
          }
          t.position.z = state[1] - state[p + 2]
          t.rotation.x = -orientations[q]
          t.rotation.y = -orientations[q + 1]
          t.rotation.z = orientations[q + 2]
          t.rotation.w = orientations[q + 3]
        }
        if(recordingRig) recordRig(joints.map((entity,i)=>{
          const {position,rotation}=Transform.get(entity)
          return [modelJoints[i],position.x,position.y,position.z,rotation.x,rotation.y,rotation.z,rotation.w]
        }))
        if (traceTicks>=traceLimit) traceTicks=-1
        if (replayTick !== undefined && replayTick > 0 && steps) {
          const toes = toeIndices.map(i=>Transform.get(joints[i]).position)
          console.log('[mm-voxell-pose] '+JSON.stringify([replayTick-1,state[5],state[0],state[1],
            ...toes.flatMap(p=>[p.x,p.y,p.z])]))
          if (replayTick === Math.round(replay.duration*replay.fps)) {
            replayTick = undefined
            console.log('[mm-references] Voxell reference replay complete')
          }
        }
        return
      }
    }
    if (traceTicks>=traceLimit) traceTicks=-1
    for (const bone of bones) {
      const a = bone.parent, b = bone.child
      const dx = xSign * (state[b] - state[a]), dy = state[b + 1] - state[a + 1], dz = zSign * (state[b + 2] - state[a + 2])
      const size = Math.hypot(dx, dy, dz)
      const t = Transform.getMutable(bone.entity)
      t.position.x = xSign * ((state[a] + state[b]) / 2 - state[0]) * positionScale
      t.position.y = (state[a + 1] + state[b + 1]) / 2 * positionScale
      t.position.z = zSign * ((state[a + 2] + state[b + 2]) / 2 - state[1]) * positionScale
      heading.x = dx; heading.y = dy; heading.z = dz
      t.rotation = size * positionScale > .0001 ? Quaternion.fromToRotation(Vector3.Up(), heading) : Quaternion.Identity()
      t.scale.x = t.scale.z = size * positionScale * .18
      t.scale.y = size * positionScale
    }
  })
}
