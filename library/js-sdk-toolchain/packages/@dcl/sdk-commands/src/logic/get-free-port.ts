import * as net from 'net'

// search upward from 8000 (portfinder's contract) so the preview URL stays stable across runs
const BASE_PORT = 8000
const HIGHEST_PORT = 65535

const ANY_ADDRESS = '0.0.0.0'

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

/**
 * Finds a free port from 8000 up when `port` names none. `host` is the address the server
 * will bind (HTTP_SERVER_HOST). The probe binds 0.0.0.0 and then `host`:
 * - a hostless listen binds the IPv6 wildcard, which on macOS coexists with an IPv4 listener
 *   and reports ports as free that the real server then fails to bind (EADDRINUSE);
 * - a listen on 0.0.0.0 can succeed there while another program holds the port on one
 *   address, such as 127.0.0.1, so the address the server binds is probed as well.
 */
export async function getPort(port: number, failoverPort = 2044, host = ANY_ADDRESS) {
  const resolvedPort = port && Number.isInteger(port) ? +port : 0

  if (!resolvedPort) {
    for (let candidate = BASE_PORT; candidate <= HIGHEST_PORT; candidate++) {
      try {
        const free = await tryListen(candidate, ANY_ADDRESS)
        if (host !== ANY_ADDRESS) {
          try {
            await tryListen(free, host)
          } catch (err: any) {
            if (err?.code === 'EADDRINUSE') throw err
            // an address this machine cannot bind: the server reports it when it starts
          }
        }
        return free
      } catch {
        // busy, try the next one
      }
    }
    return failoverPort
  }

  return resolvedPort
}
