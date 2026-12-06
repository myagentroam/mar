import { describe, expect, it } from 'vitest';
import { navigationLanguages, navigationSymbolLineMatcher } from '@myagentroam/code-navigation';
import {
  navigationResolutionDefinitions,
  pathSpecifierResolver
} from '../../src/service/code-navigation/navigation-resolution-registry.js';
import { parseTag } from '../../src/service/code-navigation/ctags-query.js';
import {
  manifestEntry,
  sourceDelta
} from '../../src/service/code-navigation/ctags-index-storage.js';
import { targetPreview } from '../../src/service/code-navigation/navigation-target-validator.js';

describe('Node navigation resolution registry', () => {
  it('keeps each resolution definition paired with one public syntax language and resolver', () => {
    const definitions = navigationResolutionDefinitions();
    const syntaxLanguageIds = new Set(navigationLanguages().map((language) => language.id));

    expect(new Set(definitions.map((definition) => definition.languageId)).size).toBe(
      definitions.length
    );
    expect(new Set(definitions.map((definition) => definition.resolver.id)).size).toBe(
      definitions.length
    );
    expect(definitions.every((definition) => syntaxLanguageIds.has(definition.languageId))).toBe(
      true
    );
    expect(new Set(definitions.map((definition) => definition.languageId))).toEqual(
      syntaxLanguageIds
    );
  });

  it('selects the resolver from the Node-reparsed language definition', () => {
    expect(pathSpecifierResolver('ecmascript', './module.js')?.id).toBe(
      'ecmascript.path-specifier'
    );
    expect(pathSpecifierResolver('go', 'example.test/project/internal/feature')?.id).toBe(
      'go.path-specifier'
    );
    expect(pathSpecifierResolver('python', '.sibling')?.id).toBe('python.path-specifier');
    expect(pathSpecifierResolver('csharp', 'Company.Project.Models')?.id).toBe(
      'csharp.path-specifier'
    );
    expect(pathSpecifierResolver('markdown', '../guide.md')?.id).toBe('markdown.path-specifier');
    expect(pathSpecifierResolver('css', './theme.css')?.id).toBe('css.path-specifier');
    expect(pathSpecifierResolver('scss', 'palette')?.id).toBe('scss.path-specifier');
    expect(pathSpecifierResolver('vue', '../assets/logo.svg')?.id).toBe('vue.path-specifier');
    expect(pathSpecifierResolver('objective-c', 'hal/ZOSHalMisc.h')?.id).toBe(
      'objective-c.path-specifier'
    );
  });

  it('prefers the longest trailing path for unresolved ECMAScript aliases', () => {
    const resolver = pathSpecifierResolver('ecmascript', '@/features/account/Profile');
    expect(resolver).toBeDefined();
    const rank = resolver!.candidateRanking!('src/view/current.ts', '@/features/account/Profile')!;
    expect(rank('src/features/account/Profile.ts')).toBeDefined();
    expect(rank('src/legacy/Profile.ts')).toBeDefined();
    expect(rank('src/features/account/Profile.ts')).toBeLessThan(rank('src/legacy/Profile.ts')!);
  });

  it('applies alias suffix fallback only to path-based stylesheet languages', () => {
    const resolver = pathSpecifierResolver('scss', '@/styles/palette');
    expect(resolver).toBeDefined();
    const rank = resolver!.candidateRanking!('components/App.vue', '@/styles/palette')!;
    expect(rank('styles/_palette.scss')).toBeDefined();
    expect(rank('styles/_palette.scss')).toBeLessThan(rank('legacy/_palette.scss')!);
    expect(pathSpecifierResolver('python', '@/package/module')).toBeUndefined();
    expect(pathSpecifierResolver('jvm', '@/com/example/Service')).toBeUndefined();
  });

  it('parses only bounded workspace-relative ctags records', () => {
    expect(parseTag('workbench\tsrc/model/workbench.ts\t12;"\tkind:v\tclass:Model')).toEqual({
      name: 'workbench',
      path: 'src/model/workbench.ts',
      line: 12,
      kind: 'v',
      scope: 'Model',
      reference: false
    });
    expect(parseTag('workbench\t../outside.ts\t12;"\tkind:v')).toBeUndefined();
    expect(parseTag(`workbench\tsrc/model.ts\t${'1'.repeat(17 * 1024)}`)).toBeUndefined();
  });

  it('keeps manifest and target validation helpers bounded and deterministic', () => {
    expect(manifestEntry('src/main.ts', '42:123.5')).toMatchObject({
      path: 'src/main.ts',
      size: 42,
      modifiedAt: 123.5
    });
    expect(manifestEntry('src/main.ts', 'invalid')).toBeUndefined();
    expect(
      sourceDelta(
        { 'src/changed.ts': '1:1', 'src/removed.ts': '2:2' },
        { 'src/changed.ts': '3:3', 'src/added.ts': '4:4' }
      )
    ).toEqual({
      changed: ['src/changed.ts', 'src/added.ts'],
      removed: ['src/removed.ts']
    });
    const variable = navigationSymbolLineMatcher('$accent')('theme.scss');
    expect(variable.matchColumn('$accent: red;')).toBe(0);
    expect(variable.matchColumn('$accent-dark: red;')).toBe(-1);
    expect(targetPreview('x'.repeat(600))).toHaveLength(512);
  });
});
