import { describe, expect, it } from 'vitest';

import { contentHash } from '../src/modules/content-hash';

describe('contentHash', () => {
  it('should give the id that @dcl/hashing gives the same content', () => {
    expect(contentHash(new TextEncoder().encode('hello'))).toBe(
      'bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq',
    );
  });

  it('should give the same id as @dcl/hashing to content that is hashed in parts', () => {
    const content = new Uint8Array(600_000).map((_, index) => index % 251);

    expect(contentHash(content)).toBe(
      'bafybeicp64het67shnhxiyl3sg5mylxqop6pnqsqpfecb6pmni2ghoxzom',
    );
  });
});
