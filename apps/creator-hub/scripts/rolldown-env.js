// Import before 'vite', 'vitest' or 'oxlint': oxlint shares Rolldown's allocator.
// Rolldown's allocator requests transparent huge pages; under memory pressure each fault compacts memory and stalls builds.
// MIMALLOC_ALLOW_THP=0 stops that. The allocator reads it at binding load, before any config file runs.
if (process.platform === 'linux') process.env.MIMALLOC_ALLOW_THP ??= '0';
