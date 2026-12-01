import ReactEcs, { ReactEcsRenderer, UiEntity, Label } from '@dcl/sdk/react-ecs'
import { openExternalUrl } from '~system/RestrictedActions'
import { carouselPreciseDefault, gaspBoth, gaspEnabled, gaspLiveEnabled, itsAshnEnabled, kinemaEnabled, referenceLinks } from './reference-assets.ts'

type Setting = [label: string, initial: number, low: number, high: number, step: number]
const simple: Setting[] = [
  ['Walk (cm/s)',100,30,400,10], ['Run (cm/s)',220,50,600,10],
  ['Velocity half-life (s)',.27,.05,1,.01], ['Turn half-life (s)',.27,.05,1,.01],
  ['Search interval (frames)',10,1,30,1], ['Ignore nearby (frames)',20,0,60,1],
  ['Search on input',1,0,1,1], ['Inertialization',1,0,1,1], ['Blend half-life (s)',.1,.02,.4,.01],
]
const holden: Setting[] = [
  ['Velocity half-life (s)',.27,0,.5,.01], ['Turn half-life (s)',.27,0,.5,.01],
  ['Run forward (m/s)',4,0,10,.25], ['Walk forward (m/s)',1.75,0,5,.25],
  ['Blend half-life (s)',.1,0,.3,.01], ['Foot IK',1,0,1,1],
  ['Root adjustment',1,0,1,1], ['Root clamping',1,0,1,1],
]
const ponton: Setting[] = [
  ['Max speed (m/s)',2.5,.25,6,.25], ['Position half-life (s)',.5,.05,1,.05],
  ['Turn half-life (s)',.2,.05,1,.05], ['Blend half-life (s)',.1,.01,.5,.01],
  ['Search interval (frames)',10,1,30,1],
]
const voxell: Setting[] = [
  ['Walk (m/s)',2,.25,5,.25], ['Run (m/s)',2.5,.25,6,.25], ['Direction response',10,1,30,1],
  ['Blend duration (s)',.3333,.05,.65,.05], ['Match threshold',.3,.05,1,.05],
  ['Prediction threshold',.15,.05,1,.05], ['Run preset movement',0,0,1,1],
]
const sousa: Setting[] = [
  ['Speed (m/s)',3,.25,7,.25], ['Velocity half-life (s)',.5,.05,1,.05], ['Blend half-life (s)',.1,.01,.5,.01],
  ['Queries per second',2,1,20,1], ['Root motion share',.45,0,1,.05],
]
export const orpanKeys = ['wPose','wVel','wPos','wDir','thr','half','interval','tauH','acc','dec','fix','inert','smart','kd','k','strafe','idleSel','idleDwell'] as const
const orpan: Setting[] = [
  ['Pose weight',1,0,3,.05],['Velocity weight',1,0,3,.05],['Trajectory weight',1.5,0,5,.05],['Facing weight',1,0,5,.05],
  ['Switch threshold',.85,.3,1,.01],['Inertialization half-life (s)',.15,.02,.5,.01],
  ['Search interval (s)',.1,.02,.5,.01],['Turn response (s)',.2,.05,.8,.01],
  ['Acceleration (m/s²)',4.5,1,10,.1],['Deceleration (m/s²)',6,1,12,.1],['Facing correction',.8,0,3,.1],
  ['Inertialization',1,0,1,1],['Smart fallback',1,0,1,1],['KD search',1,0,1,1],['Neighbours',6,1,16,1],
  ['Strafe',0,0,1,1],['Idle pose (0 = auto)',0,0,6,1],['Idle dwell (s)',6,2,20,.5],
]
const carousel:Setting[] = [
  ['Max speed (m/s)',10,1,15,.5],['Velocity half-life (s)',.27,.02,1,.01],['Turn half-life (s)',.27,.02,1,.01],
  ['Prediction distance (ticks)',40,1,80,1],['Search interval (s)',.1,.02,.5,.01],
  ['2 · Exact player clip time',carouselPreciseDefault,0,1,1],
]
export const carouselKeys=['speed','velocityHalfLife','rotationHalfLife','predictionDistance','searchInterval'] as const
const emm:Setting[] = [['Max speed (m/s)',3,.25,6,.25],...ponton.slice(1)]
const o3de:Setting[]=[['Goal distance (m)',6,1,12,.5],['Search frequency (Hz)',5,1,20,1],
  ['Future position bias',2,.5,6,.25],['Future facing bias',3,.5,6,.25]]
export const o3deKeys=['targetDistance','searchFrequency','positionBias','rotationBias'] as const
const itsAshn:Setting[]=[['Walk (m/s)',1.3,.5,5,.1],['Jog (m/s)',4.5,1,8,.1],['Sprint (m/s)',7.5,2,10,.1],
  ['Speed half-life (s)',.25,.05,.65,.025],['Turning half-life (s)',.2,.05,.6,.025],
  ['Search interval (s)',.1,.03,.4,.01],['Blend half-life (s)',.12,.03,.36,.01]]
