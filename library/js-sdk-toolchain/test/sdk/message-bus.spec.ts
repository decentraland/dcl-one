import type { MessageBus } from '../../packages/@dcl/sdk/src/message-bus'

type Deferred = {
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

describe('MessageBus', () => {
  describe('when a message is still being sent', () => {
    let MessageBusConstructor: typeof MessageBus
    let sendMock: jest.Mock
    let deferred: Deferred
    let messageBus: MessageBus

    beforeEach(() => {
      let resolvePromise: (value: unknown) => void = () => undefined
      let rejectPromise: (reason: Error) => void = () => undefined
      const promise = new Promise<unknown>((resolve, reject) => {
        resolvePromise = resolve
        rejectPromise = reject
      })
      deferred = { promise, resolve: resolvePromise, reject: rejectPromise }
      sendMock = jest.fn().mockReturnValueOnce(deferred.promise).mockResolvedValueOnce(undefined)
      jest.doMock('~system/CommunicationsController', () => ({ send: sendMock }), { virtual: true })
      jest.doMock('../../packages/@dcl/sdk/src/observables', () => ({
        onCommsMessage: { add: jest.fn(), notifyObservers: jest.fn() }
      }))
      jest.isolateModules(() => {
        MessageBusConstructor = require('../../packages/@dcl/sdk/src/message-bus').MessageBus
      })
      messageBus = new MessageBusConstructor()
    })

    afterEach(async () => {
      deferred.resolve(undefined)
      await deferred.promise
      await Promise.resolve()
      jest.resetModules()
      jest.restoreAllMocks()
    })

    it('should keep the next message queued', () => {
      messageBus.sendRaw('first')
      messageBus.sendRaw('second')

      expect(sendMock.mock.calls.map(([request]) => request.message)).toEqual(['first'])
    })
  })

  describe('when sending a message fails', () => {
    let MessageBusConstructor: typeof MessageBus
    let sendMock: jest.Mock
    let deferred: Deferred
    let messageBus: MessageBus

    beforeEach(() => {
      let resolvePromise: (value: unknown) => void = () => undefined
      let rejectPromise: (reason: Error) => void = () => undefined
      const promise = new Promise<unknown>((resolve, reject) => {
        resolvePromise = resolve
        rejectPromise = reject
      })
      deferred = { promise, resolve: resolvePromise, reject: rejectPromise }
      sendMock = jest.fn().mockReturnValueOnce(deferred.promise).mockResolvedValueOnce(undefined)
      jest.doMock('~system/CommunicationsController', () => ({ send: sendMock }), { virtual: true })
      jest.doMock('../../packages/@dcl/sdk/src/observables', () => ({
        onCommsMessage: { add: jest.fn(), notifyObservers: jest.fn() }
      }))
      jest.isolateModules(() => {
        MessageBusConstructor = require('../../packages/@dcl/sdk/src/message-bus').MessageBus
      })
      messageBus = new MessageBusConstructor()
      messageBus.sendRaw('first')
      messageBus.sendRaw('second')
    })

    afterEach(async () => {
      await Promise.resolve()
      jest.resetModules()
      jest.restoreAllMocks()
    })

    it('should continue flushing the remaining messages', async () => {
      deferred.reject(new Error('send failed'))
      await deferred.promise.catch(() => undefined)
      await Promise.resolve()

      expect(sendMock.mock.calls.map(([request]) => request.message)).toEqual(['first', 'second'])
    })
  })

  describe('when a scene sends more than it may', () => {
    let buses: MessageBus[]
    let sendMock: jest.Mock
    let notifyObservers: jest.Mock
    let now: number
    const sent = async () => {
      for (let i = 0; i < 500; i++) await Promise.resolve()
      return sendMock.mock.calls.length
    }
    const emitFromEachBus = (count: number) => {
      for (let i = 0; i < count; i++) buses[i % buses.length].emit('moved', { i })
    }

    beforeEach(() => {
      now = 1_000_000
      jest.spyOn(Date, 'now').mockImplementation(() => now)
      jest.spyOn(console, 'error').mockImplementation(() => undefined)
      sendMock = jest.fn().mockResolvedValue(undefined)
      notifyObservers = jest.fn()
      jest.doMock('~system/CommunicationsController', () => ({ send: sendMock }), { virtual: true })
      jest.doMock('../../packages/@dcl/sdk/src/observables', () => ({
        onCommsMessage: { add: jest.fn(), notifyObservers }
      }))
      jest.isolateModules(() => {
        const { MessageBus: Bus } = require('../../packages/@dcl/sdk/src/message-bus')
        buses = [new Bus(), new Bus()]
      })
    })

    afterEach(() => {
      jest.resetModules()
      jest.restoreAllMocks()
    })

    it('should send a burst of 60 between all its buses and drop the rest', async () => {
      emitFromEachBus(100)

      expect(await sent()).toBe(60)
    })

    it('should not give the sender the messages it drops', () => {
      emitFromEachBus(100)

      expect(notifyObservers).toHaveBeenCalledTimes(60)
    })

    it('should send 30 more for each second that passes', async () => {
      emitFromEachBus(100)
      now += 1000
      emitFromEachBus(100)

      expect(await sent()).toBe(90)
    })

    it('should not save up more than the burst while it sends nothing', async () => {
      emitFromEachBus(100)
      now += 60_000
      emitFromEachBus(100)

      expect(await sent()).toBe(120)
    })

    it('should say once that messages are dropped', async () => {
      emitFromEachBus(100)

      expect(jest.mocked(console.error).mock.calls).toEqual([[expect.stringContaining('at most 30 messages a second')]])
    })

    it('should say nothing while the scene stays within its allowance', async () => {
      emitFromEachBus(60)

      expect(console.error).not.toHaveBeenCalled()
    })
  })
})
