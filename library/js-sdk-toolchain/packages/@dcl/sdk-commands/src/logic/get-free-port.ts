import * as net from 'net'

// search upward from 8000 (portfinder's contract) so the preview URL stays stable across runs
const BASE_PORT = 8000
const HIGHEST_PORT = 65535

const ANY_ADDRESS = '0.0.0.0'
const THIS_MACHINE = '127.0.0.1'

function tryListen(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : port))
    })
  })
}

/** Tells that `port` is free on `host`. An address this machine cannot bind counts as free: the server reports it when it starts. */
async function probe(port: number, host: string): Promise<void> {
  try {
    await tryListen(port, host)
  } catch (err: any) {
    if (err?.code === 'EADDRINUSE') throw err
  }
}

/**
 * Finds a free port from 8000 up when `port` names none. `host` is the address the server
 * will bind (HTTP_SERVER_HOST). The probe binds 0.0.0.0, then 127.0.0.1, then `host` when it
 * is another address:
 * - a hostless listen binds the IPv6 wildcard, which on macOS coexists with an IPv4 listener
 *   and reports ports as free that the real server then fails to bind (EADDRINUSE);
 * - a listen on 0.0.0.0 can succeed there while another program holds the port on one
 *   address. A preview server with the data layer holds it on 127.0.0.1, and one on 0.0.0.0
 *   that took the same port would leave http://127.0.0.1:<port> opening the other scene, so
 *   127.0.0.1 is probed whatever `host` is.
 */
export async function getPort(port: number, failoverPort = 2044, host = ANY_ADDRESS) {
  const resolvedPort = port && Number.isInteger(port) ? +port : 0

  if (!resolvedPort) {
    for (let candidate = BASE_PORT; candidate <= HIGHEST_PORT; candidate++) {
      try {
        const free = await tryListen(candidate, ANY_ADDRESS)
        await probe(free, THIS_MACHINE)
        if (host !== ANY_ADDRESS && host !== THIS_MACHINE) await probe(free, host)
        return free
      } catch {
        // busy, try the next one
      }
    }
    return failoverPort
  }

  return resolvedPort
}
