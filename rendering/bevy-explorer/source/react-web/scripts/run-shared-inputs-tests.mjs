import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const testFile = path.join(here, 'shared-inputs.test.mjs')
const requested = Number(process.env.SHARED_INPUTS_SHARDS || 0)
const shards = Math.max(1, Math.min(8, requested > 0 ? requested : availableParallelism()))

const runShard = (part) =>
  new Promise((resolve) => {
    const started = performance.now()
    const child = spawn(process.execPath, ['--test', testFile], {
      env: {
        ...process.env,
        SHARED_INPUTS_SHARD: `${part}/${shards}`,
        RAYON_NUM_THREADS: String(Math.min(4, Math.max(1, Math.floor(availableParallelism() / shards)))),
        UV_THREADPOOL_SIZE: '2'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => {
      out += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      err += chunk.toString()
    })
    child.on('close', (code) => {
      const passMatch = /^ℹ pass (\d+)$/m.exec(out)
      const failMatch = /^ℹ fail (\d+)$/m.exec(out)
      const pass = passMatch ? Number(passMatch[1]) : 0
      const fail = failMatch ? Number(failMatch[1]) : 0
      const ok = code === 0 && pass > 0 && fail === 0
      resolve({ part, ok, code, pass, fail, elapsed: (performance.now() - started) / 1000, out, err })
    })
  })

const started = performance.now()
const results = await Promise.all(Array.from({ length: shards }, (_, idx) => runShard(idx + 1)))
let totalPass = 0
let failed = 0
for (const result of results) {
  totalPass += result.pass
  const status = result.ok ? 'OK  ' : 'FAIL'
  console.log(
    `${status} shard ${result.part}/${shards}: ${result.pass} passed, ${result.fail} failed (${result.elapsed.toFixed(1)}s)`
  )
  if (!result.ok) {
    failed++
    console.error(`\n===== shard ${result.part}/${shards} failed (exit=${result.code}) =====`)
    if (result.out) console.error(result.out)
    if (result.err) console.error(result.err)
  }
}
const totalSeconds = ((performance.now() - started) / 1000).toFixed(1)
console.log(`shared-inputs tests: ${totalPass} passed across ${shards} shards in ${totalSeconds}s`)
if (failed > 0 || totalPass === 0) process.exit(1)
