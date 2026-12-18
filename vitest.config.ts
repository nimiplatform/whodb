import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'tests/nimi/**/*.test.ts',
      'frontend/src/nimi/**/*.test.ts',
    ],
    clearMocks: true,
    restoreMocks: true,
    mockReset: true,
    isolate: true,
  },
});
