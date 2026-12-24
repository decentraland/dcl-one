// The `perf` command line on an engine without a browser: `node test/fake-perf.ts <what perf takes>`.
import path from 'node:path'
import { main } from '../profile/cli.ts'
import { fakeTools, MEASURED } from './fake-client.ts'

// each launch gets a client of its own; a scenario reads here which one it is, and of which build
let launches = 0
const code = await main(process.argv.slice(2), {
  slots: async (player) => fakeTools().slots!(player),
  openClient: async (options) => {
    if (process.env.STRAY) {
      void Promise.reject(new Error('nobody waited'))
      return fakeTools({ openMs: 60_000 }).openClient!(options)
    }
    const client = await fakeTools({ replies: MEASURED }).openClient!(options)
    const { close } = client
    process.env.LAUNCH = String(++launches)
    process.env.BUILD = path.basename(options.app ?? '')
    // more than one part of the tool closes it
    client.close = async () => (process.stdout.write(`client ${launches} closed\n`), close())
    return client
  }
})
process.exit(code)
