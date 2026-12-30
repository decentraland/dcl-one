/**
 * Reading the inspected scene's log from a `/scene_logs` reply: what the scene writes
 * with `console.*`, what it throws, and what the engine reports about it.
 *
 * Pure and SDK-free so the inspector's unit tests can import it
 * (`src/lib/renderer/bevy/agent-scene-logs.spec.ts`); this project has no test runner
 * of its own.
 */
import type { SceneLogEntry } from '@dcl/inspector-bevy-protocol';

import { isDevWarning } from './scene-errors';

/** One log entry of a reply, its further lines joined with `\n`. `key` tells entries
 * apart across replies: the entry's seq, or its whole first line from an engine
 * without the log cursor. */
export interface SceneLogLine {
  key: string;
  isError: boolean;
  message: string;
}

export interface SceneLogReply {
  /** The cursor for the next read's `--since`; absent from an engine without one. */
  latestSeq?: string;
  lines: SceneLogLine[];
}

// `<seq> [<time>] [scene] <severity> <text>`. `s`: a text may carry a `\r`, which `.`
// alone does not match.
const ENTRY = /^(\d+) \[[\d.]+\] \[scene\] (\w+) (.*)$/s;
// An engine without the log cursor writes `[<time>] <level>: <text>`, with no seq.
const OLDER_ENTRY = /^\[[\d.]+\]\s+(Log|SceneError|SystemError):\s*(.*)$/s;
// The engine indents the further lines of an entry's text by four spaces.
const CONTINUATION_INDENT = /^ {4}/;
// The engine's console shim starts every entry with the method that wrote it.
const CONSOLE_METHOD = /^(LOG|TRACE|WARN|ERROR)(?: |$)/;

function readEntry(line: string): SceneLogLine | undefined {
  const entry = line.match(ENTRY);
  if (entry) return { key: entry[1], isError: entry[2] === 'error', message: entry[3] };
  const older = line.match(OLDER_ENTRY);
  return older ? { key: line, isError: older[1] !== 'Log', message: older[2] } : undefined;
}

/** Split a `/scene_logs` reply into its entries, oldest first. */
export function readSceneLogs(reply: string): SceneLogReply {
  const lines: SceneLogLine[] = [];
  for (const line of reply.split('\n')) {
    const entry = readEntry(line);
    if (entry) lines.push(entry);
    // Before the first entry there is only the reply's header.
    else if (lines.length > 0) {
      lines[lines.length - 1].message += `\n${line.replace(CONTINUATION_INDENT, '')}`;
    }
  }
  for (const line of lines) line.message = line.message.trimEnd();
  return { latestSeq: reply.match(/^latestSeq=(\d+)/)?.[1], lines };
}

/** The engine stops a scene that takes too long over one update, and writes that to its own
 * log only. The entry says it in the scene's. */
export const NOT_RESPONDING: SceneLogLine = {
  key: 'not-responding',
  isError: true,
  message: 'The scene stopped responding, so it was stopped. Its code may be stuck in a loop.',
};

/** Whether a `/scene_stats` reply says the engine has stopped the scene for good. */
export function isSceneBroken(stats: string): boolean {
  return /^broken: true$/m.test(stats);
}

/** Whether the entry is the engine's own account of why it stopped the scene. What the scene
 * writes itself starts with its console method. */
export function isEngineFailure({ isError, message }: SceneLogLine): boolean {
  return isError && !CONSOLE_METHOD.test(message);
}

/** The entry as the console shows it: its level, and its text as the scene wrote it. */
export function toConsoleEntry({ isError, message }: SceneLogLine): SceneLogEntry {
  const [prefix, method] = message.match(CONSOLE_METHOD) ?? [''];
  const isWarning = method === 'WARN' || (isError && isDevWarning(message));
  const text = unquote(message.slice(prefix.length));
  return {
    level: isWarning ? 'warn' : isError ? 'error' : 'log',
    text: isError ? dropRepeatedLine(text) : text,
  };
}

// A whole argument at the start of the text: a JSON string, or a number or other literal.
const LEADING_ARGUMENT = /^(?:("(?:[^"\\]|\\.)*")|-?\d[\d.e+-]*|true|false|null|undefined)(?= |$)/;

/** The scene runtime JSON-encodes the strings it is given: `"Tick" 3`. Show them as a browser
 * console does. It stops at the first object, whose own strings keep their quotes. */
function unquote(text: string): string {
  const shown: string[] = [];
  let rest = text;
  for (let match = rest.match(LEADING_ARGUMENT); match; match = rest.match(LEADING_ARGUMENT)) {
    shown.push(match[1] ? parseString(match[1]) : match[0]);
    if (match[0].length === rest.length) return shown.join(' ');
    rest = rest.slice(match[0].length + 1);
  }
  return [...shown, rest].join(' ');
}

function parseString(quoted: string): string {
  try {
    return JSON.parse(quoted);
  } catch {
    return quoted;
  }
}

/** An Error is logged as its message and then its stack, which starts with that message. */
function dropRepeatedLine(text: string): string {
  const [first, second, ...rest] = text.split('\n');
  return second !== undefined && first === second ? [first, ...rest].join('\n') : text;
}
