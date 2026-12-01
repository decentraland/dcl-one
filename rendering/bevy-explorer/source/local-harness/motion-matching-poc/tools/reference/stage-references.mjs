import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { readVoxellData } from './voxell-data.mjs'

const root = resolve(import.meta.dirname, '../..')
const build = resolve(root, '.local/simple-port-build')
const sceneName=process.env.MM_REFERENCE_SCENE || 'references-scene'
const carouselPrecise=process.env.MM_CAROUSEL_PRECISE ?? '0'
const nativeRigTrace=process.env.MM_NATIVE_RIG === '1'
const groundedMovement=process.env.MM_GROUND_MOVEMENT || ''
if (!['','baseline','root','edges'].includes(groundedMovement)) throw Error('Expected baseline, root or edges grounded movement preview')
const referenceLinks=process.env.MM_REFERENCE_LINKS || ''
if (referenceLinks && !/^http:\/\/localhost:[0-9]{4,5}$/.test(referenceLinks)) throw Error('Use a loopback reference launcher URL')
const itsAshnEnabled=process.env.MM_NIGHT_ITSASHN === '1'
const itsAshn=resolve(root,'.local/night-itsashn')
const gaspEnabled=process.env.MM_GASP === '1'
const gaspCmc=process.env.MM_GASP_VARIANT === 'cmc'
const gaspBoth=gaspEnabled && process.env.MM_GASP_VARIANT === 'both'
const gaspWorldLane=gaspEnabled && process.env.MM_GASP_WORLD_LANE === '1'
const gaspGroundDrive=Boolean(gaspEnabled && groundedMovement && process.env.MM_GASP_GROUND_DRIVE === '1')
const gaspInputFrames=Boolean(gaspEnabled&&process.env.MM_GASP_INPUT_FRAMES==='1')
const gaspFreestyle=Boolean(gaspInputFrames&&process.env.MM_GASP_FREESTYLE==='1')
const gaspLiveDirectory=process.env.MM_GASP_LIVE_DIR
const gaspLiveEnabled=Boolean(gaspEnabled && !gaspCmc && !groundedMovement && gaspLiveDirectory)
const gaspTraversalDirectory=gaspLiveEnabled?process.env.MM_GASP_TRAVERSAL_DIR:undefined
const gaspTraversalPlayback=gaspTraversalDirectory?process.env.MM_GASP_TRAVERSAL_PLAYBACK_DIR:undefined
const gasp=resolve(root,'.local/night-gasp',gaspCmc ? 'export-cmc' : 'export')
const gaspCmcDirectory=resolve(root,'.local/night-gasp/export-cmc')
const kinemaEnabled=process.env.MM_KINEMA === '1'
const kinema=resolve(root,'.local/ground-parity/kinema-build')
const sousaBank=process.env.MM_SOUSA_BANK ?? resolve(root,'.local/sousa-port-data')
if (!['0','1'].includes(carouselPrecise)) throw Error('MM_CAROUSEL_PRECISE must be 0 or 1')
if(!/^[a-z0-9-]+$/.test(sceneName)) throw Error('Expected a local reference scene directory name')
const scene = resolve(root,'.local',sceneName)
await mkdir(resolve(scene,'src'),{recursive:true})
await mkdir(resolve(scene,'src/controllers'),{recursive:true})
await mkdir(resolve(scene,'assets'),{recursive:true})

const database = await readFile(resolve(build, 'simple.db'))
await mkdir(resolve(scene, 'data'), { recursive: true })
const bones = database.readInt32LE(8)
const parents = Array.from({length:bones}, (_,i) => database.readInt32LE(356 + i*28))
if (parents.length !== 38 || parents[0] !== -1 || parents.some((p,i) => i > 0 && (p<0 || p>=i))) {
  throw Error('Invalid Simple skeleton')
}
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
pkg.scripts.preview = pkg.scripts.preview.replace('8127', '8132')
const meta = JSON.parse(await readFile(resolve(root, 'scene.json'), 'utf8'))
meta.display = {title: 'Motion Matching References', description: 'Interactive reference controllers'}
const manifest = []
const playerDir = resolve(root,'.local/player-clips')
const playerClips = JSON.parse(await readFile(resolve(playerDir,'manifest.json'),'utf8'))
playerClips.emm = JSON.parse(await readFile(resolve(root,'.local/emm-port-data/player-clips.json'),'utf8'))
playerClips.o3de = JSON.parse(await readFile(resolve(root,'.local/o3de-port-data/player-clips.json'),'utf8'))
playerClips.itsashn = itsAshnEnabled ?
  JSON.parse(await readFile(resolve(itsAshn,'data/itsashn-player-clips.json'),'utf8')) : []
