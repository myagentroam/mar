import { execFileSync } from 'node:child_process';
import { readFile, lstat } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createRunnerCommands } from './test-runner-commands.mjs';

const testPattern = /\.(?:test|spec|cases)\.[cm]?[jt]sx?$/u;
const slash = (path) => path.replaceAll('\\', '/');
const normalize = (value) => value.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, ' ');

// Parse declarations only; never import test modules or runner configuration.
export function parseCases(text, path, fixtures = new Set()) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const names = new Map([...fixtures].map((name) => [name, 'test']));
  const bindingsBySource = [];
  const extensions = [];
  const imports = [];
  const runtimeImports = [];
  let runner = fixtures.size ? 'playwright' : 'unknown';
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const onlyTypes =
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.length > 0 &&
        statement.exportClause.elements.every((item) => item.isTypeOnly);
      if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
        imports.push(statement.moduleSpecifier.text);
        if (!statement.isTypeOnly && !onlyTypes)
          runtimeImports.push(statement.moduleSpecifier.text);
      }
      continue;
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const specifier = statement.moduleSpecifier.text;
    imports.push(specifier);
    if (statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (
      !statement.importClause?.name &&
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every((item) => item.isTypeOnly)
    )
      continue;
    runtimeImports.push(specifier);
    if (specifier === 'node:test') runner = 'node';
    if (specifier === 'vitest') runner = 'vitest';
    if (specifier === '@playwright/test') runner = 'playwright';
    const clause = statement.importClause;
    if (clause?.name && specifier === 'node:test') names.set(clause.name.text, 'test');
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const binding of clause.namedBindings.elements) {
        if (binding.isTypeOnly) continue;
        const original = (binding.propertyName ?? binding.name).text;
        if (specifier.startsWith('.'))
          bindingsBySource.push({ specifier, original, name: binding.name.text });
        if (['test', 'it', 'describe', 'suite'].includes(original))
          names.set(binding.name.text, original);
      }
    }
  }
  const comments = new Set();
  function collectComments(node) {
    for (const range of ts.getLeadingCommentRanges(text, node.pos) ?? [])
      comments.add(text.slice(range.pos, range.end));
    ts.forEachChild(node, collectComments);
  }
  collectComments(source);
  const metadata = [...comments].join('\n');
  const contracts = [...metadata.matchAll(/(?:\/\/|\*)\s*@test-contract\s+([^\r\n]+)/gu)].map((m) =>
    m[1].trim()
  );
  const covers = [...metadata.matchAll(/(?:\/\/|\*)\s*@test-covers\s+([^\s*]+)/gu)].map(
    (m) => m[1]
  );
  const arrays = {};
  for (const statement of source.statements)
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.initializer &&
          ts.isArrayLiteralExpression(declaration.initializer)
        )
          arrays[declaration.name.text] = declaration.initializer.elements
            .filter(ts.isStringLiteral)
            .map((item) => item.text);
      }
    }
  const cases = [];
  function callInfo(expression) {
    if (ts.isIdentifier(expression)) return { name: expression.text, modifiers: [] };
    if (ts.isPropertyAccessExpression(expression)) {
      const info = callInfo(expression.expression);
      return info && { ...info, modifiers: [...info.modifiers, expression.name.text] };
    }
    if (ts.isCallExpression(expression) || ts.isTaggedTemplateExpression(expression)) {
      const info = callInfo(
        ts.isCallExpression(expression) ? expression.expression : expression.tag
      );
      return info && { ...info, modifiers: [...info.modifiers, 'dynamic'] };
    }
    return null;
  }
  function isSkipCall(node, context) {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
    const { expression, name } = node.expression;
    if (name.text !== 'skip' || !ts.isIdentifier(expression)) return false;
    return runner === 'playwright'
      ? names.get(expression.text) === 'test'
      : expression.text === context;
  }
  function skipPolicy(call) {
    if (!isSkipCall(call)) return;
    const [first, second] = call.arguments;
    if (!first || first.kind === ts.SyntaxKind.TrueKeyword) return 'skip';
    if (first.kind === ts.SyntaxKind.FalseKeyword) return;
    // A title and callback register a single skipped test, not a suite modifier.
    if (
      !second ||
      ts.isStringLiteralLike(second) ||
      ts.isArrowFunction(first) ||
      ts.isFunctionExpression(first)
    )
      return 'conditional';
  }
  function hasRuntimeSkip(callback) {
    if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return false;
    const param = callback.parameters[0]?.name;
    const context = param && ts.isIdentifier(param) ? param.text : undefined;
    if (runner !== 'playwright' && !(runner === 'node' && context)) return false;
    function scan(node) {
      if (isSkipCall(node, context)) {
        return runner === 'node' || node.arguments[0]?.kind !== ts.SyntaxKind.FalseKeyword;
      }
      return ts.forEachChild(node, scan);
    }
    return scan(callback.body);
  }
  function visit(node, suites = [], inherited = []) {
    // Apply suite modifiers after visiting the local fixtures, including earlier cases.
    if (runner === 'playwright' && (ts.isSourceFile(node) || ts.isBlock(node))) {
      const start = cases.length;
      let policy;
      for (const statement of node.statements) {
        if (ts.isExpressionStatement(statement)) {
          const modifier = skipPolicy(statement.expression);
          if (modifier) {
            if (policy !== 'skip') policy = modifier;
            continue;
          }
        }
        visit(statement, suites, inherited);
      }
      if (policy)
        for (const item of cases.slice(start)) {
          if (policy === 'skip') item.status = 'skip';
          else if (item.status !== 'skip') item.conditional = true;
        }
      return;
    }
    if (
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isIfStatement(node)
    ) {
      ts.forEachChild(node, (child) => visit(child, suites, [...inherited, 'dynamic']));
      return;
    }
    if (
      runner === 'playwright' &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const info = callInfo(node.initializer.expression);
      if (info && names.get(info.name) === 'test' && info.modifiers.join('.') === 'extend') {
        names.set(node.name.text, 'test');
        if (
          ts.isVariableStatement(node.parent.parent) &&
          node.parent.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        )
          extensions.push(node.name.text);
      }
    }
    if (ts.isCallExpression(node)) {
      const info = callInfo(node.expression);
      const rootKind =
        info &&
        (names.get(info.name) ??
          (['test', 'it', 'describe', 'suite'].includes(info.name) ? info.name : undefined));
      const kind = rootKind && info.modifiers.includes('describe') ? 'describe' : rootKind;
      if (
        kind &&
        info.modifiers.every((m) =>
          [
            'describe',
            'skip',
            'only',
            'todo',
            'each',
            'for',
            'concurrent',
            'sequential',
            'serial',
            'parallel',
            'fails',
            'skipIf',
            'runIf',
            'dynamic'
          ].includes(m)
        )
      ) {
        const first = node.arguments[0];
        const literal =
          first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
        if (
          !literal &&
          !node.arguments.some(
            (argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)
          )
        )
          return;
        const title = literal ? first.text : '<dynamic title>';
        const flags = [...inherited, ...info.modifiers];
        const options = node.arguments[1];
        if (runner === 'node' && options && ts.isObjectLiteralExpression(options)) {
          for (const property of options.properties) {
            if (!ts.isPropertyAssignment(property)) continue;
            const key = property.name.getText(source);
            if (key !== 'skip' && key !== 'todo') continue;
            const value = property.initializer;
            if (value.kind === ts.SyntaxKind.FalseKeyword) continue;
            flags.push(
              value.kind === ts.SyntaxKind.TrueKeyword || ts.isStringLiteral(value) ? key : 'skipIf'
            );
          }
        }
        const position = source.getLineAndCharacterOfPosition(node.getStart(source));
        if (kind === 'describe' || kind === 'suite') {
          for (const argument of node.arguments) {
            if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))
              visit(argument.body, [...suites, title], flags);
          }
          return;
        }
        if (!info.modifiers.includes('each') || info.modifiers.includes('dynamic')) {
          const conditional =
            flags.some((m) => ['runIf', 'skipIf'].includes(m)) ||
            node.arguments.some(hasRuntimeSkip);
          cases.push({
            ...(conditional ? { conditional: true } : {}),
            ...([...suites, title].some((name) => name.includes(' > '))
              ? { runnerTitle: [...suites, title].join(' ') }
              : {}),
            title: [...suites, title].join(' > '),
            line: position.line + 1,
            column: position.character + 1,
            status: flags.includes('skip')
              ? 'skip'
              : flags.includes('todo')
                ? 'todo'
                : flags.includes('only')
                  ? 'only'
                  : 'declared',
            dynamic:
              !literal ||
              flags.some((m) => ['each', 'for', 'dynamic', 'skipIf', 'runIf'].includes(m)) ||
              suites.includes('<dynamic title>')
          });
          return;
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, suites, inherited));
  }
  visit(source);
  return {
    bindingsBySource,
    extensions,
    cases,
    imports,
    runtimeImports,
    contracts,
    covers,
    arrays,
    runner,
    parseErrors: source.parseDiagnostics.map((d) =>
      ts.flattenDiagnosticMessageText(d.messageText, ' ')
    )
  };
}

