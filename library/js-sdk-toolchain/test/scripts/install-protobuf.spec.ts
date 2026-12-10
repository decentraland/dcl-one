import { spawnSync } from 'child_process'
import { resolve } from 'path'

const SDK = resolve(__dirname, '../..')

/** What `make install-protobuf` would run on a system whose OS variable is `os` ('' leaves it as it is here). */
function recipe(os: string) {
  const env = { ...process.env }
  // (an installed protoc named by SDK_PROTOC takes the place of the download; under `make test SDK_PROTOC=...`
  // the variable reaches a make started here through the three that carry make's command line)
  for (const name of ['SDK_PROTOC', 'MAKEFLAGS', 'MFLAGS', 'MAKELEVEL']) delete env[name]
  const run = spawnSync('make', ['-n', 'install-protobuf', ...(os ? [`OS=${os}`] : [])], {
    cwd: SDK,
    env,
    encoding: 'utf8'
  })
  expect(run.stderr).toBe('')
  expect(run.status).toBe(0)
  const archive = /releases\/download\/v([\d.]+)\/(protoc-[\w.-]+\.zip)/.exec(run.stdout)
  const sha256 = / protoc-[\w.-]+\.zip ([0-9a-f]{64})\b/.exec(run.stdout)
  const binary = /chmod \+x (\S+)/.exec(run.stdout)
  return { version: archive?.[1], archive: archive?.[2], sha256: sha256?.[1], binary: binary?.[1] }
}

describe('make install-protobuf', () => {
  it('takes the win64 archive of the same protoc release on Windows, with a sha256 of its own', () => {
    const here = recipe('')
    const windows = recipe('Windows_NT')
    expect(here.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(windows.version).toBe(here.version)
    expect(windows.archive).toBe(`protoc-${here.version}-win64.zip`)
    expect(windows.sha256).toMatch(/^[0-9a-f]{64}$/)
    if (process.platform !== 'win32') expect(windows.sha256).not.toBe(here.sha256)
    expect(windows.binary).toBe('node_modules/.bin/protobuf/bin/protoc.exe')
  })

  it('reads the same recipe under a make that was given SDK_PROTOC on its command line', () => {
    const expected = recipe('Windows_NT')
    const saved = { MAKEFLAGS: process.env.MAKEFLAGS, MFLAGS: process.env.MFLAGS, MAKELEVEL: process.env.MAKELEVEL }
    // as `make test SDK_PROTOC=protoc` leaves them for the programs it starts
    Object.assign(process.env, { MAKEFLAGS: ' -- SDK_PROTOC=protoc', MFLAGS: '', MAKELEVEL: '1' })
    try {
      expect(recipe('Windows_NT')).toEqual(expected)
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})
