import { defineConfig } from 'vitest/config';

// The tests start real servers and a proxy on this machine. Five seconds is not always enough when it is busy.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 20_000, hookTimeout: 20_000 } });
