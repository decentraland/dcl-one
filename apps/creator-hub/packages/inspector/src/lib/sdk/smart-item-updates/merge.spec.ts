import { describe, expect, it } from 'vitest';

import { mergeThreeWay } from './merge';

const action = (name: string, type: string, jsonPayload: unknown) => ({ name, type, jsonPayload });

describe('mergeThreeWay', () => {
  it('should take the new default of a value the creator left alone', () => {
    expect(mergeThreeWay({ a: 1, b: 1 }, { a: 1, b: 5 }, { a: 2, b: 2 })).toEqual({ a: 2, b: 5 });
  });

  it('should keep what the creator added and leave out what they removed', () => {
    expect(mergeThreeWay({ a: 1, b: 1 }, { b: 1, c: 3 }, { a: 1, b: 2 })).toEqual({ b: 2, c: 3 });
  });

  it('should take away what the new version dropped, unless the creator changed it', () => {
    expect(mergeThreeWay({ a: 1, b: 1 }, { a: 1, b: 2 }, {})).toEqual({ b: 2 });
  });

  it('should merge the entries of a list by what names them', () => {
    const base = [action('Open', 'play', { clip: 'a' }), action('Close', 'play', { clip: 'b' })];
    const mine = [...base, action('Mine', 'play', { clip: 'c' })];
    const theirs = [action('Open', 'play', { clip: 'z' })];

    expect(mergeThreeWay(base, mine, theirs)).toEqual([
      action('Open', 'play', { clip: 'z' }),
      action('Mine', 'play', { clip: 'c' }),
    ]);
  });

  it('should not mix the settings of two types of action', () => {
    const mine = [action('Open', 'play', { clip: 'mine' })];

    expect(
      mergeThreeWay([action('Open', 'play', { clip: 'a' })], mine, [
        action('Open', 'script', { methodName: 'open' }),
      ]),
    ).toEqual(mine);
  });

  it('should keep a list that has nothing to tell its entries apart when the creator changed it', () => {
    expect(mergeThreeWay([1, 2], [1, 3], [1, 2, 4])).toEqual([1, 3]);
  });
});