export const itsAshnKeys=['walk','run','sprint','velocityHalfLife','rotationHalfLife','searchInterval','blendHalfLife'] as const
const gasp:Setting[] = [['Speed scale',1,.5,2,.05],['Transition rate',1,.5,2,.05],['Blend (s)',.12,0,.3,.01],
  ['Pivot threshold (°)',50,30,85,5],['Continuous turn response',11.8,2,20,1],['Angle correction',1,0,1,.1]]
export const gaspKeys=['speedScale','response','blend','turnThreshold','steering','facing'] as const
const settings = [simple, holden, holden, ponton, voxell, sousa, orpan, carousel, emm, o3de,
  ...(itsAshnEnabled ? [itsAshn] : []), ...(gaspEnabled ? [gaspLiveEnabled ? [] : gasp] : []), ...(gaspBoth ? [gasp] : []), ...(kinemaEnabled ? [[]] : [])]
const sourceIds = ['simple','classic','learned','ponton','voxell','sousa','orpan','carousel','emm','o3de',
  ...(itsAshnEnabled ? ['itsashn'] : []), ...(gaspEnabled ? ['gasp'] : []), ...(gaspBoth ? ['gasp'] : []), ...(kinemaEnabled ? ['kinema'] : [])]

export function referenceDebug(modes: string[], select: (index: number) => void,
  change: (mode: number, option: number, value: number) => void) {
  const h = ReactEcs.createElement
  const white = { r: .93, g: .97, b: 1, a: 1 }
  const panel = { r: .04, g: .07, b: .11, a: .95 }
  const row = { r: .11, g: .17, b: .23, a: 1 }
  const active = { r: .10, g: .34, b: .40, a: 1 }
  const debug = { expanded: false, enabled: false, paths: true, vectors: true, trail: false, candidates: true, poses: false, profile: false, replay: false, obstacles:true }
  const values = settings.map(group => group.map(option => option[1]))
  let tuning = false
  let sources = false
  let linkStatus = ''
  let page = 0
  const pageSize=6
  let selected = 0
  let headline = 'Loading ' + modes[0]
  let counts = ''
  let clip = ''
  let hasCandidates = false
  function set(i: number, value: number) {
    values[selected][i] = value
    change(selected,i,value)
    console.log('[mm-references] ' + modes[selected] + ' ' + settings[selected][i][0] + ' = ' + value)
  }
  function button(label: string, action: () => void, color = row, width: number | string = '100%') {
    return h(UiEntity, { uiTransform: { height: 32, width, margin: { bottom: 4 },
      justifyContent: 'center', pointerFilter: 'block' },
      uiBackground: { color }, onMouseDown: action },
      h(Label, { value: label, fontSize: 14, color: white }))
  }
  function openReference(path: string) {
    const url = referenceLinks + path
    linkStatus = url
    void openExternalUrl({url}).catch(() => { linkStatus = 'Open in browser · ' + url })
  }
  ReactEcsRenderer.setUiRenderer(() => h(UiEntity, { uiTransform: {
    positionType: 'absolute', position: { top: 48, right: 282 }, width: 266, flexDirection: 'column',
    alignItems: 'flex-end', pointerFilter: 'none',
  } },
  h(UiEntity, {uiTransform:{width:'100%',flexDirection:'row',justifyContent:'flex-end',pointerFilter:'none'}},
    debug.expanded && referenceLinks && button(sources ? 'Controllers' : 'Compare source', () => {
      sources = !sources
      linkStatus = ''
      console.log('[mm-references] sources ' + (sources ? 'open' : 'closed'))
    }, sources ? active : panel, 145),
    button(debug.expanded ? 'DEBUG  −' : 'DEBUG  +', () => {
      debug.expanded = !debug.expanded
      if (!debug.expanded) sources = false
      console.log('[mm-references] inspector ' + (debug.expanded ? 'expanded' : 'collapsed'))
    }, panel, 93)),
  debug.expanded && sources && h(UiEntity, { uiTransform: {width:'100%',padding:10,flexDirection:'column'}, uiBackground:{color:panel} },
    h(Label, {value:modes[selected],fontSize:15,color:white}),
    button('Open original demo', () => openReference('/reference/' + sourceIds[selected])),
    !gaspBoth && button('UE GASP Mover · Bevy', () => openReference('/reference/gasp-mover')),
    button('PFNN · Bevy evaluation', () => openReference('/reference/pfnn-bevy')),
    button('PFNN · Original', () => openReference('/reference/pfnn')),
    linkStatus && h(Label, {value:linkStatus,fontSize:11,color:white})),
  debug.expanded && !sources && h(UiEntity, { uiTransform: { width: '100%', padding: 10, flexDirection: 'column' }, uiBackground: { color: panel } },
    h(Label, { value: headline, fontSize: 15, color: white }),
    ...modes.map((mode, index) => button(mode, () => select(index), selected === index ? active : row)),
    button(debug.enabled ? 'Gizmos  On' : 'Gizmos  Off', () => {
      debug.enabled = !debug.enabled
      console.log('[mm-references] gizmos ' + (debug.enabled ? 'on' : 'off'))
    }, debug.enabled ? active : row),
    button(tuning ? 'Controller settings  −' : 'Controller settings  +', () => { tuning = !tuning }),
    ...(tuning ? settings[selected].slice(page*pageSize,(page+1)*pageSize).map(([label,,low,high,step], j) => {
      const i=page*pageSize+j
      const value = values[selected][i]
      if (low === 0 && high === 1 && step === 1) return button(label + (value ? '  On' : '  Off'), () => set(i,1-value))
      const adjust = (sign: number) => set(i, Math.max(low, Math.min(high, +(value+sign*step).toFixed(4))))
      return h(UiEntity, { uiTransform: {width:'100%', height:32, flexDirection:'row', alignItems:'center', justifyContent:'space-between'} },
        button('−', () => adjust(-1),row,28), h(Label,{value:label+'  '+value,fontSize:13,color:white}), button('+', () => adjust(1),row,28))
    }) : []),
    tuning && settings[selected].length>pageSize && button('Settings '+(page+1)+' / '+Math.ceil(settings[selected].length/pageSize)+'   ›',
      () => {page=(page+1)%Math.ceil(settings[selected].length/pageSize)}),
    tuning && button('Restore native defaults', () => settings[selected].forEach((option,i)=>set(i,option[1]))),
    !tuning && button((debug.paths ? '✓  ' : '○  ') + (itsAshnEnabled && selected===10 ? 'Cyan forecast' : 'Cyan forecast / gold match'), () => { debug.paths = !debug.paths }),
    !tuning && hasCandidates && button(debug.candidates ? '✓  Violet candidates' : '○  Violet candidates', () => { debug.candidates = !debug.candidates }),
    !tuning && button(debug.vectors ? '✓  Input / velocity / facing' : '○  Input / velocity / facing', () => { debug.vectors = !debug.vectors }),
    !tuning && button(debug.trail ? '✓  Movement trail' : '○  Movement trail', () => { debug.trail = !debug.trail }),
    button(debug.profile ? 'Left · SDK profile / stock animation' : 'Left · BaseMale / matched pose', () => { debug.profile = !debug.profile }),
    !tuning && hasCandidates && button(debug.poses ? '✓  Nearest pose armatures' : '○  Nearest pose armatures', () => { debug.poses = !debug.poses }),
    !tuning && hasCandidates && button('Replay  W → D → A', () => { debug.replay = true }),
    !tuning && selected === 8 && button('Obstacle footprints  '+(debug.obstacles?'On':'Off'),()=>{debug.obstacles=!debug.obstacles}),
    !tuning && selected >= 5 && button('F · Arm LOCOMOTION start', () => { debug.replay = true }),
    h(Label, { value: counts, fontSize: 13, color: white }),
    clip && h(Label, { value: clip, fontSize: 13, color: white }),
    h(Label, { value: selected===2 ? 'Center · stock (Learned pose pending)' : 'Center · matched player     Right · original', fontSize: 12, color: white }),
  )))
  console.log('[mm-references] inspector collapsed')
  return {
    debug,
    carouselPrecise() { return !!values[7][carouselKeys.length] },
    toggleCarouselPrecise() {
      if (selected===7) set(carouselKeys.length,1-values[7][carouselKeys.length])
    },
    playerFade() {
      if (selected === 0) return values[0][7] ? values[0][8] : 0
      // AvatarMovement uses a linear fade. Match the 50% point of Sousa's
      // critically damped spring: (1 + u) exp(-u) = 0.5 at u = 1.67835.
      if (selected === 5) return values[5][2] * 1.67835 / Math.LN2
      if (selected === 6) return values[6][11] ? values[6][5]*1.67835/(2*Math.LN2) : 0
      if (selected === 7) return 0
      if (selected === 8) return values[8][3]
      if (selected === 9) return 1/values[9][1]
      if (selected === 10) return values[10][6]*1.67835/Math.LN2
      return values[selected][selected < 3 ? 4 : 3]
    },
    applySettings(index: number) { values[index].forEach((v,i)=>change(index,i,v)) },
    setMode(index: number, title: string, candidatePaths = false) {
      selected = index
      page=0
      headline = title
      hasCandidates = candidatePaths
      clip = ''
    },
    update(frame: number, pace: number, detail: string, currentClip?: string) {
      counts = (currentClip ? '' : 'Frame ' + frame + '  ·  ') + pace.toFixed(2) + ' m/s  ·  ' + detail
      clip = currentClip?.replace(/\.bvh$/i, '') ?? ''
    },
  }
}
