// A loopback server in place of the Segment host: it answers every batch with one status and keeps
// the message IDs each batch carried, never the write key or the events' contents.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { listen, type StaticServer } from './serve.ts'

export interface SegmentRequest {
  at: string
  /** The `run` of the stub when the batch came. */
  run: number
  status: number
  ids: string[]
}

export interface SegmentStub extends StaticServer {
  /** Which run of the client the next batches belong to, and what they are answered. */
  run: number
  status: number
  readonly requests: SegmentRequest[]
  /** What came that is not a batch with readable JSON: `run <n> <method> <path>`. */
  readonly unexpected: string[]
  /** The IDs in the batches of a run, in those answered `status` when it is given. */
  ids(run: number, status?: number): Set<string>
  /** How many times a batch answered 200 carried the event, over every run. */
  accepted(id: string): number
}

/** Every `messageId` in a batch, or in a list of batches. */
export function messageIds(value: unknown): string[] {
  const batches = (Array.isArray(value) ? value : [value]) as { batch?: { messageId?: string }[] }[]
  return batches.flatMap((batch) => (batch?.batch ?? []).flatMap((event) => event.messageId ?? []))
}

/** Serve the stub on `port` (0 picks a free one), over TLS with a key and certificate. */
export async function serveSegmentStub(port: number, tls?: { key: Buffer; cert: Buffer }): Promise<SegmentStub> {
  const requests: SegmentRequest[] = []
  const unexpected: string[] = []
  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const cors = {
        'access-control-allow-origin': request.headers.origin ?? '*',
        'access-control-allow-headers': request.headers['access-control-request-headers'] ?? '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-private-network': 'true'
      }
      if (request.method === 'OPTIONS') {
        response.writeHead(204, cors).end()
        return
      }
      const { run, status } = stub
      let ids: string[] | undefined
      try {
        if (request.url === '/v1/batch') ids = messageIds(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        // not JSON: kept as unexpected
      }
      if (ids) requests.push({ at: new Date().toISOString(), run, status, ids })
      else unexpected.push(`run ${run} ${request.method} ${request.url}`)
      response.writeHead(status, { ...cors, 'content-type': 'application/json' }).end('{}')
    })
  }
  const bound = await listen(tls ? createTlsServer(tls, answer) : createServer(answer), port)
  const stub: SegmentStub = {
    ...bound,
    run: 1,
    status: 200,
    requests,
    unexpected,
    ids: (run, status) => new Set(requests.filter((r) => r.run === run && (status === undefined || r.status === status)).flatMap((r) => r.ids)),
    accepted: (id) => requests.filter((r) => r.status === 200).reduce((count, r) => count + r.ids.filter((other) => other === id).length, 0)
  }
  return stub
}
