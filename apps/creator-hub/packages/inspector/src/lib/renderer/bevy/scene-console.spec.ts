import type { SceneLogEntry } from '@dcl/inspector-bevy-protocol';

import { clear, getSnapshot, push } from '../../logic/debug-log-store';
import type { SceneConsole, SceneConsoleOutput } from './scene-console';
import { createSceneConsole, formatSceneLog } from './scene-console';

const log = (text: string): SceneLogEntry => ({ level: 'log', text });
const shownLines = () => getSnapshot().map(entry => entry.text);

describe('createSceneConsole', () => {
  let sent: SceneConsoleOutput[];
  let userRuns: number;
  let sceneConsole: SceneConsole;

  const play = () => {
    userRuns += 1;
    sceneConsole.setStopped(false);
  };

  beforeEach(() => {
    clear();
    sent = [];
    userRuns = 0;
    sceneConsole = createSceneConsole({
      send: output => sent.push(output),
      getUserRuns: () => userRuns,
    });
  });

  afterEach(() => clear());

  describe('when the scene logs before it is played', () => {
    beforeEach(() => sceneConsole.receive(1, [log('from main')]));

    it('should hold the lines and leave the console closed', () => {
      expect(shownLines()).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('should show them and open the console on Play', () => {
      play();
      expect(shownLines()).toEqual(['[Scene] from main']);
      expect(sent).toEqual([{ logs: ['[Scene] from main'], newRun: true, open: true }]);
    });
  });

  describe('when the scene is played before it logged anything', () => {
    it('should open the console, then add each line', () => {
      sceneConsole.receive(1, []);
      play();
      sceneConsole.receive(1, [log('tick')]);
      expect(sent).toEqual([
        { logs: [], newRun: true, open: true },
        { logs: ['[Scene] tick'], newRun: false, open: false },
      ]);
    });
  });

  describe('when the scene is stopped', () => {
    beforeEach(() => {
      sceneConsole.receive(1, []);
      play();
      sceneConsole.receive(1, [log('first run')]);
      sceneConsole.setStopped(true);
      sceneConsole.receive(1, [log('last words')]);
      sceneConsole.receive(2, []);
      sceneConsole.receive(2, [log('main again')]);
    });

    it('should keep the ended run, without the restarted scene lines', () => {
      expect(shownLines()).toEqual(['[Scene] first run', '[Scene] last words']);
    });

    it('should replace it on the next Play', () => {
      play();
      expect(shownLines()).toEqual(['[Scene] main again']);
    });

    it('should leave the lines of a running preview', () => {
      push(['bundle saved']);
      play();
      expect(shownLines()).toEqual(['bundle saved', '[Scene] main again']);
    });
  });

  describe('when a hot reload restarts the playing scene', () => {
    it('should start a new run without asking for the console to open', () => {
      sceneConsole.receive(1, []);
      play();
      sceneConsole.setStopped(true);
      sceneConsole.receive(2, [log('new code')]);
      sceneConsole.setStopped(false);
      expect(sent.at(-1)).toEqual({ logs: ['[Scene] new code'], newRun: true, open: false });
    });
  });

  describe('when the engine restarts the scene without stopping it', () => {
    it('should start a new run with the new instance', () => {
      sceneConsole.receive(1, []);
      play();
      sceneConsole.receive(1, [log('old')]);
      sceneConsole.receive(2, [log('new')]);
      expect(shownLines()).toEqual(['[Scene] new']);
    });
  });
});

describe('formatSceneLog', () => {
  it('should colour errors and warnings', () => {
    expect(formatSceneLog({ level: 'error', text: 'boom' })).toBe(
      '\u001b[31m[Scene] boom\u001b[0m',
    );
    expect(formatSceneLog({ level: 'warn', text: 'hm' })).toBe('\u001b[33m[Scene] hm\u001b[0m');
    expect(formatSceneLog({ level: 'log', text: 'hi' })).toBe('[Scene] hi');
  });
});
