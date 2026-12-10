#!/usr/bin/env node
// Refresh only the environment bindings in the pinned CLI SDK. The original blob builder is
// absent from this tree; rebuilding its complete core from another SDK would discard patches.
// Keep the original core intact and install generated bindings through its lazy module registry.
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { installPinnedTypescript } from './pinned-typescript.mjs'
import { componentId, names, used } from './environment-sdk-sources.mjs'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const { build } = createRequire(path.join(root, 'rendering/bevy-explorer/source/react-web/package.json'))('esbuild')
const sdk = path.join(root, 'library/js-sdk-toolchain/packages/@dcl/ecs/src')
const archive = path.join(root, 'apps/dcl-scene-cli/src/vendor/node_modules.zip')
const marker = '\n/* dcl-one generated environment bindings */\n'
const temp = await mkdtemp(path.join(tmpdir(), 'dcl-environment-sdk-'))
const sha = value => createHash('sha256').update(value).digest('hex')
// Each source read, with the sha256 of the part of it this refresh uses (environment-sdk-sources.mjs).
const inputs = {}
async function source(relative) {
  const bytes = await readFile(path.join(sdk, relative), 'utf8')
  inputs[relative] = sha(used(relative, bytes))
  return bytes
}
// That part of a source that lists every component: the declarations of the three the archive binds.
const part = async relative => used(relative, await source(relative))
// The pinned tsc (typescript-release.lock) on `sources` (relative path -> text), each file on its
// own: no resolution, no type check. Gives a reader of the files it wrote.
let runs = 0
async function tsc(compiler, options, sources) {
  const dir = path.join(temp, `tsc-${runs++}`)
  for (const [relative, text] of Object.entries(sources)) {
    await mkdir(path.dirname(path.join(dir, 'src', relative)), {recursive: true})
    await writeFile(path.join(dir, 'src', relative), text)
  }
  const files = Object.keys(sources).map(relative => path.join('src', relative))
  try {
    execFileSync(process.execPath, [compiler, ...options, '--noCheck', '--noResolve', '--rootDir', 'src', '--outDir', 'out', ...files], {cwd: dir, stdio: 'pipe'})
  } catch (error) {
    throw new Error(`tsc ${options.join(' ')}: ${error.stdout?.toString() || error}`)
  }
  return relative => readFile(path.join(dir, 'out', relative), 'utf8')
}
const commonjs = ['--target', 'es2020', '--module', 'commonjs', '--esModuleInterop', '--isolatedModules']
try {
  const compiler = await installPinnedTypescript(temp)
  const declarations = await part('components/generated/index.gen.ts')
  const imports = names.map(n => `import { ${n}Schema } from './${n}.gen'`).join('\n')
  const protoPaths = ['skybox', 'sun', 'environment_fog'].map(n => './pb/decentraland/sdk/components/' + n + '.gen')
  const protoExports = protoPaths.map(p => `export * from '${p}'`).join('\n')
  const mappings = await source('components/generated/component-names.gen.ts')
  const selectedMappings = Object.fromEntries(names.map(name => ['core::' + name, componentId(mappings, name)]))
  const visited = new Map()
  async function collect(relative) {
    if (visited.has(relative)) return
    const text = await source(relative)
    visited.set(relative, text)
    // Only generated protobuf dependencies belong to this refresh. Schema type imports disappear.
    for (const [, , specifier] of text.matchAll(/^import\b[^'"]*(['"])([^'"]+)\1/gm)) {
      if (specifier.startsWith('.') && (relative.includes('/pb/') || specifier.includes('/pb/'))) {
        await collect(path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier + '.ts')))
      }
    }
  }
  for (const name of names) await collect(`components/generated/${name}.gen.ts`)
  const snippets = {
    'factories.ts': imports + '\n' + declarations + '\n' + protoExports,
    'types.ts': "export * from './pb/decentraland/common/gradient.gen'"
  }
  const transpiled = await tsc(compiler, commonjs, {...Object.fromEntries(visited), ...snippets})
  const files = {}
  for (const relative of visited.keys()) {
    files[`node_modules/@dcl/ecs/dist-cjs/${relative.replace(/\.ts$/, '.js')}`] = await transpiled(relative.replace(/\.ts$/, '.js'))
  }
  const factories = await transpiled('factories.js')
  // Common codecs already present in the pinned SDK are deliberately not overwritten below.
  const indexAppend = `\n;(function(exports){\n${factories}\n${names.map(n => `exports.componentDefinitionByName['core::${n}'] = exports.${n};`).join('\n')}\n})(exports);\n`
  const globalAppend = '\n' + names.map(n => `exports.${n} = require('./index.gen').${n}(require('../../runtime/initialization').engine);`).join('\n') + '\n'
  const protoImports = protoPaths.map((p, i) => `import * as proto${i} from '${path.join(sdk, 'components/generated', p)}'`).join('\n') + `\nimport * as gradients from '${path.join(sdk, 'components/generated/pb/decentraland/common/gradient.gen')}'`;
  const entry = protoImports + '\n' + imports.replaceAll("'./", "'" + path.join(sdk, 'components/generated/').replaceAll('\\', '/') ) + '\n' + declarations.replaceAll('export const ', 'const ') + `
const factories = { ${names.join(', ')} };
const codecs = {...proto0, ...proto1, ...proto2};
const instances = new WeakMap();
function addExports(target, values) {
  for (const [name, value] of Object.entries(values)) if (!Object.hasOwn(target, name)) Object.defineProperty(target, name, {enumerable:true, value});
}
function components(target) {
  addExports(target, codecs);
  for (const [name, factory] of Object.entries(factories)) {
    if (!Object.hasOwn(target, name)) Object.defineProperty(target, name, {enumerable:true, configurable:true, value:factory});
    target.componentDefinitionByName['core::' + name] = factory;
  }
}
const registry = __dclEnvironmentRegistry;
for (const key of ['@dcl/ecs', '@dcl/sdk/ecs', '@dcl/ecs/dist/components']) {
  const original = Object.getOwnPropertyDescriptor(registry, key);
  if (!original?.get) throw new Error('Missing SDK registry getter: ' + key);
  Object.defineProperty(registry, key, {...original, get() {
    const target = original.get();
    if (key === '@dcl/ecs/dist/components') { components(target); return target; }
    components(target.components);
    addExports(target, {...codecs, ...gradients});
    let values = instances.get(target.engine);
    if (!values) {
      values = Object.fromEntries(Object.entries(factories).map(([name, factory]) => [name, factory(target.engine)]));
      instances.set(target.engine, values);
    }
    for (const [name, value] of Object.entries(values)) {
      if (!Object.hasOwn(target, name)) Object.defineProperty(target, name, {enumerable:true, value});
    }
    return target;
  }});
}
`
  const result = await build({stdin:{contents:entry, resolveDir:root, loader:'ts'}, bundle:true, format:'iife', platform:'neutral', target:'es2020', write:false, minify:true, nodePaths:[path.join(root,'library/js-sdk-toolchain/node_modules')]})
  // The blob's TypeScript surface is one ambient declaration bundle in @dcl/js-runtime.
  // Emit declarations from the same generated TS, then resolve imports to that bundle's names.
  const ambients = []
  for (const relative of visited.keys()) {
    if (relative.includes('/pb/') && (!relative.includes('/common/') || relative.endsWith('/gradient.gen.ts'))) {
      ambients.push([relative, visited.get(relative)])
    }
  }
  const pbImports = protoPaths.map((p, i) => `import { PB${names[i]} } from '${p}'`).join('\n')
  const componentType = "import { LastWriteWinElementSetComponentDefinition } from '../../engine/component'\n"
  ambients.push(['components/generated/index.gen.ts', "import { LwwComponentGetter } from '@dcl/ecs/dist/components/generated/index.gen'\n" + componentType + pbImports + '\n' + declarations + '\n' + protoExports])
  const globals = await part('components/generated/global.gen.ts')
  ambients.push(['components/generated/global.gen.ts', componentType + pbImports + '\n' + globals])
  ambients.push(['components/generated/types.gen.ts', "export * from './pb/decentraland/common/gradient.gen'"])
  const declared = await tsc(compiler, ['--target', 'es2020', '--module', 'esnext', '--declaration', '--emitDeclarationOnly'],
    Object.fromEntries(ambients.map(([, text], i) => [`${i}.ts`, text])))
  const ambient = async (relative, i) => {
    const declarationOutput = await declared(`${i}.d.ts`)
    const moduleName = '@dcl/ecs/dist/' + relative.replace(/\.ts$/, '')
    const output = declarationOutput.replace(/\bexport declare /g, 'export ').replace(/(['"])(\.[^'"]+)\1/g, (_, quote, specifier) => quote + '@dcl/ecs/dist/' + path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier)) + quote)
    return `declare module '${moduleName}' {\n${output}\n}\n`
  }
  let declarationsAppend = ''
  for (const [i, [relative]] of ambients.entries()) declarationsAppend += await ambient(relative, i)
  // Record generated source inputs and bundle bytes. ZIP handling preserves every untouched entry.
  const payload = {files, marker, indexAppend, globalAppend, extension:result.outputFiles[0].text.replaceAll("__dclEnvironmentRegistry", "module.exports"), inputs, selectedMappings, declarationsAppend, typesAppend: await transpiled('types.js')}
  await writeFile(path.join(temp,'payload.json'), JSON.stringify(payload))
  execFileSync('python3', [path.join(path.dirname(fileURLToPath(import.meta.url)), 'refresh-environment-sdk.py'), archive, path.join(temp,'payload.json')], {stdio:'inherit'})
} finally { await rm(temp,{recursive:true,force:true}) }