playerClips.gasp = gaspEnabled ? JSON.parse(await readFile(resolve(gasp,'gasp-player-clips.json'),'utf8')) : []
playerClips.gaspCmc = gaspBoth ? JSON.parse(await readFile(resolve(gaspCmcDirectory,'gasp-player-clips.json'),'utf8'))
  .map(piece => ({ ...piece, key: piece.key.replace('mm_gasp_', 'mm_gasp_cmc_') })) : []
playerClips.kinema = kinemaEnabled ? JSON.parse(await readFile(resolve(kinema,'kinema-player-clips.json'),'utf8')) : []
const gaspMetadata = gaspEnabled ? JSON.parse(await readFile(resolve(gasp,'motion.json'),'utf8')) : undefined
const gaspCmcMetadata = gaspBoth ? JSON.parse(await readFile(resolve(gaspCmcDirectory,'motion.json'),'utf8')) : undefined
const gaspLiveMetadata = gaspLiveEnabled ? JSON.parse(await readFile(resolve(gaspLiveDirectory,'manifest.json'),'utf8')) : undefined
const playerOutput = resolve(scene,'assets/player')
await mkdir(playerOutput,{recursive:true})
for (const [name,bank] of groundedMovement ? [] : Object.entries(playerClips)) {
  const sourceDir = name==='simple' ? resolve(root,'.local/simple-fit-bank') : name==='gasp' ? gasp :
    name==='gaspCmc' ? gaspCmcDirectory : name==='kinema' ? kinema : playerDir
  for (const {key} of bank) {
    const sourceKey = name==='gaspCmc' ? key.replace('mm_gasp_cmc_', 'mm_gasp_') : key
    const input=resolve(sourceDir,sourceKey+'.glb'), output=resolve(playerOutput,key+'.glb')
    if (sourceKey===key) await copyFile(input,output)
    else await writeFile(output, animationAlias(await readFile(input),key))
  }
}
// A native search can crossfade between two phases of one take. Explorer uses
// the content URN as the animation graph node; give the second cursor its own URN.
for (const piece of groundedMovement ? [] : [...playerClips.voxell,...playerClips.sousa,...playerClips.itsashn,...playerClips.kinema]) {
  const bytes=await readFile(resolve(playerOutput,piece.key+'.glb'))
  piece.alternate=piece.key+'_b'
  await writeFile(resolve(playerOutput,piece.alternate+'.glb'),animationAlias(bytes,piece.alternate))
}
function animationAlias(bytes,key) {
  const end=20+bytes.readUInt32LE(12)
  const gltf=JSON.parse(bytes.subarray(20,end))
  gltf.animations[0].name=key+'_Avatar'
  const json=Buffer.from(JSON.stringify(gltf))
  const chunk=Buffer.alloc(Math.ceil(json.length/4)*4,0x20)
  json.copy(chunk)
  const header=Buffer.from(bytes.subarray(0,20))
  header.writeUInt32LE(20+chunk.length+bytes.length-end,8)
  header.writeUInt32LE(chunk.length,12)
  return Buffer.concat([header,chunk,bytes.subarray(end)])
}
const holden = resolve(root,'.local/holden-upstream/resources')
for (const [name, input] of [
  ['simple.db', database],
  ...await Promise.all(['database.bin','projector.bin','stepper.bin','decompressor.bin'].map(async name =>
    ['resources/' + name, await readFile(resolve(holden, name))])),
  ...await Promise.all(['mmpose','mmfeatures','mmskeleton'].map(async ext => {
    const name = 'JLData.' + ext
    return [name, await readFile(resolve(root,'.local/ponton-port-data',name))]
  })),
  ['voxell.json', Buffer.from(JSON.stringify(await readVoxellData(root)))],
  ...(itsAshnEnabled ? await Promise.all(['itsashn.json','itsashn.bin'].map(async file =>
    ['itsashn/'+file, await readFile(resolve(itsAshn,'data',file))])) : []),
  ...(gaspMetadata ? [
    ['gasp/motion.json',Buffer.from(JSON.stringify({...gaspMetadata,poseEncoding:'i16'}))],
    ['gasp/motion.bin',await readFile(resolve(gasp,'motion-packed.bin'))],
  ] : []),
  ...(gaspCmcMetadata ? [
    ['gasp-cmc/motion.json',Buffer.from(JSON.stringify({...gaspCmcMetadata,poseEncoding:'i16'}))],
    ['gasp-cmc/motion.bin',await readFile(resolve(gaspCmcDirectory,'motion-packed.bin'))],
  ] : []),
  ...(gaspLiveMetadata ? [
    ['gasp-live/manifest.json',Buffer.from(JSON.stringify(gaspLiveMetadata))],
    ['gasp-live/clips.bin',await readFile(resolve(gaspLiveDirectory,'clips.bin'))],
    ['gasp-live/root-tracks.bin',await readFile(resolve(gaspLiveDirectory,'root-tracks.bin'))],
    ...await Promise.all(gaspLiveMetadata.banks.flatMap((bank,index)=>{
      const base='bank-'+index
      const files=bank.pca?[base+'.f32',base+'.pca.f32']:[base+'.f32']
      return files.map(async file=>['gasp-live/'+file,await readFile(resolve(gaspLiveDirectory,file))])
    })),
  ] : []),
  ...await Promise.all(gaspTraversalDirectory?['chooser.json','PSD_Traversal.json','PSD_Traversal.f32'].map(async file=>
    ['gasp-traversal/'+file,await readFile(resolve(gaspTraversalDirectory,file))]):[]),
  ...await Promise.all(gaspTraversalPlayback?['montages.json','clips.json','clips.bin','root-tracks.bin','clip-timing.json'].map(async file=>
    ['gasp-traversal/'+file,await readFile(resolve(gaspTraversalPlayback,file))]):[]),
  ...await Promise.all(['meta.json','poses.bin','features.bin'].map(async file =>
    ['o3de/'+file, await readFile(resolve(root,'.local/o3de-port-data',file))])),
  ...await Promise.all(['meta.json','poses.bin','features.bin'].map(async file =>
    ['emm/'+file, await readFile(resolve(root,'.local/emm-port-data',file))])),
  ...await Promise.all(['meta.json','poses.bin','features.bin','ch24-bind.json'].map(async file =>
    ['carousel/'+file, await readFile(resolve(root,'.local/carousel-data',file))])),
  ...await Promise.all(['meta.json','database.bin'].map(async file =>
    ['orpan/'+file, await readFile(resolve(root,'.local/orpan-port',file))])),
  ...await Promise.all(['samples.json','samples.bin','features.bin','clips.bin','times.bin','tree.bin'].map(async file =>
    ['sousa/'+file, await readFile(resolve(sousaBank,file))])),
  ...(kinemaEnabled ? await Promise.all(['locomotion.bin','kinema-visual-bank.json'].map(async file =>
    ['kinema/'+file, await readFile(resolve(kinema,file))])) : []),
]) {
  const base = name.replace('/', '-')
  const chunkBytes = 1024 * 1024
  const chunks = Math.ceil(input.length / chunkBytes)
  await Promise.all(Array.from({length:chunks}, (_,i) => writeFile(resolve(scene, 'data', `${base}-${i}.bin`),
    input.subarray(i * chunkBytes, (i + 1) * chunkBytes))))
  manifest.push({name,base,chunks,chunkBytes,bytes:input.length})
}
await Promise.all([
  ...['main.crdt','tsconfig.json'].map(name => copyFile(resolve(root,name),resolve(scene,name))),
  ...['itsashn.ts','itsashn-math.ts','itsashn-feet.ts','gasp.ts','gasp-pose.ts'].map(file=>copyFile(resolve(root,'references',file),resolve(scene,'src',file))),
  ...(itsAshnEnabled ? [
    copyFile(resolve(itsAshn,'data/ItsAshn.glb'),resolve(scene,'assets/ItsAshn.glb')),
    copyFile(resolve(itsAshn,'data/itsashn-bind.ts'),resolve(scene,'src/itsashn-bind.ts')),
  ] : [writeFile(resolve(scene,'src/itsashn-bind.ts'),"export {source, rest} from './sousa-bind.ts'\n")]),
  ...(gaspEnabled ? [
    copyFile(resolve(gasp,'GaspMannequin.glb'),resolve(scene,'assets/GaspMannequin.glb')),
    copyFile(resolve(gasp,'gasp-bind.ts'),resolve(scene,'src/gasp-bind.ts')),
  ] : [writeFile(resolve(scene,'src/gasp-bind.ts'),"export {source, rest} from './sousa-bind.ts'\n")]),
  ...(kinemaEnabled ? [
    copyFile(resolve(kinema,'Kinema.glb'),resolve(scene,'assets/Kinema.glb')),
    copyFile(resolve(kinema,'kinema-bind.ts'),resolve(scene,'src/kinema-bind.ts')),
  ] : [writeFile(resolve(scene,'src/kinema-bind.ts'),
    "export {source, rest} from './sousa-bind.ts'\nexport const original: {name:string,index:number,scale:number[],offset:number[],align:number[]}[] = []\n")]),
  cp(resolve(root,'references/controllers/kinema'),resolve(scene,'src/controllers/kinema'),{recursive:true}),
  cp(resolve(root,'references/gasp-mover'),resolve(scene,'src/gasp-mover'),{recursive:true}),
  copyFile(resolve(root,'references/gasp-search.ts'),resolve(scene,'src/gasp-search.ts')),
  copyFile(resolve(root,'references/controllers/contract.ts'),resolve(scene,'src/controllers/contract.ts')),
  writeFile(resolve(scene,'.dclignore'), (await readFile(resolve(root,'.dclignore'),'utf8')) + '\nsimple.db\n'),
  writeFile(resolve(scene,'src/player-clips.ts'),'export default '+JSON.stringify(playerClips)+'\n'),
  ...['index.ts','debug-panel.ts','gizmos.ts','retarget.ts','ponton.ts','voxell.ts','sousa.ts','orpan.ts','orpan-mannequin.ts','orpan-core.d.mts','carousel.ts','carousel-avatar.ts','emm.ts','emm-footprints.ts','player-animation.ts','kinema-reference.ts','simple-core.d.mts','holden-core.d.mts']
    .map(name => copyFile(resolve(root,'references',name),resolve(scene,'src',name))),
  copyFile(resolve(build,'simple-core.mjs'),resolve(scene,'src/simple-core.mjs')),
  copyFile(resolve(root,'references/simple-skin.ts'),resolve(scene,'src/simple-skin.ts')),
  copyFile(resolve(build,'simple-skin-bind.ts'),resolve(scene,'src/simple-skin-bind.ts')),
  copyFile(resolve(build,'Simple.glb'),resolve(scene,'assets/Simple.glb')),
  copyFile(resolve(root,'.local/holden-port-build/holden-core.mjs'),resolve(scene,'src/holden-core.mjs')),
  copyFile(resolve(root,'.local/holden-port-build/Holden.glb'),resolve(scene,'assets/Holden.glb')),
  copyFile(resolve(root,'.local/dcl-retarget/DclRetarget.glb'),resolve(scene,'assets/DclRetarget.glb')),
  copyFile(resolve(root,'.local/dcl-retarget/Voxell.glb'),resolve(scene,'assets/Voxell.glb')),
  copyFile(resolve(root,'.local/dcl-retarget/dcl-bind.ts'),resolve(scene,'src/dcl-bind.ts')),
  copyFile(resolve(root,'.local/dcl-retarget/sousa-bind.ts'),resolve(scene,'src/sousa-bind.ts')),
  copyFile(resolve(root,'.local/dcl-retarget/orpan-bind.ts'),resolve(scene,'src/orpan-bind.ts')),
  copyFile(resolve(root,'.local/dcl-retarget/emm-bind.ts'),resolve(scene,'src/emm-bind.ts')),
  copyFile(resolve(root,'.local/o3de-port-data/o3de-bind.ts'),resolve(scene,'src/o3de-bind.ts')),
  copyFile(resolve(root,'.local/emm-port-data/bryce-bind.ts'),resolve(scene,'src/bryce-bind.ts')),
  copyFile(resolve(root,'references/emm-bryce.ts'),resolve(scene,'src/emm-bryce.ts')),
  copyFile(resolve(root,'.local/emm-port-data/Bryce.glb'),resolve(scene,'assets/Bryce.glb')),
  copyFile(resolve(root,'.local/ponton-port-data/joe-bind.ts'),resolve(scene,'src/joe-bind.ts')),
  copyFile(resolve(root,'.local/ponton-port-data/Joe.glb'),resolve(scene,'assets/Joe.glb')),
  copyFile(resolve(root,'references/carousel-skin.ts'),resolve(scene,'src/carousel-skin.ts')),
  copyFile(resolve(root,'references/orpan-fade.ts'),resolve(scene,'src/orpan-fade.ts')),
  copyFile(resolve(root,'references/o3de.ts'),resolve(scene,'src/o3de.ts')),
  copyFile(resolve(root,'references/o3de-skin.ts'),resolve(scene,'src/o3de-skin.ts')),
  copyFile(resolve(root,'.local/o3de-port-data/o3de-skin-bind.ts'),resolve(scene,'src/o3de-skin-bind.ts')),
  copyFile(resolve(root,'.local/o3de-port-data/Rin.glb'),resolve(scene,'assets/Rin.glb')),
  copyFile(resolve(root,'.local/carousel-data/ch24.glb'),resolve(scene,'assets/CarouselCh24.glb')),
  copyFile(resolve(root,'references/sousa-skin.ts'),resolve(scene,'src/sousa-skin.ts')),
  copyFile(resolve(root,'.local/sousa-skin/sousa-skin-bind.ts'),resolve(scene,'src/sousa-skin-bind.ts')),
  copyFile(resolve(root,'.local/sousa-skin/Sousa.glb'),resolve(scene,'assets/Sousa.glb')),
  copyFile(resolve(root,'.local/orpan-port/orpan-core.mjs'),resolve(scene,'src/orpan-core.mjs')),
  writeFile(resolve(scene,'src/voxell-running-turns.ts'),'export default '+await readFile(resolve(root,'tools/reference/voxell-running-turns.json'),'utf8')),
  writeFile(resolve(scene,'src/simple-skeleton.ts'), 'export default '+JSON.stringify(parents)+'\n'),
  writeFile(resolve(scene,'src/reference-assets.ts'), 'export const carouselPreciseDefault = '+carouselPrecise+
    '\nexport const nativeRigTrace = '+nativeRigTrace+'\nexport const itsAshnEnabled = '+itsAshnEnabled+
    '\nexport const gaspEnabled = '+gaspEnabled+'\nexport const gaspCmc = '+gaspCmc+
    '\nexport const gaspBoth = '+gaspBoth+'\nexport const gaspWorldLane = '+gaspWorldLane+
    '\nexport const gaspGroundDrive = '+gaspGroundDrive+
    '\nexport const gaspInputFrames = '+gaspInputFrames+
    '\nexport const gaspLiveEnabled = '+gaspLiveEnabled+
    '\nexport const gaspFreestyle = '+gaspFreestyle+
    '\nexport const kinemaEnabled = '+kinemaEnabled+
    '\nexport const referenceLinks = '+JSON.stringify(referenceLinks)+
    "\nexport const groundedMovement: '' | 'baseline' | 'root' | 'edges' = "+JSON.stringify(groundedMovement)+
    '\nexport default '+JSON.stringify(manifest)+'\n'),
  writeFile(resolve(scene,'package.json'), JSON.stringify(pkg)),
  writeFile(resolve(scene,'scene.json'), JSON.stringify(meta)),
])
