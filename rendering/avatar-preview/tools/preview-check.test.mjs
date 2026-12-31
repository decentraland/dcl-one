// Run with node --test tools/preview-check.test.mjs.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { browserPath, comparePixels, hostsLine, isWindowsFromWsl, onNode, pictureProblem } from './preview-check.mjs';

const WINDOWS = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';

describe('when the browser is chosen', () => {
  const own = (env) => env.CHROME_PATH ?? '/own/chrome';
  const none = () => null;

  it('should take the one that is named, before Windows Chrome', () => {
    assert.equal(browserPath({ CHROME_PATH: '/named' }, () => true, own), '/named');
  });

  it('should not open another when the named one is missing', () => {
    assert.equal(browserPath({ CHROME_PATH: '/named' }, () => true, none), null);
  });

  it('should take Windows Chrome where WSL shows it', () => {
    assert.equal(browserPath({}, (path) => path === WINDOWS, own), WINDOWS);
  });

  it("should take the system's own elsewhere, and say when there is none", () => {
    assert.equal(browserPath({}, () => false, own), '/own/chrome');
    assert.equal(browserPath({}, () => false, none), null);
  });

  it('should tell a Windows browser from a Linux one', () => {
    assert.deepEqual([isWindowsFromWsl(WINDOWS, 'linux'), isWindowsFromWsl('/usr/bin/chromium', 'linux'), isWindowsFromWsl('/mnt/x', 'darwin')], [true, false, false]);
  });
});

describe('when a request is sent to another node', () => {
  for (const [what, from, to] of [
    ['content', 'https://peer.decentraland.org/content/entities/active?x=1', 'https://node.example/content/entities/active?x=1'],
    ['the marketplace', 'https://marketplace-api.decentraland.org/v1/items?itemId=2', 'https://node.example/marketplace-api/v1/items?itemId=2'],
    ['neither', 'https://other.example/peer.decentraland.org', 'https://other.example/peer.decentraland.org']
  ]) {
    it(`should find the address of ${what}`, () => {
      assert.equal(onNode(from, 'https://node.example/'), to);
    });
  }
});

describe('when requests are counted', () => {
  it('should put the busiest host first', () => {
    assert.equal(hostsLine({ a: 2, b: 98 }), 'b 98, a 2');
  });
});

describe('when two pictures are compared', () => {
  const WIDTH = 100;
  let before;
  let now;

  const problem = (sizes = ['100x100', '100x100']) => pictureProblem({ sizes, ...comparePixels(before, now, WIDTH, 8) });
  /** Changes one channel (3 is alpha) of an area of `now`. */
  const paint = (left, top, width, height, channel) => {
    for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) now[(y * WIDTH + x) * 4 + channel] = 100;
  };

  beforeEach(() => {
    // transparent, its lower half drawn
    before = Uint8Array.from({ length: WIDTH * 100 * 4 }, (_, i) => (i >= WIDTH * 50 * 4 ? 200 : 0));
    now = Uint8Array.from(before);
  });

  it('should pass the same picture', () => {
    assert.equal(problem(), null);
  });

  describe('and every channel is a little apart', () => {
    beforeEach(() => {
      now = now.map((value) => value + 8);
    });

    it('should pass', () => {
      assert.equal(problem(), null);
    });
  });

  describe('and an edge fell elsewhere', () => {
    beforeEach(() => {
      paint(10, 60, 40, 1, 0);
    });

    it('should pass', () => {
      assert.equal(problem(), null);
    });

    it('should still tell which pixels differ', () => {
      assert.deepEqual(comparePixels(before, now, WIDTH, 8).differing, Array.from({ length: 40 }, (_, i) => 6010 + i));
    });
  });

  describe('and edges changed all over it', () => {
    beforeEach(() => {
      for (const top of [60, 70, 80]) paint(10, top, 40, 1, 0);
    });

    it('should fail', () => {
      assert.equal(problem(), '1.20% of its pixels differ, over 0.50%');
    });
  });

  for (const [what, channel] of [['colour', 1], ['alpha', 3]]) {
    describe(`and the ${what} of a small area changed`, () => {
      beforeEach(() => {
        paint(30, 60, 6, 6, channel);
      });

      it('should fail', () => {
        assert.equal(problem(), 'it changed in patches (16 pixels inside them)');
      });
    });
  }

  describe('and lines end on one side and start on the other', () => {
    beforeEach(() => {
      paint(98, 60, 2, 9, 0);
      paint(0, 60, 1, 9, 0);
    });

    it('should not take them for a patch', () => {
      assert.equal(comparePixels(before, now, WIDTH, 8).patch, 0);
    });
  });

  describe('and one is blank', () => {
    beforeEach(() => {
      now.fill(0);
    });

    it('should fail', () => {
      assert.match(problem(), /a picture is blank/);
    });
  });

  describe('and both are blank', () => {
    beforeEach(() => {
      before.fill(0);
      now.fill(0);
    });

    it('should fail', () => {
      assert.match(problem(), /a picture is blank/);
    });
  });

  describe('and one is larger', () => {
    it('should fail, whatever they show', () => {
      assert.equal(problem(['100x100', '200x50']), 'it was 100x100 and is 200x50');
    });
  });
});
