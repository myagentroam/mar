// Only the Chat package entry selects full Chromium. Keep the upstream singleton
// untouched: the CLI and project dependencies must retain their own defaults.
const playwright = require('../.mar-playwright');
const { chromium } = playwright;

function launchOptions(options) {
  if (options?.channel !== undefined || options?.executablePath !== undefined) return options;
  return { ...options, channel: 'chromium' };
}

const browser = Object.assign(Object.create(chromium), {
  launch(options) {
    return chromium.launch(launchOptions(options));
  },
  launchPersistentContext(userDataDir, options) {
    return chromium.launchPersistentContext(userDataDir, launchOptions(options));
  }
});

module.exports = new Proxy(playwright, {
  get(target, key) {
    return key === 'chromium' ? browser : Reflect.get(target, key);
  }
});
