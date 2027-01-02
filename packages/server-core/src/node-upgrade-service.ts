import { DEFAULT_NODE_UPGRADE_REGISTRY } from '@myagentroam/protocol';
export { NodeUpgradeRegistry } from './node-upgrade-registry.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compareStableVersions } from './node-version.js';

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const execFileAsync = promisify(execFile);
type PackageVersionsLookup = (
  specifier: string,
  registry: string
) => Promise<readonly string[] | undefined>;

export type NodeUpgradeAvailability =
  | { readonly state: 'AVAILABLE'; readonly targetVersion: string; readonly npmRegistry?: string }
  | {
      readonly state: 'CURRENT' | 'VERSION_INVALID' | 'NODE_UNSUPPORTED' | 'PACKAGE_UNAVAILABLE';
      readonly targetVersion: string;
    };

export class NodeUpgradeService {
  private registry = DEFAULT_NODE_UPGRADE_REGISTRY;
  private lookup: undefined | { expiresAt: number; result: Promise<string | undefined> };

  setRegistry(registry: string): void {
    this.registry = registry;
    this.lookup = undefined;
  }

  constructor(
    readonly serverVersion: string,
    private readonly lookupPackageVersions: PackageVersionsLookup = lookupNpmPackageVersions,
    private readonly now: () => number = Date.now
  ) {}

  async availability(
    nodeVersion: string,
    supervisedUpgrade = false,
    includeRegistry = false
  ): Promise<NodeUpgradeAvailability> {
    if (!STABLE_VERSION.test(nodeVersion))
      return { state: 'VERSION_INVALID', targetVersion: nodeVersion };
    const registry = this.registry;
    const targetVersion = await this.selectedPublishedVersion();
    if (targetVersion === undefined || compareStableVersions(targetVersion, '0.17.0')! < 0)
      return { state: 'PACKAGE_UNAVAILABLE', targetVersion: nodeVersion };
    const targetComparison = compareStableVersions(nodeVersion, targetVersion);
    if (targetComparison === undefined) return { state: 'VERSION_INVALID', targetVersion };
    if (targetComparison >= 0) return { state: 'CURRENT', targetVersion };
    if (!supervisedUpgrade) return { state: 'NODE_UNSUPPORTED', targetVersion };
    return {
      state: 'AVAILABLE',
      targetVersion,
      ...(includeRegistry ? { npmRegistry: registry } : {})
    };
  }

  private selectedPublishedVersion(): Promise<string | undefined> {
    if (!STABLE_VERSION.test(this.serverVersion)) return Promise.resolve(undefined);
    if (this.lookup && this.lookup.expiresAt > this.now()) return this.lookup.result;
    // Late lookups only update their own generation, never a replacement registry's cache.
    const result = this.lookupPackageVersions('@myagentroam/node', this.registry)
      .then((versions) => {
        let selected: string | undefined;
        for (const version of versions ?? []) {
          const comparison = compareStableVersions(version, this.serverVersion);
          if (comparison === undefined || comparison > 0) continue;
          if (selected === undefined || compareStableVersions(version, selected)! > 0)
            selected = version;
        }
        return selected;
      })
      .catch(() => undefined)
      .then((version) => {
        if (this.lookup?.result === result)
          this.lookup.expiresAt = this.now() + (version === undefined ? 30_000 : 300_000);
        return version;
      });
    this.lookup = { expiresAt: Infinity, result };
    return result;
  }
}

async function lookupNpmPackageVersions(
  specifier: string,
  registry: string
): Promise<readonly string[] | undefined> {
  const invocation = npmViewInvocation(specifier);
  const { stdout } = await execFileAsync(invocation.command, invocation.args, {
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !/^npm_config_(?:@myagentroam:)?registry$/iu.test(key)
        )
      ),
      npm_config_registry: registry,
      'npm_config_@myagentroam:registry': registry
    },
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 64 * 1024,
    windowsHide: true
  });
  const versions: unknown = JSON.parse(stdout);
  return Array.isArray(versions) && versions.every((version) => typeof version === 'string')
    ? versions
    : undefined;
}

export function npmViewInvocation(
  specifier: string,
  platform = process.platform,
  comspec = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe'
): { readonly command: string; readonly args: readonly string[] } {
  if (!/^@myagentroam\/node(?:@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))?$/u.test(specifier))
    throw new Error('NODE_UPGRADE_VERSION_INVALID');
  const args = ['view', specifier, 'versions', '--json'];
  return platform === 'win32'
    ? { command: comspec, args: ['/d', '/s', '/c', `npm.cmd ${args.join(' ')}`] }
    : { command: 'npm', args };
}
