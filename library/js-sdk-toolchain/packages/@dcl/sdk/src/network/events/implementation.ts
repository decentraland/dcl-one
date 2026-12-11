import type { IEngine } from '@dcl/ecs'
import { CommsMessage } from '../binary-message-bus'
import { AUTH_SERVER_PEER_ID } from '../message-bus-sync'
import type { EventTypes, EventSchemaRegistry } from './registry'
import { encodeEvent, decodeEvent } from './protocol'
import { assertCustomEventSize, createEventReassembler, MAX_WHOLE_EVENT_BYTES, splitEvent } from './fragments'
import type { Atom } from '../../atom'
import type { IFuture } from '../../future'
import { future } from '../../future'

// Context provided to server-side event handlers
export type EventContext = {
  from: string
}

// Event callback type - server gets context, client doesn't
export type EventCallback<T> = (data: T, context?: EventContext) => void

// Options for sending events
export type SendOptions = {
  to?: string[] // Target specific peers (server only)
}

/**
 * Room provides type-safe communication between clients and server
 * Uses binary serialization with Schema definitions for efficiency
 */
type QueuedMessage<T extends EventSchemaRegistry = EventSchemaRegistry> = {
  eventType: keyof T
  event: Uint8Array
  options?: SendOptions
}

export class Room<T extends EventSchemaRegistry = EventSchemaRegistry> {
  private listeners = new Map<keyof T, Set<EventCallback<any>>>()
  private binaryMessageBus: any
  private isServerFuture: IFuture<boolean> = future()
  private isServerAtom: Atom<boolean>
  private isRoomReadyAtom: Atom<boolean>
  private messageQueue: QueuedMessage<T>[] = []
  private isProcessingQueue = false
  private reassembler = createEventReassembler()
  // Random start, so a restarted sender doesn't complete its previous run's partial events.
  private nextMessageId = Math.floor(Math.random() * 0x100000000)

  constructor(_engine: IEngine, binaryMessageBus: any, isServerFn: Atom<boolean>, isRoomReadyAtom: Atom<boolean>) {
    void isServerFn.deref().then(($) => this.isServerFuture.resolve($))
    this.isServerAtom = isServerFn

    this.binaryMessageBus = binaryMessageBus
    this.isRoomReadyAtom = isRoomReadyAtom

    // Subscribe to room readiness changes to flush queue
    this.isRoomReadyAtom.observable.add((isReady) => {
      if (isReady && this.messageQueue.length > 0) {
        void this.flushMessageQueue()
      }
    })
    // Listen for CUSTOM_EVENT messages
    binaryMessageBus.on(CommsMessage.CUSTOM_EVENT, (data: Uint8Array, sender: string) => this.receive(data, sender))
    binaryMessageBus.on(CommsMessage.CUSTOM_EVENT_FRAGMENT, (data: Uint8Array, sender: string) => {
      // Clients only accept the server's events, so until the role is known only the server's are held.
      if (this.isServerAtom.getOrNull() !== true && sender !== AUTH_SERVER_PEER_ID) return
      const event = this.reassembler.add(sender, data)
      if (event) this.receive(event, sender)
    })
  }

  private receive(data: Uint8Array, sender: string) {
    try {
      const { eventType, payload } = decodeEvent(data, globalEventRegistry)
      const callbacks = this.listeners.get(eventType)
      if (!callbacks) return

      const dispatch = (isServer: boolean) => {
        callbacks.forEach((cb) => {
          try {
            if (isServer) {
              // Server handlers receive sender context
              cb(payload, { from: sender })
            } else if (sender === AUTH_SERVER_PEER_ID) {
              // Client only processes events from authoritative server
              cb(payload)
            }
          } catch (error) {
            console.error(`[EventBus] Handler for '${String(eventType)}' failed:`, error)
          }
        })
      }
      // Synchronous once the role is known, so replies sent by a handler join this tick's flush
      const isServer = this.isServerAtom.getOrNull()
      if (isServer === null) void this.isServerFuture.then(dispatch)
      else dispatch(isServer)
    } catch (error) {
      console.error('[EventBus] Failed to decode event:', error)
    }
  }

  /**
   * Flush queued messages when room becomes ready
   */
  private async flushMessageQueue(): Promise<void> {
    if (this.isProcessingQueue || this.messageQueue.length === 0) return

    this.isProcessingQueue = true

    // Copy and clear the queue to avoid mutation during iteration
    const messages = [...this.messageQueue]
    this.messageQueue.length = 0

    // Re-send all queued messages
    for (const message of messages) {
      await this.emit(message.eventType, message.event, message.options)
    }

    this.isProcessingQueue = false
  }

