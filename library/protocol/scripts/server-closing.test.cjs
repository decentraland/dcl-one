const { test } = require('node:test')
const assert = require('node:assert/strict')
const protobuf = require('protobufjs')
const { SendBinaryResponse } = require('../out-js/decentraland/kernel/apis/communications_controller.gen')

const Previous = protobuf.parse(`syntax = "proto3";
message SendBinaryResponse { repeated bytes data = 1; }`).root.lookupType('SendBinaryResponse')

test('a closing host still delivers binary messages to older scenes', () => {
  const data = [Uint8Array.of(7, 8, 9)]
  const serverClosing = { reason: 'redeploy', deadlineMs: 1797000000123 }
  const bytes = SendBinaryResponse.encode({ data, serverClosing }).finish()
  assert.deepEqual(SendBinaryResponse.decode(bytes).serverClosing, serverClosing)
  assert.deepEqual(Array.from(Previous.decode(bytes).data[0]), [7, 8, 9])
})

test('peer bytes in a legacy response cannot set the local shutdown notice', () => {
  const data = [Uint8Array.of(18, 2, 10, 0)]
  const legacy = Previous.encode({ data }).finish()
  assert.equal(SendBinaryResponse.decode(legacy).serverClosing, undefined)
  assert.deepEqual([...SendBinaryResponse.encode({ data }).finish()], [...legacy])
})
