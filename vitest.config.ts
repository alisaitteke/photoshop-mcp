import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Without this, tests write a made-up Photoshop version into the ~/.photoshop-mcp of whoever runs them.
    env: { PHOTOSHOP_MCP_HOME: join(tmpdir(), `photoshop-mcp-tests-${process.pid}`) },
  },
});
