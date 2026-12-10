import { copySync, mkdirSync, readFileSync, removeSync } from 'fs-extra'
import { compareFolders } from '../utils/compareFolder'
import { getFilePathsSync } from '../utils/getFilePathsSync'
import type { Component } from './generateComponent'
import { generateComponent } from './generateComponent'
import { fixTsGeneratedByProto, generateProtocolBuffer, getComponentId } from './generateProtocolBuffer'
import { generateIndex, generateNameMappings } from './generateIndex'
import { snakeToPascal } from '../utils/snakeToPascal'
import path, { resolve } from 'path'
import fs from 'fs-extra'
import { FileDescriptorStandardOption, runCommand } from '../utils/shellCommand'
import { PROTO_COMPILER_PATH, TS_PROTO_PLUGIN } from './protoConst'

// MapPin, then the components only the Bevy Explorer implements, which a release of the SDK
// does not export:
// GltfNode, GltfNodeState, UiScrollResult, UiCanvas, GlobalLight,
// UiLayoutFeedback, ExplorerConfiguration.
const NON_EXPOSED_LIST: number[] = [1097, 1200, 1201, 1202, 1203, 1206, 1504, 1505]

// PostProcessing, AvatarMovementInfo and AvatarMovement: only the Bevy Explorer implements them,
// and its own scenes use them: the bridge scene (rendering/bevy-explorer/source/react-web/bridge-scene)
// sets PostProcessing, and the movement scene (rendering/bevy-explorer/source/movement-scene) is
// written against the other two. Exported as @alpha: their messages still change with those
// scenes. The tag is on the component constant, on its entry of
// componentDefinitionByName and on every declaration of its .proto file (the PB message and the
// messages and enums declared beside it), so no @public declaration names one of them. A message that a
// @public component also needs has to live in another .proto file. Each entry carries the note that the
// doc comment of its exports states before the tag.
const BEVY_EXPLORER_ONLY = 'Supported only by the Bevy Explorer; other clients ignore it.'
const ALPHA_LIST: Record<number, string> = {
  1226: BEVY_EXPLORER_ONLY,
  1500: BEVY_EXPLORER_ONLY,
  1501: BEVY_EXPLORER_ONLY
}

/**
 * @param componentPath - Argument of execution '--component-path'
 *
 * The component-path folder must have the `definitions` folder with .proto files
 * definition inside. This will be used to execute the protobuf compiler generating the
 *  .ts files in the folder `${componentPath}/generated/pb`.
 * After protocol-buffer generation, the ecs-components are generated in the folder
 * `${componentPath}/generated/ComponentInPascalCase.ts` and an `index.ts` with the engine
 *  integration is also generated.
 *
 */
export function compileEcsComponents(
  componentPathParam: string,
  definitionsPath: string,
  protocolPath: string,
  test = false
) {
  it('compiles components for folder ' + componentPathParam, async () => {
    const componentPath = test ? resolve(process.cwd(), 'temp-protocolbuffers') : componentPathParam
    const generatedPath = resolve(componentPath, 'generated')

    if (test) {
      removeSync(componentPath)
      mkdirSync(resolve(componentPath, 'definitions'), { recursive: true })
      copySync(resolve(componentPathParam, 'definitions'), definitionsPath, {
        recursive: true
      })
    }

    process.stderr.write(`Decentraland > Gen dir: ${generatedPath} - definitions dir: ${definitionsPath}\n`)

    const componentsFile = getFilePathsSync(definitionsPath, false)
      .filter((filePath) => filePath.toLowerCase().endsWith('.proto'))
      .map((filePath) => filePath.substring(0, filePath.length - '.proto'.length))

    const components: Component[] = componentsFile.map((componentFile) => {
      const protoFileContent = readFileSync(resolve(definitionsPath, `${componentFile}.proto`)).toString()

      let componentId: number = -1
      try {
        componentId = getComponentId(protoFileContent)
      } catch (error) {
        console.error(error)
        throw new Error(
          `Couldn't get the component id in component ${componentFile}.proto, please check the line with "option (ecs_component_id) = XXXX;" is well formated and it exists.`
        )
      }

      const componentName = snakeToPascal(componentFile)
      return {
        componentId,
        componentPascalName: componentName,
        componentFile,
        alpha: componentId in ALPHA_LIST,
        note: ALPHA_LIST[componentId]
      }
    })

    if (
      !(await generateProtocolBuffer({
        components,
        componentPath,
        definitionsPath,
        generatedPath,
        protocolPath
      }))
    ) {
      throw new Error('Failed to generate protocol buffer')
    }

    for (const component of components) {
      await generateComponent({
        component,
        generatedPath,
        definitionsPath
      })
    }
    const filteredComponents = components.filter(({ componentId }) => !NON_EXPOSED_LIST.includes(componentId))
    generateIndex({ components: filteredComponents, generatedPath })

    generateNameMappings({ components, generatedPath })

    // await runCommand({/
    //   command: resolve(process.cwd(), 'node_modules', '.bin', 'eslint'),
    //   args: [generatedPath, '--ext', '.ts', '--fix'],
    //   workingDir: process.cwd(),
    //   fdStandards: FileDescriptorStandardOption.ONLY_IF_THROW
    // })

    if (test) {
      const result = compareFolders(generatedPath, resolve(componentPathParam, 'generated'))
      removeSync(componentPath)

      if (!result) {
        process.exit(1)
      }
    }
  })
}

export async function buildProtobuf(outTsPath: string, protobufferFilesPath: string, protoOptions: string[]) {
  const pbGeneratedPath = path.resolve(outTsPath, 'gen')

  fs.removeSync(pbGeneratedPath)
  fs.mkdirSync(pbGeneratedPath, { recursive: true })

  const protoFiles = getFilePathsSync(protobufferFilesPath, false).filter((filePath) =>
    filePath.toLowerCase().endsWith('.proto')
  )

  const protoCommandArgs: string[] = [
    `--plugin=${TS_PROTO_PLUGIN}`,
    `--dcl_ts_proto_opt=${protoOptions.join(',')}`,
    `--dcl_ts_proto_out=${pbGeneratedPath}`,
    `--proto_path=${protobufferFilesPath}`,
    ...protoFiles
  ]

  const commandWorkingDir = process.cwd()
  process.stderr.write(`Command is ${PROTO_COMPILER_PATH} \\ ${protoCommandArgs.join('\\\n  ')}\n`)

  try {
    await runCommand({
      command: PROTO_COMPILER_PATH,
      workingDir: commandWorkingDir,
      args: protoCommandArgs,
      fdStandards: FileDescriptorStandardOption.ONLY_IF_THROW
    })

    const generatedFiles = getFilePathsSync(pbGeneratedPath, true)
    for (const generatedFile of generatedFiles) {
      fixTsGeneratedByProto(path.resolve(pbGeneratedPath, generatedFile))
    }

    return true
  } catch (err) {
    console.error(`Couldn't run protoc command properly.`, err)
  }

  return false
}
