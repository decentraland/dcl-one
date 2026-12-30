import {
  isEngineFailure,
  isSceneBroken,
  NOT_RESPONDING,
  readSceneLogs,
  toConsoleEntry,
} from '../../../../agents/bevy/src/scene-logs';

describe('readSceneLogs', () => {
  describe('when the reply has a log cursor', () => {
    const reply = [
      'latestSeq=14 dropped=0 source=scene',
      '12 [3.41] [scene] info LOG hello 3',
      '13 [3.42] [scene] error ERROR Error: boom',
      '    Error: boom',
      '        at main (index.js:1:1)',
      '14 [3.43] [scene] info WARN careful',
      '',
    ].join('\n');

    it('should return the cursor and every entry with its further lines', () => {
      expect(readSceneLogs(reply)).toEqual({
        latestSeq: '14',
        lines: [
          { key: '12', isError: false, message: 'LOG hello 3' },
          {
            key: '13',
            isError: true,
            message: 'ERROR Error: boom\nError: boom\n    at main (index.js:1:1)',
          },
          { key: '14', isError: false, message: 'WARN careful' },
        ],
      });
    });
  });

  describe('when nothing was logged since the cursor', () => {
    it('should return the cursor and no entries', () => {
      expect(readSceneLogs('latestSeq=20 dropped=0 source=scene\n')).toEqual({
        latestSeq: '20',
        lines: [],
      });
    });
  });

  describe('when the engine has no log cursor', () => {
    it('should key each entry on its whole line', () => {
      const error = '[3.41] SceneError: ERROR "boom"';
      const log = '[3.40] Log: LOG "hi"';
      expect(readSceneLogs(`${log}\n${error}`)).toEqual({
        latestSeq: undefined,
        lines: [
          { key: log, isError: false, message: 'LOG "hi"' },
          { key: error, isError: true, message: 'ERROR "boom"' },
        ],
      });
    });
  });
});

describe('toConsoleEntry', () => {
  const read = (message: string, isError = false) => toConsoleEntry({ key: '1', isError, message });

  it('should drop the method prefix of a log', () => {
    expect(read('LOG hello 3')).toEqual({ level: 'log', text: 'hello 3' });
  });

  it('should keep an empty log', () => {
    expect(readSceneLogs('1 [0.1] [scene] info LOG ').lines.map(toConsoleEntry)).toEqual([
      { level: 'log', text: '' },
    ]);
  });

  it('should show the strings the runtime JSON-encoded without their quotes', () => {
    expect(read('LOG "say \\"hi\\""').text).toBe('say "hi"');
    expect(read('LOG "Tick" 3 "of" 8').text).toBe('Tick 3 of 8');
    expect(read('LOG "two\\nlines"').text).toBe('two\nlines');
  });

  it('should keep the quotes inside an object, and text that is not JSON', () => {
    expect(read('LOG "Door" Object {name: "a b"}').text).toBe('Door Object {name: "a b"}');
    expect(read('LOG the "red" door').text).toBe('the "red" door');
    expect(read('LOG "unfinished').text).toBe('"unfinished');
    expect(read('LOG a  b').text).toBe('a  b');
  });

  it('should show console.warn and framework warnings as warnings', () => {
    expect(read('WARN careful')).toEqual({ level: 'warn', text: 'careful' });
    expect(read('ERROR Warning: Each child needs a key', true).level).toBe('warn');
  });

  it('should show an error once, with its stack', () => {
    expect(read('ERROR Error: boom\nError: boom\n    at main (index.js:1:1)', true)).toEqual({
      level: 'error',
      text: 'Error: boom\n    at main (index.js:1:1)',
    });
  });

  it('should keep the equal lines of a log that is not an error', () => {
    expect(read('LOG "0 0\\n0 0\\n1 1"').text).toBe('0 0\n0 0\n1 1');
  });

  it('should show an engine failure that has no method prefix as an error', () => {
    expect(read('scene thread crashed', true)).toEqual({
      level: 'error',
      text: 'scene thread crashed',
    });
  });
});

describe('isSceneBroken', () => {
  const stats = (title: string, broken: boolean) =>
    `scene: '${title}'\nhash: b64-x\ntick: 2\nentities: 49\nstatus: running\nbroken: ${broken}\nin_flight: false`;

  it('should tell a stopped scene from a running one', () => {
    expect(isSceneBroken(stats('Town', true))).toBe(true);
    expect(isSceneBroken(stats('Town', false))).toBe(false);
  });

  it('should not read it from the scene title', () => {
    expect(isSceneBroken(stats('broken: true', false))).toBe(false);
  });
});

describe('isEngineFailure', () => {
  const line = (message: string, isError: boolean) => ({ key: '1', isError, message });

  it('should be true only for an error the engine wrote', () => {
    expect(isEngineFailure(line('scene thread crashed', true))).toBe(true);
    expect(isEngineFailure(line('ERROR Error: boom', true))).toBe(false);
    expect(isEngineFailure(line('LOG hello', false))).toBe(false);
  });
});

describe('NOT_RESPONDING', () => {
  it('should show in the console as an error', () => {
    expect(toConsoleEntry(NOT_RESPONDING)).toEqual({
      level: 'error',
      text: NOT_RESPONDING.message,
    });
  });
});
