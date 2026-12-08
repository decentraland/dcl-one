import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

vi.mock('#preload', async () => {
  const actual = await import('../../preload/src/index.ts');

  const deepMockObject = (obj: Record<string, any>) => {
    const result: Record<string, any> = {};

    for (const key in obj) {
      const value = obj[key];
      if (typeof value === 'function') {
        result[key] = vi.fn();
      } else if (value && typeof value === 'object') {
        result[key] = deepMockObject(value);
      } else {
        result[key] = value;
      }
    }

    return result;
  };

  return deepMockObject(actual);
});

afterEach(() => {
  // Vitest runs without globals, so testing-library does not auto-clean up; cleanup is explicit.
  cleanup();
  vi.clearAllMocks();
});
