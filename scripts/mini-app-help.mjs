/** Compare public controls with both the catalog and runnable examples, not private imports. */
export function checkMiniAppDocs(registry, page) {
  const definition = registry.match(/const components\s*=\s*\{([^}]+)\}/u)?.[1];
  if (!definition) return ['Missing mar:ui registration'];
  const registered = [...definition.matchAll(/\bMar\w+/gu)].map((m) => m[0]);
  for (const match of registry.matchAll(/app\.directive\(['"]([^'"]+)['"]/gu))
    registered.push('v-' + match[1]);
  const errors = [];
  const names = (text) => Array.from(text.matchAll(/`(Mar\w+|v-mar-[\w-]+)`/gu), (m) => m[1]);
  function compare(section, actual) {
    for (const name of registered)
      if (!actual.includes(name)) errors.push(`${section}: missing ${name}`);
    for (const name of new Set(actual))
      if (!registered.includes(name)) errors.push(`${section}: unregistered ${name}`);
  }
  function exampleNames(file, block) {
    const used = new Set();
    for (const [, html] of block.matchAll(/```html\n([\s\S]*?)```/gu)) {
      for (const [, tag, directive] of html.matchAll(/<(mar-[\w-]+)|\s(v-mar-[\w-]+)/gu)) {
        const name = directive ?? tag.replace(/(?:^|-)([a-z])/gu, (_, c) => c.toUpperCase());
        if (!registered.includes(name)) errors.push(file + ': unregistered example ' + name);
        used.add(name);
      }
    }
    return used;
  }
  const [catalog, ...chapters] = page.split(/^## /mu);
  exampleNames('ui.md', catalog);
  const index = new Map();
  for (const line of catalog.split('\n')) {
    const target = line.match(/^[-*] \[.+?\]\(#([\w-]+)\)/u)?.[1];
    if (!target) continue;
    for (const name of names(line)) {
      if (index.has(name)) errors.push('ui.md: duplicate entry for ' + name);
      index.set(name, target);
    }
  }
  compare('ui.md', [...index.keys()]);
  const covered = [];
  for (const chapter of chapters) {
    const section = chapter.split('\n', 1)[0].match(/\{#([\w-]+)\}$/u)?.[1];
    const file = 'ui.md#' + (section ?? 'syntax');
    for (const block of chapter.split(/^### /mu)) {
      const rows = names(
        block
          .split('\n')
          .filter((line) => line.startsWith('|'))
          .map((line) => line.split('|')[1])
          .join('\n')
      );
      const used = exampleNames(file, block);
      for (const name of rows) {
        if (!section || index.get(name) !== section)
          errors.push(`ui.md: ${name} should link to ${file}`);
        if (!used.has(name)) errors.push(`${file}: missing example for ${name}`);
        if (covered.includes(name)) errors.push(`${file}: duplicate contract for ${name}`);
        covered.push(name);
      }
    }
  }
  compare('UI contracts', covered);
  return errors;
}
