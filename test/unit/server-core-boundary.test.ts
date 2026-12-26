import { readFileSync, readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { describe, expect, expectTypeOf, it } from 'vitest';
import ts from 'typescript';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

const memoryApi = [
  'AgentError',
  'applyPatchHunks',
  'parsePatch',
  'recoverModelStream',
  'generateModelText',
  'SecretValue',
  'AgentModelConfiguration',
  'GenerateModelTextInput'
];

function moduleSpecifiers(file: string, source: string): string[] {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const visit = (node: ts.Node): void => {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isExternalModuleReference(node)
          ? node.expression
          : ts.isCallExpression(node) &&
              (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
            ? node.arguments[0]
            : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
              ? node.argument.literal
              : undefined;
    if (specifier && ts.isStringLiteralLike(specifier)) {
      // Memory uses the SDK's stateless APIs. Namespace, dynamic and re-export edges
      // would bypass the check on the selected operations.
      if (file.startsWith('memory/') && specifier.text === '@myagentroam/agent') {
        const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
        const bindings = clause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings) || clause?.name)
          throw new Error(`${file}: expected named SDK imports`);
        for (const binding of bindings.elements)
          expect(memoryApi, file).toContain((binding.propertyName ?? binding.name).text);
      }
      imports.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(syntax);
  return imports;
}

describe('Server Core workspace boundary', () => {
  it('uses a product-versioned public core without copying authentication primitives', () => {
    const core = JSON.parse(read('packages/server-core/package.json'));
    const server = JSON.parse(read('ee/server/package.json'));
    expect(core.name).toBe('@myagentroam/server-core');
    expect(core.version).toBe(server.version);
    expect(core.dependencies).toMatchObject({
      '@myagentroam/agent': 'workspace:*',
      '@myagentroam/connectors': 'workspace:*'
    });
    expect(server.dependencies[core.name]).toBe('workspace:*');
    expect(core.exports['.']).toBeUndefined();
    expect(core.exports['./auth']).toBeDefined();
    expect(core.exports['./password']).toBeDefined();
    expect(core.exports['./session']).toBeDefined();
    expect(core.exports['./scheduled-run-authorization-channel']).toBeDefined();
    const routes = 'ee/server/src/route/auth-routes.ts';
    expect(moduleSpecifiers(routes, read(routes))).toContain(
      '@myagentroam/server-core/auth-routes'
    );
    expect(read(routes)).not.toMatch(/['"`]\/api\/auth\//u);
    expect(read('Dockerfile')).toContain(
      'COPY packages/server-core/package.json packages/server-core/package.json'
    );
  });

  it('keeps the core source dependency graph within framework, protocol and scoped application dependencies', () => {
    const directory = resolve('packages/server-core/src');
    const collectFiles = (relativeDirectory = ''): string[] =>
      readdirSync(resolve(directory, relativeDirectory), { withFileTypes: true }).flatMap(
        (entry) => {
          const relativePath = relativeDirectory
            ? `${relativeDirectory}/${entry.name}`
            : entry.name;
          if (entry.isDirectory()) return collectFiles(relativePath);
          return entry.isFile() ? [relativePath] : [];
        }
      );
    const files = collectFiles();
    const sourceFiles = files.filter((file) => file.endsWith('.ts'));
    const graph = new Map<string, string[]>();
    const protocolExports = new Set(
      Object.keys(JSON.parse(read('packages/protocol/package.json')).exports).map((path) =>
        path === '.' ? '@myagentroam/protocol' : `@myagentroam/protocol${path.slice(1)}`
      )
    );
    for (const file of sourceFiles) {
      const source = readFileSync(resolve(directory, file), 'utf8');
      const imports = moduleSpecifiers(file, source);
      const dependencies: string[] = [];
      for (const specifier of imports) {
        const target = posix.normalize(posix.join(posix.dirname(file), specifier));
        if (file === 'session-run-contracts.ts')
          expect(target).not.toBe('runner-profile-context.js');
        if (file === 'mysql-schema-support.ts') expect(target).not.toBe('mysql-migrations.js');
        expect(
          specifier.startsWith('node:') ||
            specifier === 'fastify' ||
            specifier === 'mysql2/promise' ||
            specifier === 'ws' ||
            specifier === 'undici' ||
            specifier === 'zod' ||
            specifier === 'nodemailer' ||
            specifier === 'web-push' ||
            (file === 'skill-bundle.ts' && specifier === 'js-yaml') ||
            (file === 'mini-apps/mini-app-icon.ts' && specifier === 'sharp') ||
            specifier === '@fastify/websocket' ||
            (file === 'connector-catalog.ts' && specifier === '@myagentroam/connectors') ||
            (file.startsWith('memory/') && specifier === '@myagentroam/agent') ||
            protocolExports.has(specifier) ||
            (specifier.startsWith('.') &&
              !target.startsWith('../') &&
              (files.includes(target) || files.includes(target.replace(/\.js$/u, '.ts')))),
          `${file}: ${specifier}`
        ).toBe(true);
        if (specifier.startsWith('.')) {
          const sourceTarget = target.replace(/\.js$/u, '.ts');
          if (sourceFiles.includes(sourceTarget)) dependencies.push(sourceTarget);
        }
      }
      graph.set(file, dependencies);
    }
    const complete = new Set<string>();
    const visiting = new Set<string>();
    const cycles: string[] = [];
    const check = (file: string, path: readonly string[]): void => {
      if (visiting.has(file)) {
        cycles.push([...path.slice(path.indexOf(file)), file].join(' -> '));
        return;
      }
      if (complete.has(file)) return;
      visiting.add(file);
      for (const dependency of graph.get(file) ?? []) check(dependency, [...path, file]);
      visiting.delete(file);
      complete.add(file);
    };
    for (const file of sourceFiles) check(file, []);
    expect(cycles, 'Server Core dependency cycles').toEqual([]);
  });

  it('keeps Node access contracts independent from transport and relay implementations', () => {
    const directory = resolve('packages/server-core/src');
    const files = [
      'node-access-contracts.ts',
      'node-request-channel.ts',
      'workbench-relay-service.ts'
    ];
    const program = ts.createProgram(
      files.map((file) => resolve(directory, file)),
      { noLib: true, noResolve: true, types: [] }
    );
    const checker = program.getTypeChecker();
    for (const file of files) {
      const source = program.getSourceFile(resolve(directory, file))!;
      const exports = checker
        .getExportsOfModule(checker.getSymbolAtLocation(source)!)
        .map((symbol) => symbol.name);
      for (const name of ['UserNodeAuthorization', 'NodeRequestAuthorization']) {
        expect(exports.includes(name), `${file}: ${name}`).toBe(
          file === 'node-access-contracts.ts'
        );
      }
      if (file !== 'node-access-contracts.ts')
        expect(moduleSpecifiers(file, source.text)).toContain('./node-access-contracts.js');
    }
  });

  it('does not expose Node access policy through MySQL storage', () => {
    expectTypeOf<
      Extract<
        keyof MysqlServerDatabase,
        'setNodeAccessResolver' | 'setNodeRequestAccessResolver' | 'userCanRequestNode'
      >
    >().toBeNever();
  });

  it('keeps Server domains independent of composition and entry points for every import form', () => {
    const directory = resolve('ee/server/src');
    const collectFiles = (relativeDirectory = ''): string[] =>
      readdirSync(resolve(directory, relativeDirectory), { withFileTypes: true }).flatMap(
        (entry) => {
          const path = posix.join(relativeDirectory, entry.name);
          return entry.isDirectory() ? collectFiles(path) : entry.isFile() ? [path] : [];
        }
      );
    for (const file of collectFiles().filter((path) => path.endsWith('.ts'))) {
      for (const specifier of moduleSpecifiers(
        file,
        readFileSync(resolve(directory, file), 'utf8')
      )) {
        const target = specifier.startsWith('.')
          ? posix.normalize(posix.join(posix.dirname(file), specifier))
          : specifier;
        expect(target, `${file}: ${specifier}`).not.toMatch(
          /^(?:@myagentroam\/server(?:\/|$)|(?:\.\.\/)+mar-server\/)/u
        );
        if (file !== 'app.ts' && !file.startsWith('composition/'))
          expect(target, `${file}: ${specifier}`).not.toMatch(/^(?:app\.js|composition\/)/u);
      }
    }
    for (const statement of [
      "import type { A } from '../app.js';",
      "type B = import('../app.js').B;",
      "void import('../app.js');",
      "export { C } from '../app.js';",
      "import D = require('../app.js');",
      'void import(`../app.js`);',
      "require('../app.js');"
    ])
      expect(moduleSpecifiers('example.ts', statement), statement).toEqual(['../app.js']);
  });
});
