// The entry is the Cua SDK's fixed ESM file. Its platform native package is a
// sibling under the same `node_modules`, so the layout must stay intact.
const CUADRIVER_ENTRY = 'node_modules/@trycua/cua-driver/dist/index.js';

export const computerRuntimeTargets = [
  { platform: 'win32', architecture: 'x64', entry: CUADRIVER_ENTRY },
  { platform: 'win32', architecture: 'arm64', entry: CUADRIVER_ENTRY },
  { platform: 'darwin', architecture: 'x64', entry: CUADRIVER_ENTRY },
  { platform: 'darwin', architecture: 'arm64', entry: CUADRIVER_ENTRY },
  { platform: 'linux', architecture: 'x64', entry: CUADRIVER_ENTRY },
  { platform: 'linux', architecture: 'arm64', entry: CUADRIVER_ENTRY }
].map((target) => ({
  ...target,
  id: `${target.platform}-${target.architecture}`,
  name: `@myagentroam/computer-runtime-${target.platform}-${target.architecture}`,
  path: `packages/computer-runtime-${target.platform}-${target.architecture}`
}));

export const computerRuntimeNames = computerRuntimeTargets.map(({ name }) => name);
export const computerRuntimePaths = computerRuntimeTargets.map(({ path }) => path);

// Runtime artifacts are published for all targets. Native Cua behavior has
// currently been validated only on win32-x64 and linux-x64; the other targets
// carry integrity-checked artifacts but no native behavior claim.
export const publishedComputerRuntimeTargets = computerRuntimeTargets;

export function computerRuntimeTarget(platform, architecture) {
  return computerRuntimeTargets.find(
    (target) => target.platform === platform && target.architecture === architecture
  );
}
