import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Freeze only wall-clock scheduling and pin the author's dependency URLs locally. */
export async function prepareOrpanBrowser(destination, cache = resolve(import.meta.dirname,'../../.local/orpan-render'), {fixedClock = true} = {}) {
  const local=resolve(import.meta.dirname,'../../.local')
  const source=await readFile(resolve(local,'orpan-upstream/index.html'),'utf8')
  const digest=createHash('sha256').update(source.replaceAll('\r\n','\n')).digest('hex')
  assert.equal(digest,'815954ae4f96723ea694a0f0922a0143a20635941b6a8ee5c3da2de933339902')
  await mkdir(destination,{recursive:true})
  const scripts=[...source.matchAll(/<script src="(https:\/\/[^"]+)"/g)].map(match=>match[1])
  let html=fixedClock ? source.replace('<head>','<head><script>window.requestAnimationFrame = () => 0</script>') : source
  for(const [i,url] of scripts.entries()) {
    const file='library-'+i+'.js'
    let bytes
    try { bytes=await readFile(resolve(cache,file)) }
    catch(error) {
      if(error.code!=='ENOENT') throw error
      const response=await fetch(url)
      assert(response.ok,url+' '+response.status)
      bytes=new Uint8Array(await response.arrayBuffer())
    }
    await writeFile(resolve(destination,file),bytes)
    html=html.replace('src="'+url+'"','src="'+file+'"')
  }
  const page=resolve(destination,'viewer.html')
  await writeFile(page,html)
  return {page,digest}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const destination = process.argv[2] ?? resolve(import.meta.dirname,'../../.local/orpan-play')
  const result = await prepareOrpanBrowser(destination, undefined, {fixedClock:false})
  console.log(result.page)
}
