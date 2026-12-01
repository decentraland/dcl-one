import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'

const port = Number(process.argv[2] ?? 8214)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid loopback port')
const local = resolve(import.meta.dirname, '../../.local')
const path = (...parts) => join(local, ...parts)
const origin = 'http://localhost:' + port
const host = 'localhost:' + port
const token = randomBytes(32).toString('hex')
const programFiles = process.env.ProgramFiles ?? 'C:/Program Files'
const unity = join(programFiles,'Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe')
const unreal = join(programFiles,'Epic Games/UE_5.8/Engine/Binaries/Win64/UnrealEditor.exe')
const gaspProject = resolve(process.env.MM_GASP_UPROJECT ?? 'C:/DCL/UE5/GameAnimationSample/GameAnimationSample.uproject')
const o3deEngine = path('o3de-sdk','o3de_26.10')
const o3deProject = path('o3de-native')
const o3deRegistry = join(o3deProject,'Registry/reference.o3demotionreference_gamelauncher.setreg')
const sousa = path('sousa-reference','godot-motion-matching-demo-master')

function preview(portablePort) {
  const url = new URL('http://localhost:5184/')
  url.search = new URLSearchParams({baseDomain:'decentraland.zone', realm:'http://127.0.0.1:8135',
    position:'24,44', portables:'http://localhost:'+portablePort, bridgePort:'8110', guest:'1'})
  return url.href
}

function native(title, description, exe, {cwd = dirname(exe), args = [], files = [], env = {}} = {}) {
  return {title, description, exe, cwd, args, files:[exe,cwd,...files], env}
}

function unityProject(title, folder, scene) {
  const project = path(...folder)
  return native(title,'Unity opens the reference scene. Press Play, then click Game.',
    unity,{cwd:project,args:['-projectPath',project,'-openfile',join(project,scene)],files:[join(project,scene)]})
}

const holden = path('holden-upstream','controller-playtest.exe')
const targets = new Map(Object.entries({
  simple: native('Simple Motion Matching · original','WASD. Shift to run. R resets the demo.',
    path('delfem-mm-upstream','build-audit','Release','Runtime_demo_mm.exe'),
    {cwd:path('delfem-mm-upstream')}),
  classic: native('Holden Classic · original','WASD. Ctrl to walk. Leave Learned unchecked.',
    holden),
  learned: native('Holden Learned · original','Enable Learned in the demo panel. WASD to move.',
    holden),
  ponton: native('Ponton · original Unity demo','WASD to move.',path('ponton-player','PontonReference.exe'),
    {args:['-screen-fullscreen','0','-screen-width','1280','-screen-height','720']}),
  voxell: native('Voxell · original Bevy demo','Enable Play Mode. WASD to move. Shift to run.',
    path('voxell-upstream','target','debug','bevy_motion_matching.exe'),
    {cwd:path('voxell-upstream'),env:{BEVY_ASSET_ROOT:path('voxell-upstream')}}),
  sousa: native('Sousa · original Godot demo','WASD to move. Space to jump.',
    path('sousa-reference','Godot_v4.6-stable_win64.exe'),
    {cwd:sousa,args:['--path',sousa,'--script','res://playtest.gd'],files:[join(sousa,'playtest.gd')]}),
  orpan: {title:'OrpanAp · original browser demo', description:'Open the original WebGL playground.',
    url:'/orpan/viewer.html',files:[path('orpan-play','viewer.html')]},
  carousel: unityProject('CarouselDancing · original Unity demo',['carousel-native'],
    'Assets/MotionMatching/Demo/Scenes/main.unity'),
  emm: unityProject('Environment-aware · original Unity demo',['emm-capture','Unity'],
    'Assets/EnvironmentMotionMatching/Scenes/EMM_PolygonAssets/00_Environment_MainDemo.unity'),
  o3de: native('O3DE · original Controllable Character','Opens the native O3DE level.',
    join(o3deEngine,'bin/Windows/profile/Default/O3DE.GameLauncher.exe'), {
      cwd:o3deProject,files:[o3deRegistry],
      args:['--project-path='+o3deProject,'--engine-path='+o3deEngine,'--regset-file='+o3deRegistry,
        '--regset=/Amazon/AzCore/Bootstrap/connect_to_remote=0','--regset=/Amazon/AzCore/Bootstrap/wait_for_connect=0',
        '+LoadLevel','levels/motionmatching_controllablecharacter/motionmatching_controllablecharacter.spawnable']}),
  itsashn: native('ItsAshn · original Godot demo','Opens the original Godot project in play mode.',
    path('night-itsashn','godot','Godot_v4.7.2-stable_win64.exe'),
    {cwd:path('itsashn-upstream'),args:['--path',path('itsashn-upstream')],files:[path('itsashn-upstream','project.godot')]}),
  kinema: native('Kinema · original Unity demo','WASD to move. The native demo has its own camera.',
    path('day-kinema-output','stock-demo','KinemaDemo.exe'),
    {args:['-screen-fullscreen','0','-screen-width','1280','-screen-height','720']}),
  gasp: native('Epic Game Animation Sample 5.8 · original','Choose CMC or Mover in the sample. WASD, Shift, Ctrl and Space.',
    unreal,{cwd:dirname(gaspProject),args:[gaspProject,'-game','-Windowed','-ResX=1280','-ResY=720'],files:[gaspProject]}),
  'gasp-mover': {title:'UE GASP Mover · Bevy',description:'In DEBUG, select Epic · Game Animation Sample 5.8.',
    url:preview(8196)},
  'pfnn-bevy': {title:'PFNN · Bevy evaluation',description:'Use the keyboard in the local evaluation scene.',
    url:preview(8213)},
  pfnn: native('PFNN · original','Connect an Xbox-compatible gamepad first. Left stick moves, right stick controls the camera.',
    path('night-pfnn','original','pfnn.exe')),
}))

