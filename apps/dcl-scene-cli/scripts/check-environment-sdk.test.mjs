import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { used } from './environment-sdk-sources.mjs'

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-environment-sdk.mjs')
const directory = mkdtempSync(path.join(tmpdir(), 'dcl-environment-sources-'))
after(() => rmSync(directory, { recursive: true, force: true }))
const MANIFEST = 'node_modules/@dcl/sdk/prebuilt/environment-bindings.json'
const WRITE = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as archive:
    for name, text in json.loads(sys.argv[2]).items():
        archive.writestr(name, text)
`
const sha = text => createHash('sha256').update(text).digest('hex')
const component = (name, type = name) =>
  `/** @public */ export const ${name}: LwwComponentGetter<PB${type}> = engine =>\n  /* @__PURE__ */ engine.defineComponentFromSchema("core::${name}", ${type}Schema);`
// The line global.gen.ts has for a component.
const instance = (name, type = name) =>
  `/** @public */ export const ${name}: LastWriteWinElementSetComponentDefinition<PB${type}> = /* @__PURE__ */ components.${name}(engine)`
const INDEX = 'components/generated/index.gen.ts'
const GLOBAL = 'components/generated/global.gen.ts'
const NAMES = 'components/generated/component-names.gen.ts'
const PB = 'components/generated/pb/sun.gen.ts'
const SOURCES = {
  [INDEX]: `import { a } from './a'\n${component('Skybox')}\n${component('Sun')}\n${component('EnvironmentFog')}\n`,
  [GLOBAL]: `import { engine } from '../../runtime/initialization'\n${instance('Skybox')}\n${instance('Sun')}\n${instance('EnvironmentFog')}\n`,
  [NAMES]: 'export const coreComponentMappings = {\n  "core::Skybox": 1223,\n  "core::Sun": 1224,\n  "core::EnvironmentFog": 1225\n}\n',
  [PB]: 'export const b = 2\n'
}
const ENTRIES = { 'node_modules/@dcl/sdk/prebuilt/core.js': 'core\n', 'node_modules/@dcl/ecs/dist-cjs/sun.gen.js': 'sun\n' }

// An archive as the refresh writes it from SOURCES, then changed by `change`, beside a folder that holds `onDisk`;
// gives the check's exit status and words.
function check(name, onDisk = SOURCES, change = {}, run = script) {
  const sources = path.join(directory, name)
  for (const [relative, text] of Object.entries(onDisk)) {
    mkdirSync(path.dirname(path.join(sources, relative)), { recursive: true })
    writeFileSync(path.join(sources, relative), text)
  }
  const record = {
    generatedSources: Object.fromEntries(Object.entries(SOURCES).map(([relative, text]) => [relative, sha(used(relative, text))])),
    changedFiles: Object.fromEntries(Object.entries(ENTRIES).map(([entry, text]) => [entry, sha(text)])),
    ...change.record
  }
  const entries = { ...ENTRIES, ...change.entries, [MANIFEST]: JSON.stringify(record) }
  for (const entry of change.without ?? []) delete entries[entry]
  const archive = path.join(directory, `${name}.zip`)
  execFileSync('python3', ['-c', WRITE, archive, JSON.stringify(entries)])
  const done = spawnSync(process.execPath, [run, archive, sources], { encoding: 'utf8' })
  return { status: done.status, words: done.stdout + done.stderr }
}

test('passes when each recorded source is on disk with the recorded bytes', () => {
  const { status, words } = check('same')
  assert.equal(status, 0, words)
})

test('fails and names a source whose bytes changed after the archive was written', () => {
  const { status, words } = check('edited', { ...SOURCES, [PB]: 'export const b = 3\n' })
  assert.equal(status, 1, words)
  assert.match(words, /components\/generated\/pb\/sun\.gen\.ts: sha256 [0-9a-f]{64}/)
  assert.doesNotMatch(words, /index\.gen\.ts:/)
  // The way on: what the refresh needs installed, and the goldens that hold the archive's sha256.
  assert.match(words, /install rendering\/bevy-explorer\/source\/react-web, run `node apps\/dcl-scene-cli\/scripts\/refresh-environment-sdk\.mjs`/)
  assert.match(words, /`UPDATE_GOLDEN=1 cargo test -p dcl-scene-cli --test golden`/)
})

test('fails and names a recorded source that is not on disk', () => {
  const { [PB]: _, ...rest } = SOURCES
  const { status, words } = check('missing', rest)
  assert.equal(status, 1, words)
  assert.match(words, /components\/generated\/pb\/sun\.gen\.ts: missing/)
})

test('passes when the files that list every component gain or retag another component', () => {
  const { status, words } = check('other-component', {
    ...SOURCES,
    [INDEX]: `${component('Billboard')}\n${SOURCES[INDEX]}${component('Tween').replace('@public', '@alpha')}\n`,
    [GLOBAL]: `${instance('Billboard')}\n${SOURCES[GLOBAL]}${instance('Tween').replace('@public', '@alpha')}\n`,
    [NAMES]: SOURCES[NAMES].replace('  "core::Sun"', '  "core::Billboard": 1090,\n  "core::Sun"')
  })
  assert.equal(status, 0, words)
})

test('fails when the declaration of a component the archive binds changes', () => {
  const { status, words } = check('declaration', { ...SOURCES, [INDEX]: SOURCES[INDEX].replace(component('Sun'), component('Sun', 'SunLight')) })
  assert.equal(status, 1, words)
  assert.match(words, /index\.gen\.ts: sha256 [0-9a-f]{64}/)
  assert.doesNotMatch(words, /component-names\.gen\.ts:|global\.gen\.ts:/)
})

test('fails when only the continuation line of a declaration changes', () => {
  const changed = component('Sun').replace('SunSchema);', 'SunLightSchema);')
  assert.equal(changed.split('\n')[0], component('Sun').split('\n')[0])
  const { status, words } = check('continuation', { ...SOURCES, [INDEX]: SOURCES[INDEX].replace(component('Sun'), changed) })
  assert.equal(status, 1, words)
  assert.match(words, /index\.gen\.ts: sha256 [0-9a-f]{64}/)
})

test('fails when the instance global.gen.ts declares for a component the archive binds changes', () => {
  const { status, words } = check('global', { ...SOURCES, [GLOBAL]: SOURCES[GLOBAL].replace(instance('Sun'), instance('Sun', 'SunLight')) })
  assert.equal(status, 1, words)
  assert.match(words, /global\.gen\.ts: sha256 [0-9a-f]{64}/)
  assert.doesNotMatch(words, /index\.gen\.ts:/)
})

test('fails when a component the archive binds is no longer declared or numbered', () => {
  const { status, words } = check('gone', {
    ...SOURCES,
    [INDEX]: SOURCES[INDEX].replace(component('Sun'), component('Sun').replace('@public', '@alpha')),
    [NAMES]: SOURCES[NAMES].replace('  "core::Sun": 1224,\n', '')
  })
  assert.equal(status, 1, words)
  assert.match(words, /index\.gen\.ts: generated component is missing: Sun/)
  assert.match(words, /component-names\.gen\.ts: generated ID is missing: Sun/)
})

test('fails when the number of a component the archive binds changes', () => {
  const { status, words } = check('number', { ...SOURCES, [NAMES]: SOURCES[NAMES].replace('1224', '1300') })
  assert.equal(status, 1, words)
  assert.match(words, /component-names\.gen\.ts: sha256 [0-9a-f]{64}/)
})

test('fails and names an archive entry whose bytes are not the recorded ones', () => {
  const { status, words } = check('entry', SOURCES, { entries: { 'node_modules/@dcl/sdk/prebuilt/core.js': 'other\n' } })
  assert.equal(status, 1, words)
  assert.match(words, /prebuilt\/core\.js: the entry has sha256 [0-9a-f]{64}/)
  assert.doesNotMatch(words, /sun\.gen\.js:/)
})

test('fails and names a recorded entry the archive does not hold', () => {
  const { status, words } = check('no-entry', SOURCES, { without: ['node_modules/@dcl/ecs/dist-cjs/sun.gen.js'] })
  assert.equal(status, 1, words)
  assert.match(words, /dist-cjs\/sun\.gen\.js: not in the archive/)
})

test('fails on an archive that records no source or no entry', () => {
  for (const [name, record, expected] of [
    ['no-sources', { generatedSources: {} }, /records no generated SDK source/],
    ['no-record', { generatedSources: undefined }, /records no generated SDK source/],
    ['no-entries', { changedFiles: {} }, /records no entry/]
  ]) {
    const { status, words } = check(name, SOURCES, { record })
    assert.equal(status, 1, words)
    assert.match(words, expected)
  }
})

test('checks when started through a link to the script', () => {
  const link = path.join(directory, 'linked-check.mjs')
  symlinkSync(script, link)
  const stale = check('linked-stale', { ...SOURCES, [PB]: 'export const b = 3\n' }, {}, link)
  assert.equal(stale.status, 1, stale.words)
  assert.match(stale.words, /sun\.gen\.ts: sha256/)
  const same = check('linked-same', SOURCES, {}, link)
  assert.equal(same.status, 0, same.words)
  assert.match(same.words, /generated from the 4 SDK sources/)
})
