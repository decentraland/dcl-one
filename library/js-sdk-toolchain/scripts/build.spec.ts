import * as path from 'path'
import { readFileSync, writeFileSync } from 'fs'
import { copySync, mkdirSync, removeSync } from 'fs-extra'

import {
  commonChecks,
  ECS7_PATH,
  flow,
  JS_RUNTIME,
  PLAYGROUND_ASSETS_PATH,
  REACT_ECS,
  SDK_PATH,
  SDK_COMMANDS_PATH
} from './common'
import {
  PNPM,
  copyFile,
  ensureFileExists,
  ensureFileExistsSilent,
  itDeletesFolder,
  itDeletesGlob,
  itExecutes,
  runCommand
} from './helpers'
import { buildProtobuf, compileEcsComponents } from './protocol-buffer-generation'
import { PROTO_COMPILER_PATH, TS_PROTO_PLUGIN } from './protocol-buffer-generation/protoConst'
import { FileDescriptorStandardOption, runCommand as runProtoc } from './utils/shellCommand'
import { compileProtoApi } from './rpc-api-generation'
import { getSnippetsfile } from './utils/getFilePathsSync'

flow('build-all', () => {
  commonChecks()

  flow('@dcl/js-runtime', () => {
    it('compile protos', async () => {
      const rpcProtoPath = path.resolve(__dirname, 'rpc-api-generation', 'src', 'proto')
      removeSync(rpcProtoPath)
      mkdirSync(rpcProtoPath)
      writeFileSync(path.resolve(rpcProtoPath, 'README.md'), '# Generated code')

      await runCommand(`make compile_apis`, path.resolve(__dirname, '..'))
      await compileProtoApi()

      copySync(
        path.resolve(__dirname, 'rpc-api-generation/src/modules', 'index.d.ts'),
        path.resolve(JS_RUNTIME, 'apis.d.ts')
      )
    }, 60000)

    it('check file exists', () => {
      ensureFileExists('apis.d.ts', JS_RUNTIME)
      ensureFileExists('index.d.ts', JS_RUNTIME)
    })
  })

  flow('@dcl/ecs build', () => {
    itDeletesFolder('dist', ECS7_PATH)
    compileEcsComponents(
      `${ECS7_PATH}/src/components`,
      `${process.cwd()}/node_modules/@dcl/protocol/proto/decentraland/sdk/components`,
      `${process.cwd()}/node_modules/@dcl/protocol/proto/`
    )

    const ECS_COMPOSITE_PATH = path.resolve(ECS7_PATH, 'src/composite/proto')
    it('compile the data layer protocol buffer files', async () => {
      await buildProtobuf(ECS_COMPOSITE_PATH, ECS_COMPOSITE_PATH, [
        'esModuleInterop=true',
        'returnObservable=false',
        'outputServices=generic-definitions',
        'fileSuffix=.gen',
        'oneof=unions',
        'useMapType=true',
        'outputPartialMethods=false',
        'forceLong=false',
        'unrecognizedEnum=false'
      ])
    })

    itExecutes(`${PNPM} --silent run build`, ECS7_PATH)
    it('check file exists', () => {
      ensureFileExists('dist/index.d.ts', ECS7_PATH)
      ensureFileExists('dist/index.js', ECS7_PATH)
    })
  })

  flow('@dcl/react-ecs', () => {
    itExecutes(`${PNPM} --silent run build`, REACT_ECS)
    it('check file exists', () => {
      ensureFileExists('dist/index.js', REACT_ECS)
      ensureFileExists('dist/index.d.ts', REACT_ECS)
    })
  })

  flow('@dcl/sdk-commands build', () => {
    itDeletesFolder('dist', SDK_COMMANDS_PATH)

    // the protocol messages the CLI uses at runtime, generated as @dcl/protocol's out-ts is, so the
    // package ships them instead of depending on a published protocol
    it('generates the protocol modules', async () => {
      const generatedPath = path.resolve(SDK_COMMANDS_PATH, 'src/generated')
      removeSync(generatedPath)
      mkdirSync(generatedPath, { recursive: true })
      await runProtoc({
        command: PROTO_COMPILER_PATH,
        workingDir: process.cwd(),
        args: [
          `--plugin=${TS_PROTO_PLUGIN}`,
          '--dcl_ts_proto_opt=esModuleInterop=true,returnObservable=false,outputServices=generic-definitions,fileSuffix=.gen,oneof=unions',
          `--dcl_ts_proto_out=${generatedPath}`,
          `--proto_path=${path.resolve('node_modules/@dcl/protocol/proto')}`,
          'decentraland/sdk/development/local_development.proto',
          'decentraland/kernel/comms/rfc5/ws_comms.proto',
          'decentraland/realm/about.proto',
          'decentraland/common/border_rect.proto',
          'decentraland/common/vectors.proto'
        ],
        fdStandards: FileDescriptorStandardOption.ONLY_IF_THROW
      })
      ensureFileExists('src/generated/decentraland/sdk/development/local_development.gen.ts', SDK_COMMANDS_PATH)
      ensureFileExists('src/generated/decentraland/realm/about.gen.ts', SDK_COMMANDS_PATH)
      ensureFileExists('src/generated/decentraland/kernel/comms/rfc5/ws_comms.gen.ts', SDK_COMMANDS_PATH)
    })

    itExecutes(`${PNPM} --silent run build`, SDK_COMMANDS_PATH)

    it('check files exists', () => {
      ensureFileExists('dist/index.js', SDK_COMMANDS_PATH)
      ensureFileExists('dist/index.d.ts', SDK_COMMANDS_PATH)
      ensureFileExists('dist/logic/runtime-script.ts', SDK_COMMANDS_PATH)
    })

    itExecutes(`chmod +x dist/index.js`, SDK_COMMANDS_PATH)
  })

  flow('@dcl/sdk build', () => {
    itDeletesFolder('dist', SDK_PATH)

    itDeletesGlob('types/*.d.ts', SDK_PATH)

    itExecutes(`${PNPM} --silent run build`, SDK_PATH)

    it('check files exists', () => {
      ensureFileExists('index.js', SDK_PATH)
      ensureFileExists('index.d.ts', SDK_PATH)
      ensureFileExists('math.js', SDK_PATH)
      ensureFileExists('math.d.ts', SDK_PATH)
      ensureFileExists('ecs.js', SDK_PATH)
      ensureFileExists('ecs.d.ts', SDK_PATH)
      ensureFileExists('react-ecs.js', SDK_PATH)
      ensureFileExists('react-ecs.d.ts', SDK_PATH)
    })
  })

  flow('@dcl/playground-assets build', () => {
    itDeletesFolder('dist', PLAYGROUND_ASSETS_PATH)
    itDeletesFolder('bin', PLAYGROUND_ASSETS_PATH)

    // The build script ends with scripts/bundle-declarations.mts. It writes the declaration rollups and fails
    // on a declaration that the entry does not export, on two declarations with one name, on exported
    // names that are not the tracked etc/playground-assets.names.txt, and on a rollup that the pinned
    // tsc --noEmit --strict rejects.
    itExecutes(`${PNPM} --silent run build`, PLAYGROUND_ASSETS_PATH)

    it('check files exists', () => {
      ensureFileExists('dist/index.js', PLAYGROUND_ASSETS_PATH)
      ensureFileExists('dist/index.d.ts', PLAYGROUND_ASSETS_PATH)
      ensureFileExists('dist/index.bundled.d.ts', PLAYGROUND_ASSETS_PATH)
      ensureFileExists('dist/alpha.d.ts', PLAYGROUND_ASSETS_PATH)
      ensureFileExists('dist/beta.d.ts', PLAYGROUND_ASSETS_PATH)
      ensureFileExists('dist/playground-assets.d.ts', PLAYGROUND_ASSETS_PATH)
    })
  })

  flow('playground copy files', () => {
    it('playground copy snippets', async () => {
      const PLAYGORUND_INFO_JSON = 'info.json'
      const snippetsPath = path.resolve(process.cwd(), 'test', 'ecs', 'snippets')
      const playgroundDistPath = path.resolve(PLAYGROUND_ASSETS_PATH, 'dist', 'playground')

      // Clean last build
      removeSync(playgroundDistPath)
      mkdirSync(playgroundDistPath, { recursive: true })

      // Copy snippets
      const snippetsFiles = getSnippetsfile(snippetsPath)

      const distSnippetsPath = path.resolve(playgroundDistPath, 'snippets')
      mkdirSync(distSnippetsPath)

      const snippetInfo = []
      for (const snippet of snippetsFiles) {
        const filePath =
          ensureFileExistsSilent(snippet + '/index.ts', snippetsPath) ||
          ensureFileExists(snippet + '/index.tsx', snippetsPath)!
        const infoJson = ensureFileExists(snippet + '/info.json', snippetsPath)

        if (!filePath || !infoJson) continue
        const extension = filePath.endsWith('tsx') ? '.tsx' : '.ts'
        const fileName = snippet + extension
        const fileContent = readFileSync(filePath).toString()
        const fileInfo = JSON.parse(readFileSync(infoJson).toString())

        const info = {
          name: fileInfo.name,
          category: fileInfo.category,
          path: fileName
        }

        snippetInfo.push(info)

        const distPlaygroundPath = path.resolve(distSnippetsPath, fileName)
        writeFileSync(distPlaygroundPath, fileContent)
      }

      // // Create a JSON with the path of every snippet, this can be read by playground or CLI
      writeFileSync(path.resolve(distSnippetsPath, PLAYGORUND_INFO_JSON), JSON.stringify(snippetInfo))
    })

    it('playground copy minified files', async () => {
      const playgroundDistPath = path.resolve(PLAYGROUND_ASSETS_PATH, 'dist', 'playground')

      // Copy minified ecs
      const filesToCopy = [
        {
          from: path.resolve(JS_RUNTIME, 'apis.d.ts'),
          fileName: 'apis.d.ts'
        },
        {
          from: path.resolve(SDK_PATH, 'package.json'),
          fileName: 'dcl-sdk.package.json'
        }
      ]
      const distPlaygroundSdkPath = path.resolve(playgroundDistPath, 'sdk')
      for (const file of filesToCopy) {
        const filePath = ensureFileExists(file.from)
        const destPath = path.resolve(distPlaygroundSdkPath, file.fileName)
        ensureFileExists(filePath)
        copyFile(filePath, destPath)
        ensureFileExists(destPath)
      }
    })
  })
})
