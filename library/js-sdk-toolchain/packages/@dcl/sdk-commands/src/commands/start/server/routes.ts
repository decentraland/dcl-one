import QRCode from 'qrcode'
import { Router } from '@well-known-components/http-server'
import { upgradeWebSocketResponse } from '@well-known-components/http-server/dist/ws'
import type { WebSocket } from 'ws'
import type { Workspace } from '../../../logic/workspace-validations'
import type { DataLayer } from '../data-layer/rpc'
import { handleDataLayerWs } from '../data-layer/ws'
import {
  createDataLayerAccess,
  DATA_LAYER_ALLOWED_ORIGINS,
  DATA_LAYER_TOKEN,
  isLoopbackHost,
  refuseDataLayerRequest
} from '../data-layer/access'
import { printWarning } from '../../../logic/beautiful-logs'
import type { PreviewComponents } from '../types'
import { setupEcs6Endpoints } from './endpoints'
import { setupRealmAndComms } from './realm'
import { getLanUrl } from '../utils'

export const sceneUpdateClients = new Set<WebSocket>()
export async function wireRouter(components: PreviewComponents, workspace: Workspace, dataLayer?: DataLayer) {
  const router = new Router<PreviewComponents>()

  const host = (await components.config.getString('HTTP_SERVER_HOST')) || '0.0.0.0'

  if (dataLayer) {
    const access = createDataLayerAccess({
      host,
      token: await components.config.getString(DATA_LAYER_TOKEN),
      allowedOrigins: await components.config.getString(DATA_LAYER_ALLOWED_ORIGINS)
    })
    if (access.generated) {
      printWarning(
        components.logger,
        `The data layer answers other machines, so it asks for a token: connect to /data-layer?token=${access.token}`
      )
    }

    // the editor connects again after a refusal: each reason is printed once
    const printedRefusals = new Set<string>()

    router.get('/data-layer', async (ctx, next) => {
      if (ctx.request.headers.get('upgrade') === 'websocket') {
        const refusal = refuseDataLayerRequest(
          access,
          ctx.request.headers.get('origin'),
          ctx.url.searchParams.get('token')
        )
        if (refusal) {
          if (!printedRefusals.has(refusal.body)) {
            printedRefusals.add(refusal.body)
            printWarning(components.logger, `Data layer connection refused: ${refusal.body}`)
          }
          return refusal
        }
        return upgradeWebSocketResponse((ws) => handleDataLayerWs(components, ws as any, dataLayer))
      }

      return next()
    })
  }

  router.get('/', async (ctx, next) => {
    if (ctx.request.headers.get('upgrade') === 'websocket') {
      return upgradeWebSocketResponse((ws) => initWsConnection(ws as any as WebSocket, sceneUpdateClients))
    }

    return next()
  })

  const localSceneParcels: string[] = []
  const baseParcel = workspace.projects[0].scene.scene.base
  for (const project of workspace.projects) {
    for (const parcel of project.scene.scene.parcels) {
      localSceneParcels.push(parcel)
    }
  }

  // Mobile preview QR code endpoint
  router.get('/mobile-preview', async (ctx) => {
    // a server that answers only this machine has no address a phone can reach
    if (isLoopbackHost(host)) {
      return {
        status: 404,
        body: { ok: false, error: 'The preview server answers only this machine' }
      }
    }

    const lanUrl = getLanUrl(ctx.url.port)
    if (!lanUrl) {
      return {
        status: 404,
        body: { ok: false, error: 'No LAN IP address found' }
      }
    }

    const [x, y] = baseParcel.split(',')
    const deepLink = `decentraland://open?preview=${lanUrl}&position=${x},${y}`
    const qrDataUrl = await QRCode.toDataURL(deepLink)

    return {
      headers: { 'content-type': 'application/json' },
      body: {
        ok: true,
        data: {
          url: deepLink,
          qr: qrDataUrl
        }
      }
    }
  })

  setupRealmAndComms(components, router, localSceneParcels)
  await setupEcs6Endpoints(components, router, workspace)

  components.server.setContext(components)
  components.server.use(router.allowedMethods())
  components.server.use(router.middleware())
}

const initWsConnection = (ws: WebSocket, clients: Set<WebSocket>) => {
  if (ws.readyState === ws.OPEN) {
    clients.add(ws)
  } else {
    ws.on('open', () => clients.add(ws))
  }
  ws.on('close', () => clients.delete(ws))
}
