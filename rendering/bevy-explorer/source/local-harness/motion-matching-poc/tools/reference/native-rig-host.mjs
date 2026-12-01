import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root=resolve(import.meta.dirname,'../..')
const sceneName=process.env.MM_REFERENCE_SCENE||'references-rig'
if(!/^[a-z0-9-]+$/.test(sceneName)) throw Error('Expected a local reference scene directory name')
const scene=join(root,'.local',sceneName)
const install=join(root,'node_modules','@dcl','sdk-commands')
const pkg=JSON.parse(await readFile(join(install,'package.json'),'utf8'))
const cli=join(install,typeof pkg.bin==='string'?pkg.bin:pkg.bin['sdk-commands'])
const port=process.argv[2]??'8174'
if(!/^\d+$/.test(port) || Number(port)<1024 || Number(port)>65535) throw Error('Invalid diagnostic preview port')
const inUse=await fetch('http://localhost:'+port+'/about',{signal:AbortSignal.timeout(1500)}).then(()=>true,()=>false)
if(inUse) throw Error('Diagnostic preview port '+port+' is already in use')
const run=(file,args,options)=>new Promise((done,fail)=>{
  const child=spawn(process.execPath,[file,...args],{stdio:'inherit',windowsHide:true,...options})
  child.once('error',fail)
  child.once('exit',code=>code===0?done():fail(Error(file+' exited '+code)))
})
await run(join(import.meta.dirname,'stage-references.mjs'),[],{
  cwd:root,env:{...process.env,MM_REFERENCE_SCENE:sceneName,MM_CAROUSEL_PRECISE:'1',MM_NATIVE_RIG:'1'},
})
// Generated SDK declarations import ../ecs from the wrong package directory.
// Keep source types checked and apply this only to the diagnostic scene.
const configPath=join(scene,'tsconfig.json')
const config=JSON.parse(await readFile(configPath,'utf8'))
config.compilerOptions.skipLibCheck=true
await writeFile(configPath,JSON.stringify(config,null,2))
await run(cli,['build','--skip-install','--production'],{cwd:scene})
await run(cli,['start','--port',port,'--no-browser','--no-client','--skip-build','--no-watch'],{cwd:scene})
