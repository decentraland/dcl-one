import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runCommand } from '../../scripts/utils/shellCommand'

describe('runCommand', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-command-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('hands the program each argument as it is', async () => {
    const args = ['two words', '$HOME', '*.proto', 'a"b', "it's", 'a;b', 'C:\\dir\\file']
    const output = join(dir, 'args.json')
    const write = 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))'
    await runCommand({ command: process.execPath, args: ['-e', write, output, ...args], workingDir: dir })
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual(args)
  })

  it('rejects when the program exits with an error', async () => {
    const run = runCommand({ command: process.execPath, args: ['-e', 'process.exit(3)'], workingDir: dir })
    await expect(run).rejects.toThrow('exited with code 3')
  })

  it('rejects when the program cannot be started', async () => {
    const run = runCommand({ command: join(dir, 'no-such-program'), args: [], workingDir: dir })
    await expect(run).rejects.toThrow('ENOENT')
  })
})
