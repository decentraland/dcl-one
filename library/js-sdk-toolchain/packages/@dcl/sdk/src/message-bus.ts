import type { Observer } from './internal/Observable'
import type { IEvents } from './observables'
import { onCommsMessage } from './observables'
import * as communicationsController from '~system/CommunicationsController'

// One allowance for every MessageBus of the scene. The scene's server runs the scene once, so it has one too.
const MESSAGES_PER_SECOND = 30
const BURST = 60
let allowance = BURST
let refilledAt = 0
let reported = false

function mayBeSent(): boolean {
  const now = Date.now()
  allowance = Math.min(BURST, allowance + (Math.max(0, now - refilledAt) / 1000) * MESSAGES_PER_SECOND)
  refilledAt = now
  if (allowance >= 1) {
    allowance -= 1
    return true
  }
  if (!reported) {
    reported = true
    console.error(
      `MessageBus sends at most ${MESSAGES_PER_SECOND} messages a second and drops the rest. Use room.send from @dcl/sdk/network.`
    )
  }
  return false
}

/**
 * @alpha
 * @deprecated use `registerMessages` and `room.send` from `@dcl/sdk/network`. These messages go
 * from player to player; each player's scene sends at most 30 a second, 60 at once, and so does
 * the scene's server, for all the players together. A message over that is dropped, and the
 * sender's own listeners do not get it either.
 */
export class MessageBus {
  private messageQueue: string[] = []
  private flushing = false

  constructor() {}

  on(message: string, callback: (value: any, sender: string) => void): Observer<IEvents['comms']> {
    return onCommsMessage.add((e) => {
      try {
        const m = JSON.parse(e.message)

        if (m.message === message) {
          callback(m.payload, e.sender)
        }
      } catch (_) {}
    })!
  }

  // @internal
  sendRaw(message: string): boolean {
    if (!mayBeSent()) return false
    this.messageQueue.push(message)

    this.flush()
    return true
  }
  emit(message: string, payload: Record<any, any>) {
    const messageToSend = JSON.stringify({ message, payload })
    if (!this.sendRaw(messageToSend)) return
    onCommsMessage.notifyObservers({ message: messageToSend, sender: 'self' })
  }

  private flush() {
    if (!this.messageQueue.length) return
    if (this.flushing) return

    const message = this.messageQueue.shift()!
    this.flushing = true
    communicationsController.send({ message }).then(
      (_) => {
        this.flushing = false
        this.flush()
      },
      (_) => {
        this.flushing = false
        this.flush()
      }
    )
  }
}