const html = value => String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
function page(res, status, title, content) {
  res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
    'Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; style-src 'unsafe-inline'",
    'X-Content-Type-Options':'nosniff'})
  res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>'+html(title)+'</title><style>body{background:#10171f;color:#f1f5f9;font:18px system-ui;margin:8vh auto;padding:0 24px;max-width:680px}'+
    'h1{font-size:32px}a{color:#9ce3f4}button{font:inherit;color:#10232a;background:#a6edfa;padding:10px 16px;border:0;border-radius:4px;cursor:pointer}li{margin:.45rem 0}</style>'+
    '<main><h1>'+html(title)+'</h1>'+content+'</main></html>')
}

const index = '<p><a href="/">All references</a></p>'
const ready = target => (target.files ?? []).every(file=>existsSync(file))

async function launch(target) {
  await new Promise((done, fail) => {
    const child = spawn(target.exe,target.args,{cwd:target.cwd,env:{...process.env,...target.env},
      detached:true,stdio:'ignore',windowsHide:false,shell:false})
    child.once('error',fail)
    child.once('spawn',()=>{child.unref();done()})
  })
}

const server = createServer(async (req,res) => {
  if (req.headers.host!==host) {res.writeHead(403).end();return}
  const url = req.url ?? ''
  if (req.method==='GET' && url==='/') {
    page(res,200,'Motion Matching references','<ul>'+[...targets].map(([id,target])=>
      '<li><a href="/reference/'+id+'">'+html(target.title)+'</a></li>').join('')+'</ul>')
    return
  }
  const orpan = /^\/orpan\/(viewer\.html|library-[0-4]\.js)$/.exec(url)
  if (req.method==='GET' && orpan) {
    try {
      const file = await readFile(path('orpan-play',orpan[1]))
      res.writeHead(200,{'Content-Type':orpan[1].endsWith('.js')?'text/javascript':'text/html','X-Content-Type-Options':'nosniff'})
      res.end(file)
    } catch {page(res,404,'Local browser demo unavailable',index)}
    return
  }
  const match = /^\/reference\/([a-z0-9-]+)$/.exec(url)
  const target = match && targets.get(match[1])
  if (!target) {page(res,404,'Reference unavailable',index);return}
  if (!ready(target)) {page(res,503,target.title,'<p>The required local files are missing.</p>'+index);return}
  if (req.method==='GET') {
    const action = target.url
      ? '<p><a href="'+html(target.url)+'">Open demo</a></p>'
      : '<form method="post"><input type="hidden" name="token" value="'+token+'"><button>Launch native window</button></form>'
    page(res,200,target.title,'<p>'+html(target.description)+'</p>'+action+index)
    return
  }
  if (req.method!=='POST' || !target.exe) {res.writeHead(405).end();return}
  if (req.headers.origin!==origin || req.headers['content-type']!=='application/x-www-form-urlencoded' ||
      req.headers['content-length']!==String(6+token.length)) {res.writeHead(403).end();return}
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks), expected = Buffer.from('token='+token)
  if (body.length!==expected.length || !timingSafeEqual(body,expected)) {res.writeHead(403).end();return}
  try {
    await launch(target)
    page(res,200,target.title,'<p>Native window launched.</p>'+index)
  } catch (error) {
    console.error(target.title,error)
    page(res,500,target.title,'<p>Could not launch the native window.</p>'+index)
  }
})
server.listen(port,'localhost',()=>console.log(origin))