  /**
   * Send an event
   * @param eventType - The type of event from the registry
   * @param data - The event data matching the schema
   * @param options - Optional send options (server only)
   *
   * Messages are automatically queued if the room is not ready and sent once connected.
   * An event larger than one network message is sent in pieces and rebuilt on arrival.
   * @throws Error (the returned promise rejects) when the encoded event is larger than 128 KiB, or
   * it is sent in pieces that for every recipient would take more than 256 messages
   */
  async send<K extends keyof T>(eventType: K, data: EventTypes<T>[K], options?: SendOptions): Promise<void> {
    let event: Uint8Array
    try {
      event = encodeEvent(eventType as string, data, globalEventRegistry)
    } catch (error) {
      console.error(`[EventBus] Failed to send event '${String(eventType)}':`, error)
      return
    }
    // A client always sends to the server alone, whatever `to` says.
    const isServer = this.isServerAtom.getOrNull() ?? (await this.isServerFuture)
    assertCustomEventSize(String(eventType), event.byteLength, isServer ? Math.max(1, options?.to?.length ?? 1) : 1)

    // If room is not ready, queue the encoded event
    if (!(this.isRoomReadyAtom.getOrNull() ?? false)) {
      this.messageQueue.push({ eventType, event, options })
      return
    }
    return this.emit(eventType, event, options)
  }

  private async emit(eventType: keyof T, event: Uint8Array, options?: SendOptions): Promise<void> {
    try {
      // Server can send to specific clients or broadcast; a client always sends to the server
      const to = (this.isServerAtom.getOrNull() ?? (await this.isServerFuture)) ? options?.to : undefined
      if (event.byteLength <= MAX_WHOLE_EVENT_BYTES) {
        this.binaryMessageBus.emit(CommsMessage.CUSTOM_EVENT, event, to)
        return
      }
      const messageId = this.nextMessageId
      this.nextMessageId = (this.nextMessageId + 1) >>> 0
      for (const fragment of splitEvent(event, messageId)) {
        this.binaryMessageBus.emit(CommsMessage.CUSTOM_EVENT_FRAGMENT, fragment, to)
      }
    } catch (error) {
      console.error(`[EventBus] Failed to send event '${String(eventType)}':`, error)
    }
  }

  /**
   * Listen for an event
   * @param eventType - The type of event to listen for
   * @param callback - Callback to handle the event
   * @returns Unsubscribe function
   */
  onMessage<K extends keyof T>(eventType: K, callback: EventCallback<EventTypes<T>[K]>): () => void {
    if (!this.listeners.has(eventType)) {
      this.listeners.set(eventType, new Set())
    }

    const callbacks = this.listeners.get(eventType)!
    callbacks.add(callback)

    // Return unsubscribe function
    return () => {
      callbacks.delete(callback)
      if (callbacks.size === 0) {
        this.listeners.delete(eventType)
      }
    }
  }

  /**
   * Remove all listeners for a specific event type
   * @param eventType - The type of event to clear listeners for
   */
  clear<K extends keyof T>(eventType?: K): void {
    if (eventType) {
      this.listeners.delete(eventType)
    } else {
      this.listeners.clear()
    }
  }

  /**
   * Get the number of listeners for an event type
   * @param eventType - The type of event to check
   * @returns Number of registered listeners
   */
  listenerCount<K extends keyof T>(eventType: K): number {
    return this.listeners.get(eventType)?.size ?? 0
  }

  /**
   * Check if the room is ready to send messages
   * @returns true if messages will be sent immediately, false if they will be queued
   */
  isReady(): boolean {
    return this.isRoomReadyAtom.getOrNull() ?? false
  }

  /**
   * Subscribe to room readiness changes
   * @param callback - Called when room becomes ready or disconnected
   * @returns Unsubscribe function
   *
   * @example
   * ```ts
   * const unsubscribe = room.onReady((isReady) => {
   *   if (isReady) {
   *     console.log('Room connected!')
   *   } else {
   *     console.log('Room disconnected')
   *   }
   * })
   *
   * // Later: unsubscribe()
   * ```
   */
  onReady(callback: (isReady: boolean) => void): () => void {
    const observer = this.isRoomReadyAtom.observable.add((isReady) => {
      callback(isReady)
    })

    return () => {
      if (observer) {
        this.isRoomReadyAtom.observable.remove(observer)
      }
    }
  }
}

// Global registry for user-defined events
const globalEventRegistry: EventSchemaRegistry = {}

/**
 * Get the global event registry (internal use)
 * @internal
 */
export function getEventRegistry(): EventSchemaRegistry {
  return globalEventRegistry
}

// Global room instance (created by addSyncTransport)
let globalRoom: Room | null = null

/**
 * Set the global room instance (internal use)
 * @internal
 */
export function setGlobalRoom(roomInstance: Room): void {
  globalRoom = roomInstance
}

/**
 * Register message schemas for use with the room
 * Call this before main() to define your custom messages
 * @param messages - Object containing your message schemas
 * @returns Typed room instance for your registered messages
 */
export function registerMessages<T extends EventSchemaRegistry>(messages: T): Room<T> {
  Object.assign(globalEventRegistry, messages)
  if (!globalRoom) {
    throw new Error('Room not initialized. Make sure the SDK network transport is initialized.')
  }
  // Update the room registry
  ;(globalRoom as any).registry = globalEventRegistry
  return globalRoom as unknown as Room<T>
}

/**
 * Get a typed version of the global room
 * Use this when you want the room with your specific message types
 *
 * @example
 * ```typescript
 * const MyMessages = { ... }
 * registerMessages(MyMessages) // Register first
 * const room = getRoom<typeof MyMessages>() // Then get typed version
 * ```
 */
export function getRoom<T extends EventSchemaRegistry>(): Room<T> {
  if (!globalRoom) {
    throw new Error('Room not initialized. Make sure the SDK network transport is initialized.')
  }
  return globalRoom as unknown as Room<T>
}
