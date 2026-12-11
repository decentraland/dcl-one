import { spawn } from 'child_process'

export enum FileDescriptorStandardOption {
  SILENT = 1,
  PIPE = 2,
  ONLY_IF_THROW = 3,
  SEND_TO_CALLBACK = 4
}

export type FDCallback = {
  onErrorData?: (data: string) => void
  onOutData?: (data: string) => void
}

export function runCommand({
  workingDir,
  command,
  args,
  fdStandards,
  cb
}: {
  workingDir: string
  command: string
  args: string[]
  fdStandards?: FileDescriptorStandardOption
  cb?: FDCallback
}): Promise<void> {
  const standardOption = fdStandards || FileDescriptorStandardOption.SILENT
  return new Promise((resolve, reject) => {
    // No shell: each argument reaches the program as it is, a path with a space in it too, and the command is
    // not held to the length a shell takes (cmd.exe: 8191 characters, fewer than the component files need).
    const child = spawn(command, args, {
      cwd: workingDir,
      env: { ...process.env, NODE_ENV: '' }
    })
    child.on('error', reject)

    let stdOut = ''
    let stdErr = ''

    if (standardOption === FileDescriptorStandardOption.PIPE) {
      child.stdout.pipe(process.stdout)
      child.stderr.pipe(process.stderr)
    } else if (standardOption === FileDescriptorStandardOption.ONLY_IF_THROW) {
      child.stdout.on('data', (data) => {
        stdOut += data.toString()
      })

      child.stderr.on('data', (data) => {
        stdErr += data.toString()
      })
    } else if (standardOption === FileDescriptorStandardOption.SEND_TO_CALLBACK) {
      child.stdout.on('data', (data) => {
        if (cb?.onOutData) {
          cb.onOutData(data.toString())
        }
      })

      child.stderr.on('data', (data) => {
        if (cb?.onErrorData) {
          cb.onErrorData(data.toString())
        }
      })
    }

    child.on('close', (code) => {
      const errorMessage = `Command '${command}' with args '${args.join(' ')}' exited with code ${code}. \n
          > Working directory: ${workingDir} `

      if (code !== 0) {
        if (standardOption === FileDescriptorStandardOption.ONLY_IF_THROW) {
          reject(
            new Error(`${errorMessage} \n
            > Standard output: \n ${stdOut} \n
            > Error output: \n ${stdErr} \n`)
          )
        } else {
          reject(new Error(errorMessage))
        }
      }
      resolve()
    })
  })
}
