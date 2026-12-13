// Takes a capture output folder from another process, as another run would, and holds it until killed; or reports
// why it could not. test/captures.browser.build.test.ts starts it with `node --import tsx`.
import { prepareOut } from '../../captures/capture'

try {
  await prepareOut(process.argv[2]!)
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`)
  process.exit(1)
}
process.stdout.write('held\n')
setInterval(() => undefined, 60_000)