export async function discoverTests(root, { platform = process.platform } = {}) {
  root = resolve(root);
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 }
  )
    .toString()
    .split('\0');
  const excluded =
    /(?:^|\/)(?:node_modules|dist|build|coverage|\.git|\.worktrees|runs|fixtures|__fixtures__)(?:\/|$)/u;
  const files = [...new Set(listed)]
    .filter((p) => p && /\.(?:[cm]?[jt]s|tsx|jsx)$/u.test(p) && !excluded.test(p))
    .sort();
  const available = new Set(files);
  const packages = new Map();
  const scripts = new Map();
  for (const path of listed.filter((p) => /(?:^|\/)package\.json$/u.test(p) && !excluded.test(p))) {
    try {
      const pkg = JSON.parse(await readFile(resolve(root, path), 'utf8'));
      scripts.set(slash(dirname(path)), pkg.scripts ?? {});
      if (pkg.name) packages.set(pkg.name, dirname(path));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const records = new Map();
  const assets = [];
  const diagnostics = [];
  function localImport(path, specifier) {
    if (!specifier.startsWith('.')) {
      const name = [...packages.keys()].find(
        (name) => specifier === name || specifier.startsWith(name + '/')
      );
      return name ? packages.get(name) : null;
    }
    const base = slash(relative(root, resolve(root, dirname(path), specifier.split('?')[0])));
    if (base.startsWith('../')) return null;
    const stem = base.replace(/\.[cm]?js$/u, '');
    const mappedExtension = base.endsWith('.mjs') ? '.mts' : base.endsWith('.cjs') ? '.cts' : '.ts';
    return (
      [
        base,
        stem + mappedExtension,
        stem + '.ts',
        stem + '.mts',
        stem + '.tsx',
        base + '.ts',
        base + '.mjs',
        base + '/index.ts'
      ].find((p) => available.has(p)) ?? base
    );
  }
  for (const path of files) {
    let stat;
    try {
      stat = await lstat(resolve(root, path));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isFile()) continue;
    const parsed = parseCases(await readFile(resolve(root, path), 'utf8'), path);
    records.set(path, {
      ...parsed,
      dependencies: parsed.imports.map((p) => localImport(path, p)).filter(Boolean),
      runtimeDependencies: parsed.runtimeImports.map((p) => localImport(path, p)).filter(Boolean)
    });
  }
  // Only resolve exported Playwright fixtures along actual value imports.
  for (const [path, record] of records) {
    if (!testPattern.test(path)) continue;
    const fixtures = new Set(
      record.bindingsBySource
        .filter(({ specifier, original }) =>
          records.get(localImport(path, specifier))?.extensions.includes(original)
        )
        .map((b) => b.name)
    );
    if (fixtures.size)
      Object.assign(
        record,
        parseCases(await readFile(resolve(root, path), 'utf8'), path, fixtures)
      );
  }
  const reverse = new Map();
  for (const [path, record] of records)
    for (const dependency of record.runtimeDependencies) {
      if (!reverse.has(dependency)) reverse.set(dependency, []);
      reverse.get(dependency).push(path);
    }
  function entrypoints(path) {
    if (!path.includes('.cases.')) return [path];
    const seen = new Set([path]);
    const queue = [path];
    const found = [];
    while (queue.length)
      for (const importer of reverse.get(queue.shift()) ?? []) {
        if (seen.has(importer)) continue;
        seen.add(importer);
        if (/\.spec\./u.test(importer)) found.push(importer);
        else queue.push(importer);
      }
    return found.sort();
  }
  const runnerCommands = createRunnerCommands({
    available,
    scripts,
    platform,
    integrationFiles: records.get('scripts/test-e2e-policy.mjs')?.arrays.integrationTestFiles ?? []
  });
  const aggregates = new Set(
    [...records.keys()].filter((p) => p.includes('.cases.')).flatMap(entrypoints)
  );
  for (const [path, record] of records) {
    const standalone = /(?:^|\/)test\/(?:live|manual)\//u.test(path) && !path.includes('/support/');
    if (
      !testPattern.test(path) &&
      !standalone &&
      !/^mar-agent\/test\/performance\/.*\.memory\.ts$/u.test(path)
    )
      continue;
    if (aggregates.has(path) && !record.cases.length && !record.parseErrors.length) continue;
    const entries = entrypoints(path);
    if (record.parseErrors.length || !record.cases.length || !entries.length)
      diagnostics.push({
        path,
        reason: record.parseErrors.length
          ? 'parse-error'
          : !record.cases.length
            ? 'no-static-cases'
            : 'missing-aggregate-entrypoint'
      });
    const cases = record.cases.length
      ? record.cases
      : [
          {
            title: '<runner discovery required>',
            line: 1,
            column: 1,
            status: 'unknown',
            dynamic: true
          }
        ];
    // Splitting fixtures must not sever the path back to the implementation.
    const viaSupport = new Set();
    for (const dep of record.dependencies) {
      if (!dep.includes('/support/')) continue;
      for (const target of records.get(dep)?.dependencies ?? []) {
        if (/(?:^|\/)src\//u.test(target) && !record.dependencies.includes(target))
          viaSupport.add(target);
      }
    }
    const titles = new Set();
    const ambiguous = new Set();
    for (const item of cases) {
      if (titles.has(item.title)) ambiguous.add(item.title);
      titles.add(item.title);
    }
    const occurrences = new Map();
    for (const item of cases) {
      const occurrence = (occurrences.get(item.title) ?? 0) + 1;
      occurrences.set(item.title, occurrence);
      if (occurrence > 1 && !item.dynamic)
        diagnostics.push({ path, reason: 'duplicate-static-title', title: item.title });
      assets.push({
        id: path + '::' + item.title + (occurrence > 1 ? '::occurrence-' + occurrence : ''),
        source: path,
        ...item,
        runner: record.runner,
        type: standalone
          ? 'live/manual'
          : path.includes('/e2e/')
            ? 'e2e-candidate'
            : 'unit-candidate',
        contract: record.contracts.join(' '),
        ...(record.covers.length ? { covers: record.covers } : {}),
        ...(viaSupport.size ? { viaSupport: [...viaSupport] } : {}),
        implementationPaths: [path, ...record.dependencies, ...record.covers],
        entrypoints: entries,
        discovery: 'static-candidate',
        requiresRunnerConfirmation: true,
        commands: standalone
          ? []
          : runnerCommands(
              path,
              record.runner,
              entries,
              ambiguous.has(item.title) ? { ...item, dynamic: true } : item
            )
      });
    }
  }
  return {
    version: 2,
    mode: 'source-discovery',
    assets,
    diagnostics,
    sourceFileCount: records.size
  };
}

// Rank once for both CLIs. Preserve object identity for dependency inference.
export function selectTests(index, { paths = [], query = [], ids = [] } = {}) {
  paths = paths.map((path) => slash(path).replace(/^\.\//u, '').replace(/\/$/u, ''));
  const exact = new Set(ids.map((id) => id.trim()).filter(Boolean));
  const unmatched = new Set(exact);
  if (unmatched.size) for (const asset of index.assets) unmatched.delete(asset.id);
  const fragments = [...unmatched].map((id) => normalize(id).trim()).filter(Boolean);
  const terms = query
    .map((q) => normalize(q).split(' ').filter(Boolean))
    .filter((words) => words.length);
  const groups = new Map(
    [
      'identity',
      'identity-fragment',
      'keyword',
      'source',
      'aggregate',
      'explicit',
      'direct',
      'support',
      'directory',
      'package'
    ].map((key) => [key, new Map()])
  );
  const reasons = new Map();
  if (!paths.length && !query.length && !ids.length) return { assets: index.assets, reasons };
  function reason(a) {
    if (exact.has(a.id)) return 'identity';
    if (fragments.length && fragments.some((f) => normalize(a.id).includes(f)))
      return 'identity-fragment';
    if (terms.length) {
      const text = normalize([a.source, a.title, a.contract, ...a.implementationPaths].join(' '));
      if (terms.some((words) => words.every((w) => text.includes(w)))) return 'keyword';
    }
    if (paths.includes(a.source)) return 'source';
    if (paths.some((p) => a.entrypoints?.includes(p))) return 'aggregate';
    if (paths.some((p) => a.covers?.includes(p))) return 'explicit';
    if (paths.some((p) => a.implementationPaths.includes(p))) return 'direct';
    if (paths.some((p) => a.viaSupport?.includes(p))) return 'support';
    if (paths.some((p) => a.implementationPaths.some((q) => q.startsWith(p + '/'))))
      return 'directory';
    if (paths.some((p) => a.implementationPaths.some((q) => p.startsWith(q + '/'))))
      return 'package';
  }
  for (const a of index.assets) {
    const key = reason(a);
    if (!key) continue;
    reasons.set(a, key);
    const files = groups.get(key);
    if (!files.has(a.source)) files.set(a.source, []);
    files.get(a.source).push(a);
  }
  const assets = [];
  for (const files of groups.values()) {
    for (const list of files.values()) assets.push(list[0]);
    for (const list of files.values()) assets.push(...list.slice(1));
  }
  return { assets, reasons };
}
export function searchTests(index, options) {
  return selectTests(index, options).assets;
}

export function describeCommand(command) {
  return [
    command.kind +
      ' ' +
      (command.scope ?? 'file') +
      ' cwd=' +
      command.cwd +
      ': ' +
      JSON.stringify([command.command, ...command.args]),
    command.prepare?.length ? 'prepare: ' + command.prepare.join(' && ') : '',
    command.requires
  ]
    .filter(Boolean)
    .join('; ');
}
async function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const options = { paths: [], query: [] };
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (
      ['--path', '--query'].includes(args[i]) &&
      args[i + 1] &&
      !args[i + 1].startsWith('--')
    )
      options[args[i] === '--path' ? 'paths' : 'query'].push(args[++i]);
    else throw new Error('Unknown or incomplete option: ' + args[i]);
  }
  const index = await discoverTests(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  const selection = selectTests(index, options);
  const assets = selection.assets.map((a) => ({
    ...a,
    matchReason: selection.reasons.get(a) ?? 'all'
  }));
  if (json) console.log(JSON.stringify({ ...index, assets }, null, 2));
  else {
    console.log(
      'Static candidates: ' + assets.length + '; runner confirmation required. No tests executed.'
    );
    for (const asset of assets.slice(0, 30)) {
      console.log(
        asset.source +
          ':' +
          asset.line +
          ' [' +
          asset.runner +
          '/' +
          asset.status +
          (asset.conditional ? '/conditional' : '') +
          (asset.dynamic ? '/dynamic' : '') +
          ' ' +
          asset.matchReason +
          '] ' +
          asset.title +
          '\n  entries: ' +
          (asset.entrypoints.join(', ') || 'unresolved')
      );
      for (const command of asset.commands) console.log('  ' + describeCommand(command));
    }
    if (assets.length > 30)
      console.log('More matches omitted; narrow --path/--query or use --json.');
    if (index.diagnostics.length)
      console.log(index.diagnostics.length + ' unresolved files; inspect diagnostics with --json.');
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
