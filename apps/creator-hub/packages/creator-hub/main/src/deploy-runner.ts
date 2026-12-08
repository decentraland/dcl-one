import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  deployRunnerArgs,
  formatDeployRunnerFailure,
  formatDeployRunnerReady,
} from './modules/deploy-runner-protocol';

/**
 * Runs `sdk-commands deploy --programmatic` for the scene in the working directory, in its own process.
 * Programmatic mode returns once the deploy server listens, and the runner keeps it alive for the publish
 * dialog. A fresh process per publish reads `node_modules` as it is now; a long-lived one kept stale paths.
 */
async function main(): Promise<void> {
  const dist = path.join(process.cwd(), 'node_modules', '@dcl', 'sdk-commands', 'dist');
  const load = (file: string) => import(pathToFileURL(path.join(dist, file)).href);
  const { initComponents } = await load('components/index.js');
  const { runSdkCommand } = await load('run-command.js');
  const components = await initComponents();
  await runSdkCommand(components, 'deploy', deployRunnerArgs(process.argv.slice(2), process.env));
  process.stdout.write(formatDeployRunnerReady());
}

main().catch(error => {
  // Exit once the line is flushed: a pipe write is asynchronous on macOS.
  process.stdout.write(formatDeployRunnerFailure(error), () => process.exit(1));
});
