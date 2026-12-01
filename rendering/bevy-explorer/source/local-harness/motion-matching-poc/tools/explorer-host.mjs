import { spawn } from 'node:child_process'
import { access, cp, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const args=process.argv.slice(2),references=args.includes('--references')
const compareAt=args.indexOf('--compare')
const compareCheckout=compareAt<0?undefined:args.splice(compareAt,2)[1]
const [checkout, hostPort = '5173'] = args.filter(arg=>arg!=='--references')
if (!checkout) throw Error('Pass the DCL-ONE checkout with the prepared web engine and bridge build')
if(compareAt>=0 && (!compareCheckout || !references || hostPort!=='5173')) throw Error('Pass --compare and the built engine worktree alongside the standard reference host')
const root = fileURLToPath(new URL('../', import.meta.url))
const web = resolve(checkout, 'rendering/bevy-explorer/source/react-web')
const local = join(root, '.local')
const bridge = join(local, 'bridge')
const client = `http://localhost:${hostPort}`
const scene=references ? join(local,'references-scene') : root
const port=references ? '8132':'8127'
const realm=references?'http://127.0.0.1:8135':'sdk7testscenes.dcl.eth'
const compareScene=join(local,'references-ordered')
const comparePort='8173'
const comparePkg=compareCheckout && resolve(compareCheckout,'rendering/bevy-explorer/source/deploy/web/engine/pkg')
const active=async url=>{
  try {return (await fetch(url,{signal:AbortSignal.timeout(1500)})).ok}
  catch {return false}
}
if(references)await access(join(scene,'bin','game.js')).catch(()=>{
  throw Error('Build the reference scene first with tools/reference/build-reference-lab.ps1')
})
if(comparePkg) {
  await access(join(comparePkg,'build-info.json'))
  await access(join(compareScene,'bin','game.js'))
}

if (!references || !(await active('http://localhost:8110/about'))) {
  await mkdir(bridge, { recursive: true })
  for (const name of ['bin', 'images', 'sounds', 'main.crdt', 'package.json', 'scene.json', '.dclignore']) {
    await cp(join(web, 'bridge-scene', name), join(bridge, name), { recursive: true })
  }
}

const commands = join(root, 'node_modules', '@dcl', 'sdk-commands')
const sdk = JSON.parse(await readFile(join(commands, 'package.json'), 'utf8'))
const sdkCli = join(commands, typeof sdk.bin === 'string' ? sdk.bin : sdk.bin['sdk-commands'])
const children = []
const previews=[[scene,port],[bridge,'8110']]
if(comparePkg)previews.push([compareScene,comparePort])
for(const [cwd,previewPort] of previews) {
  if(references && await active(`http://localhost:${previewPort}/about`))continue
  children.push(spawn(process.execPath,[sdkCli,'start','--port',previewPort,'--no-browser','--no-client','--skip-build','--no-watch'],
    {cwd,stdio:'inherit',windowsHide:true}))
}
if(references && !(await active(realm+'/about')))
  children.push(spawn(process.execPath,[join(root,'tools/reference/offline-track.mjs')],{stdio:'inherit',windowsHide:true}))
if(comparePkg && !(await active('http://localhost:5184/engine/pkg/build-info.json')))
  children.push(spawn(process.execPath,[join(root,'tools/reference/engine-package-host.mjs'),'5184',comparePkg],{stdio:'inherit',windowsHide:true}))

let closing = false
let vite
async function stop(code) {
  if (closing) return
  closing = true
  for (const child of children) child.kill()
  if (vite) await vite.close()
  process.exit(code)
}
for (const child of children) child.once('exit', code => { if (!closing) void stop(code || 1) })
process.once('SIGINT', () => void stop(0))
process.once('SIGTERM', () => void stop(0))

try {
  process.env.BRIDGE_SCENE_PREVIEW = '0'
  process.chdir(web)
  if(!references || !(await active(client+'/engine/pkg/build-info.json'))) {
    const { createServer } = await import(pathToFileURL(join(web, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href)
    vite = await createServer({
      root: web, configFile: join(web, 'vite.config.ts'), configLoader: 'runner',
      cacheDir: join(local, 'vite-cache'), server: { host: 'localhost', port: Number(hostPort), strictPort: true },
    })
    await vite.listen()
  }
  const url = new URL(client)
  if(references) {
    const endpoints=[realm+'/about',`http://localhost:${port}/about`,'http://localhost:8110/about']
    if(comparePkg)endpoints.push('http://localhost:'+comparePort+'/about','http://localhost:5184/engine/pkg/build-info.json')
    for(const endpoint of endpoints) {
      for(let i=0;!(await active(endpoint));i++){
        if(i>=90)throw Error('Could not start '+endpoint)
        await new Promise(done=>setTimeout(done,1000))
      }
    }
    for(const [folder,previewPort] of previews.filter(([folder])=>folder!==bridge)) {
      const content='http://localhost:'+previewPort+'/content'
      const entities=await (await fetch(content+'/entities/active',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({pointers:['0,0']})})).json()
      const game=entities[0]?.content.find(entry=>entry.file==='bin/game.js')
      if(!game || !Buffer.from(await (await fetch(content+'/contents/'+game.hash)).arrayBuffer())
        .equals(await readFile(join(folder,'bin','game.js'))))throw Error('Port '+previewPort+' serves a different scene from '+folder)
    }
  }
  url.search = new URLSearchParams({ baseDomain: 'decentraland.zone', realm,
    position: '24,44', portables: `http://localhost:${port}`, bridgePort: '8110' })
  console.log(`Motion Matching preview: ${url.href}`)
  if(comparePkg) {
    const served=await (await fetch('http://localhost:5184/engine/pkg/build-info.json')).json()
    const expected=JSON.parse(await readFile(join(comparePkg,'build-info.json'),'utf8'))
    if(!expected.wasmSha256 || served.wasmSha256!==expected.wasmSha256)throw Error('The comparison port is serving a different engine package')
    url.port='5184'
    url.searchParams.set('portables','http://localhost:'+comparePort)
    console.log('Motion Matching comparison: '+url.href)
  }
} catch (error) {
  console.error(error)
  await stop(1)
}
