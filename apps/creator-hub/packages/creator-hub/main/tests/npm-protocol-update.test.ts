import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), error: vi.fn() } }));
vi.mock('../src/modules/bin', () => ({ run: mocks.run, StreamError: class extends Error {} }));

import { updateUnguardedProtocol } from '../src/modules/npm';

const ENCODER = 'out-js/decentraland/kernel/comms/rfc5/ws_comms.gen.js';
const UNGUARDED = 'for (const v of message.recipients) {\n';
const GUARDED =
  'for (const v of (_a = message.recipients) !== null && _a !== void 0 ? _a : []) {\n';

function writePackage(dir: string, name: string, files: Record<string, string> = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
}

describe('updateUnguardedProtocol', () => {
  let project: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.run.mockReturnValue({ wait: vi.fn().mockResolvedValue(undefined) });
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'protocol-update-'));
  });

  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  describe('when mini-comms resolves a protocol whose encoder throws on a missing recipients field', () => {
    beforeEach(() => {
      writePackage(path.join(project, 'node_modules/@dcl/mini-comms'), '@dcl/mini-comms');
      writePackage(path.join(project, 'node_modules/@dcl/protocol'), '@dcl/protocol', {
        [ENCODER]: UNGUARDED,
      });
    });

    it('should update @dcl/protocol in the scene', async () => {
      await expect(updateUnguardedProtocol(project)).resolves.toBe(true);

      expect(mocks.run).toHaveBeenCalledExactlyOnceWith('npm', 'npm', {
        args: ['update', '@dcl/protocol', '--loglevel', 'error'],
        cwd: project,
      });
    });
  });

  describe('when the protocol is nested under the mini-comms inside sdk-commands', () => {
    beforeEach(() => {
      const miniComms = path.join(
        project,
        'node_modules/@dcl/sdk-commands/node_modules/@dcl/mini-comms',
      );
      writePackage(miniComms, '@dcl/mini-comms');
      writePackage(path.join(miniComms, 'node_modules/@dcl/protocol'), '@dcl/protocol', {
        [ENCODER]: UNGUARDED,
      });
    });

    it('should update @dcl/protocol in the scene', async () => {
      await expect(updateUnguardedProtocol(project)).resolves.toBe(true);
      expect(mocks.run).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the protocol encodes a missing recipients field', () => {
    beforeEach(() => {
      writePackage(path.join(project, 'node_modules/@dcl/mini-comms'), '@dcl/mini-comms');
      writePackage(path.join(project, 'node_modules/@dcl/protocol'), '@dcl/protocol', {
        [ENCODER]: GUARDED,
      });
    });

    it('should leave the scene alone', async () => {
      await expect(updateUnguardedProtocol(project)).resolves.toBe(false);
      expect(mocks.run).not.toHaveBeenCalled();
    });
  });

  describe('when the scene has no mini-comms', () => {
    it('should leave the scene alone', async () => {
      await expect(updateUnguardedProtocol(project)).resolves.toBe(false);
      expect(mocks.run).not.toHaveBeenCalled();
    });
  });
});
