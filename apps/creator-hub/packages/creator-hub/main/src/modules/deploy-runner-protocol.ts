/**
 * Lines the deploy runner prints on stdout for cli.ts: a listening line, or the error that stopped it. The error keeps
 * its `CliError` name (e.g. BUNDLE_REBUILD_FAILED), which the publish dialog matches, so it is sent as JSON.
 */
const READY = '[deploy-runner] ready';
const FAILED = '[deploy-runner] failed ';

/**
 * Env var that carries the deploy token to the runner, which passes it as `--deploy-token`. It stays off the command
 * line, because the Hub logs that line in full.
 */
export const DEPLOY_TOKEN_ENV = 'DCL_DEPLOY_TOKEN';

export function deployRunnerArgs(argv: string[], env: NodeJS.ProcessEnv): string[] {
  const token = env[DEPLOY_TOKEN_ENV];
  return token ? [...argv, '--deploy-token', token] : argv;
}

export type DeployRunnerFailure = { name: string; message: string };

export type DeployRunnerEvent = { kind: 'ready' } | { kind: 'failed'; error: DeployRunnerFailure };

export function formatDeployRunnerReady(): string {
  return `${READY}\n`;
}

export function formatDeployRunnerFailure(error: unknown): string {
  const failure: DeployRunnerFailure =
    error instanceof Error
      ? { name: error.name || 'Error', message: error.message }
      : { name: 'Error', message: String(error) };
  return `${FAILED}${JSON.stringify(failure)}\n`;
}

export function parseDeployRunnerLine(line: string): DeployRunnerEvent | null {
  const text = line.trim();
  if (text === READY) return { kind: 'ready' };
  if (!text.startsWith(FAILED)) return null;
  try {
    const parsed = JSON.parse(text.slice(FAILED.length)) as Partial<DeployRunnerFailure>;
    return {
      kind: 'failed',
      error: {
        name: typeof parsed.name === 'string' && parsed.name ? parsed.name : 'Error',
        message: typeof parsed.message === 'string' ? parsed.message : '',
      },
    };
  } catch {
    return { kind: 'failed', error: { name: 'Error', message: text.slice(FAILED.length) } };
  }
}
