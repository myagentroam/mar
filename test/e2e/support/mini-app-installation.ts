import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { registerWebStaticRoutes } from '../../../packages/server-core/src/web-static-routes.js';
import { registerMiniAppInstallation } from '../../../packages/server-core/src/mini-apps/mini-app-installation.js';
/** Serve the built Console through production routing. Only account state and
 * current release selection are simulated for the browser-device matrix. */
export async function startMiniAppInstallation() {
  const requireServer = createRequire(resolve('packages/server-core/package.json'));
  const server = requireServer('fastify')();
  const releases = new Map<string, { name: string; color: string }>();
  registerMiniAppInstallation(
    server,
    async (id) => {
      const release = releases.get(id);
      if (!release) return;
      return {
        name: release.name,
        locales: undefined,
        shortName: 'App ' + id.slice(0, 6),
        themeColor: '#123456',
        backgroundColor: '#ffffff',
        icon: 'icon.svg',
        bytes: Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${release.color}"/></svg>`
        )
      };
    },
    resolve('mar-web-console/dist')
  );
  registerWebStaticRoutes(server, resolve('mar-web-console/dist'));
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  return { origin, releases, close: () => server.close() };
}
