import fs from 'node:fs/promises';
import path from 'node:path';

const CMD_HEAD =
  '@ECHO off\r\n' +
  'GOTO start\r\n' +
  ':find_dp0\r\n' +
  'SET dp0=%~dp0\r\n' +
  'EXIT /b\r\n' +
  ':start\r\n' +
  'SETLOCAL\r\n' +
  'CALL :find_dp0\r\n';

const SH_HEAD =
  '#!/bin/sh\n' +
  'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\n' +
  '\n' +
  'case `uname` in\n' +
  '    *CYGWIN*|*MINGW*|*MSYS*)\n' +
  '        if command -v cygpath > /dev/null 2>&1; then\n' +
  '            basedir=`cygpath -w "$basedir"`\n' +
  '        fi\n' +
  '    ;;\n' +
  'esac\n' +
  '\n';

const PWSH_HEAD =
  '#!/usr/bin/env pwsh\n' +
  '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n' +
  '\n' +
  '$exe=""\n' +
  'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {\n' +
  '  # Fix case when both the Windows and Linux builds of Node\n' +
  '  # are installed in the same directory\n' +
  '  $exe=".exe"\n' +
  '}\n';

/**
 * Writes the launchers that let Windows shells start `from` under the name `to`: `to.cmd` (cmd), `to.ps1`
 * (PowerShell) and `to` (POSIX). Each starts `from` by a path relative to itself, or absolute across volumes,
 * and passes all arguments on. Same files as the npm cmd-shim package.
 */
export async function writeCmdShim(from: string, to: string): Promise<void> {
  await fs.stat(from);
  const launchers = [to, `${to}.cmd`, `${to}.ps1`];
  await Promise.all(launchers.map(file => fs.unlink(file).catch(() => {})));
  await fs.mkdir(path.dirname(to), { recursive: true });

  const relative = path.relative(path.dirname(to), from);
  // Roaming AppData on another drive or a network share: `relative` is then absolute.
  const absolute = path.isAbsolute(relative);
  const windowsTarget = absolute
    ? `"${relative.split('/').join('\\')}"`
    : `"%dp0%\\${relative.split('/').join('\\')}"`;
  const posixTarget = absolute
    ? `"${relative.split('\\').join('/')}"`
    : `"$basedir/${relative.split('\\').join('/')}"`;

  await Promise.all([
    fs.writeFile(to, `${SH_HEAD}exec ${posixTarget}   "$@"\n`),
    fs.writeFile(`${to}.cmd`, `${CMD_HEAD}${windowsTarget}   %*\r\n`),
    fs.writeFile(
      `${to}.ps1`,
      `${PWSH_HEAD}# Support pipeline input\n` +
        'if ($MyInvocation.ExpectingInput) {\n' +
        `  $input | & ${posixTarget}   $args\n` +
        '} else {\n' +
        `  & ${posixTarget}   $args\n` +
        '}\n' +
        'exit $LASTEXITCODE\n',
    ),
  ]);
  await Promise.all(launchers.map(file => fs.chmod(file, 0o755)));
}
