import { rm } from 'node:fs/promises';
import { afterEach } from 'vitest';
import { NodeConnector } from '../../../src/connector.js';

export const rewindFixtures: { root: string; connector: NodeConnector }[] = [];
afterEach(async () => {
  for (const { root, connector } of rewindFixtures.splice(0)) {
    await connector.stop();
    await rm(root, { recursive: true, force: true });
  }
});
