import path from 'path'

// SDK_PROTOC, or the protoc the Makefile's install-protobuf downloads (protoc.exe on Windows)
export const PROTO_COMPILER_PATH =
  process.env.SDK_PROTOC ||
  path.resolve(process.cwd(), `node_modules/.bin/protobuf/bin/protoc${process.platform === 'win32' ? '.exe' : ''}`)
// What --plugin takes: protoc starts the plugin itself, the file named here for it (pnpm's .cmd file on Windows)
export const TS_PROTO_PLUGIN = `protoc-gen-dcl_ts_proto=${path.resolve(
  process.cwd(),
  'node_modules/.bin/protoc-gen-dcl_ts_proto'
)}${process.platform === 'win32' ? '.cmd' : ''}`
