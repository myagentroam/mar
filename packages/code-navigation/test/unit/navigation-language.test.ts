import { describe, expect, it } from 'vitest';
import {
  fileSpecifierParser,
  isNavigationSymbol,
  navigationLanguageForPath,
  navigationLanguages,
  navigationSourceForPath,
  navigationSymbolLineMatcher,
  navigationTargetAt,
  navigationSymbolAt
} from '../../src/index.js';
import {
  contributesDeclarations,
  supportsSymbolNavigationPath,
  symbolNavigationLanguageForPath,
  symbolNavigationLanguages
} from '../../src/symbol-navigation.js';

/** Test-only adapter: keep assertions focused on the extracted reference. */
function referenceAt(
  parser: ReturnType<typeof fileSpecifierParser>,
  source: string,
  position: number
) {
  const result = parser?.find(source, position);
  return result?.outcome === 'reference' ? result.reference : undefined;
}

describe('shared code-navigation language registry', () => {
  it('preserves ordered-glob membership for fast extensions, compound names and case folds', () => {
    const samples = symbolNavigationLanguages().flatMap((language) =>
      language.fileNamePatterns.map((pattern) =>
        pattern
          .replaceAll('*', 'name')
          .replaceAll('?', 'x')
          .replace(/\[(.)[^\]]*\]/gu, '$1')
      )
    );
    for (const name of [
      ...samples,
      'widget.TS',
      '.ts',
      'foo.bar.ts',
      'README.unknown',
      'a\nb.ts',
      'Kotlin.Kt',
      'makefile',
      'src/代码.ts'
    ]) {
      expect(supportsSymbolNavigationPath(name), name).toBe(
        symbolNavigationLanguageForPath(name) !== undefined
      );
    }
  });

  it.each([
    ['main.ts', 'import "/assets/config.js";'],
    ['main.ts', 'import("//assets.test/config.js");'],
    ['main.c', '#include "/assets/config.h"']
  ] as const)('does not offer an absolute reference in %s: %s', (path, source) => {
    expect(navigationTargetAt(path, source, source.indexOf('config'))).toBeUndefined();
  });

  it.each([
    ['main.py', 'import port # package', 'port #', 'port'],
    ['main.py', 'import alpha as second, second as local', 'second as local', 'second'],
    ['main.py', 'from . import member', '. import', '.'],
    ['main.cs', 'using Tools = Tools;', 'Tools;', 'Tools'],
    [
      'main.kt',
      '\nimport company.project.Tools as Local',
      'company.project.Tools',
      'company.project.Tools'
    ],
    ['main.rs', '#[path = "path.rs"] mod path;', 'path.rs', 'path.rs'],
    ['main.c', '#include "include"', 'include"', 'include'],
    ['main.go', 'import local "local" // package', 'local"', 'local'],
    [
      'main.go',
      'import (\n  /*\n  )\n  */\n  alias `example.test/project/tools` // package\n)',
      'example.test',
      'example.test/project/tools'
    ],
    ['main.css', '.icon { background: url("url"); }', 'url"', 'url'],
    ['main.less', '@import (reference) "./theme.less";', './theme.less', './theme.less'],
    ['main.html', '<link href="href">', 'href"', 'href'],
    ['main.vue', '<style lang="less">\n@import "./theme";', './theme', './theme']
  ] as const)('extracts the exact target token in %s: %s', (path, source, clicked, value) => {
    const from = source.indexOf(clicked);
    expect(referenceAt(fileSpecifierParser(path), source, from)).toMatchObject({
      value,
      from,
      to: from + value.length
    });
  });

  it.each([
    ['main.py', 'import alpha as alias, beta', 'alias'],
    ['main.rs', "#[path = 'fake.rs'] mod sample;", 'fake.rs'],
    ['main.rs', '#[path = "/tmp/fake.rs"] mod sample;', '/tmp/fake.rs'],
    ['main.c', '#INCLUDE "fake.h"', 'fake.h'],
    ['main.ts', 'loader.require("./fake.ts");', './fake.ts'],
    ['main.ts', 'loader. require("./fake.ts");', './fake.ts'],
    ['main.html', '<!-- <img src="./fake.svg"> -->', './fake.svg'],
    ['main.html', '<img title=\'sample src="./fake.svg"\'>', './fake.svg'],
    ['main.css', '@use "./fake.css";', './fake.css'],
    ['main.css', '@import (reference) "./fake.css";', './fake.css'],
    ['main.css', '/* @import "./fake.css"; */', './fake.css'],
    ['main.scss', '// @use "./fake";', './fake'],
    ['main.css', '.root::before { content: \'url("./fake.svg")\'; }', './fake.svg'],
    ['main.go', '/*\nimport "example.com/fake"\n*/', 'example.com/fake'],
    ['main.go', 'var example = `\nimport "example.com/fake"\n`', 'example.com/fake'],
    ['main.go', 'importβ "example.com/fake"', 'example.com/fake'],
    ['main.less', '@forward "./fake.less";', './fake.less'],
    ['main.vue', '<template>\nimport "./fake.ts";\n</template>', './fake.ts'],
    ['main.vue', '<!-- <script>import "./fake.ts";</script> -->', './fake.ts'],
    ['main.vue', '<script lang="coffee">\nimport "./fake.ts";\n</script>', './fake.ts'],
    ['main.vue', '<script>const text = \'<img src="./fake.svg">\';</script>', './fake.svg'],
    ['main.vue', '<style lang="unknown">@import "./fake.css";</style>', './fake.css'],
    ['main.vue', '<style>@use "./fake.scss";</style>', './fake.scss']
  ] as const)(
    'does not interpret %s text outside its directive syntax: %s',
    (path, source, clicked) => {
      expect(
        referenceAt(fileSpecifierParser(path), source, source.indexOf(clicked))
      ).toBeUndefined();
    }
  );

  it.each([
    ['src/main.ts', 'ecmascript'],
    ['src/theme.css', 'css'],
    ['cmd/main.go', 'go'],
    ['pages/index.html', 'html'],
    ['src/Service.java', 'jvm'],
    ['src/Service.cs', 'csharp'],
    ['src/theme.less', 'less'],
    ['package/module.py', 'python'],
    ['src/theme.sass', 'sass'],
    ['src/theme.scss', 'scss'],
    ['src/main.c', 'c'],
    ['src/main.cpp', 'cpp'],
    ['src/main.mm', 'objective-cpp'],
    ['docs/guide.md', 'markdown'],
    ['src/lib.rs', 'rust'],
    ['src/App.vue', 'vue']
  ] as const)('selects %s as %s', (path, language) => {
    expect(navigationLanguageForPath(path)?.id).toBe(language);
  });

  it('keeps syntax definitions complete and language IDs unique', () => {
    const languages = navigationLanguages();
    expect(new Set(languages.map((language) => language.id)).size).toBe(languages.length);
    expect(languages.every((language) => language.suffixes.length > 0)).toBe(true);
    expect(languages.every((language) => language.parser !== undefined)).toBe(true);
  });

  it('keeps generic Ctags source registration separate from file-reference syntax', () => {
    expect(supportsSymbolNavigationPath('styles/theme.css')).toBe(true);
    expect(supportsSymbolNavigationPath('styles/theme.scss')).toBe(true);
    expect(supportsSymbolNavigationPath('pages/index.html')).toBe(true);
    expect(supportsSymbolNavigationPath('server/index.php')).toBe(true);
    expect(supportsSymbolNavigationPath('Makefile')).toBe(true);
    expect(supportsSymbolNavigationPath('components/App.vue')).toBe(false);
    expect(supportsSymbolNavigationPath('styles/theme.sass')).toBe(false);
    expect(supportsSymbolNavigationPath('styles/theme.less')).toBe(false);
    expect(supportsSymbolNavigationPath('src/main.cjs')).toBe(false);
    expect(supportsSymbolNavigationPath('src/main.pyw')).toBe(true);
    expect(supportsSymbolNavigationPath('src/App.tsx')).toBe(false);
    expect(supportsSymbolNavigationPath('src/main.mts')).toBe(false);
    expect(supportsSymbolNavigationPath('src/main.cts')).toBe(false);
  });

  it('derives click sources and declaration inputs from separate capabilities', () => {
    expect(navigationSourceForPath('src/App.tsx')).toEqual({ reference: true, symbol: true });
    expect(navigationSourceForPath('src/main.mts')).toEqual({ reference: true, symbol: true });
    expect(navigationSourceForPath('src/main.cts')).toEqual({ reference: true, symbol: true });
    expect(navigationSourceForPath('src/main.ts').symbol).toBe(true);
    expect(navigationSourceForPath('docs/guide.md')).toEqual({ reference: true, symbol: false });
    expect(navigationSourceForPath('README.md')).toEqual({ reference: true, symbol: false });
    expect(navigationSourceForPath('components/App.vue').symbol).toBe(false);
    expect(navigationSourceForPath('notes.txt')).toEqual({ reference: false, symbol: false });

    // Declaration inputs follow the generated maps, not the browser source rule.
    expect(contributesDeclarations('src/main.ts')).toBe(true);
    expect(contributesDeclarations('src/App.tsx')).toBe(false);
    expect(contributesDeclarations('src/main.mts')).toBe(false);
    expect(contributesDeclarations('docs/guide.md')).toBe(false);
    expect(contributesDeclarations('components/App.vue')).toBe(false);
    // Several generated languages share `.xml`. The lookup returns one
    // deterministic first match, but capability is the union: no single Ctags
    // id may be treated as the file's only type.
    const xmlLanguages = symbolNavigationLanguages()
      .filter((language) => language.fileNamePatterns.includes('*.xml'))
      .map((language) => language.id);
    expect(xmlLanguages).toEqual(
      expect.arrayContaining(['Ant', 'DBusIntrospect', 'Maven2', 'XML'])
    );
    expect(['Ant', 'DBusIntrospect', 'Maven2', 'XML']).toContain(
      symbolNavigationLanguageForPath('pom.xml')?.id
    );
    expect(contributesDeclarations('src/AndroidManifest.xml')).toBe(true);
  });

  it('matches Ctags basenames consistently across separators and preserves map order', () => {
    for (const path of ['src/Makefile', 'src\\Makefile', 'src/mixed\\Makefile']) {
      expect(symbolNavigationLanguageForPath(path)?.id).toBe('Make');
      expect(supportsSymbolNavigationPath(path)).toBe(true);
    }
    expect(symbolNavigationLanguageForPath('src\\build.xml')?.id).toBe('Ant');
    expect(symbolNavigationLanguageForPath('src/file.29K')?.id).toBe('Asm');
    expect(symbolNavigationLanguageForPath('src/[unknown]')?.id).toBeUndefined();
    expect(supportsSymbolNavigationPath('src\\unknown.extension')).toBe(false);
    const abc = symbolNavigationLanguages().find((language) => language.id === 'Abc');
    expect(abc?.fileNamePatterns).toEqual(['*.abc', '*.abc']);
    expect(symbolNavigationLanguageForPath('notes.ABC')?.id).toBe('Abc');
  });

  it.each([
    ["import foo from 'foo';", 'foo', 'ecmascript.static-module'],
    ['export { foo } from "foo";', 'foo', 'ecmascript.static-module'],
    ['import bar from "foo";', 'foo', 'ecmascript.static-module'],
    ["export { bar } from 'foo';", 'foo', 'ecmascript.static-module'],
    ["import foo from './foo';", './foo', 'ecmascript.static-module'],
    ['import { foo } from "foo";', 'foo', 'ecmascript.static-module'],
    ['import * as foo from "foo";', 'foo', 'ecmascript.static-module'],
    ['export * as foo from "foo";', 'foo', 'ecmascript.static-module'],
    ['export * from "foo";', 'foo', 'ecmascript.static-module'],
    ['  \timport foo from "foo";', 'foo', 'ecmascript.static-module'],
    ['const foo = 1;\n  export { foo } from "foo";', 'foo', 'ecmascript.static-module'],
    ['import {\n  foo,\n  bar\n} from "foo";', 'foo', 'ecmascript.static-module'],
    [' \r\nexport {\r\n  foo\r\n} from "foo";', 'foo', 'ecmascript.static-module'],
    ['import "import";', 'import', 'ecmascript.static-module'],
    ['import "./setup.js";', './setup.js', 'ecmascript.static-module'],
    ['const foo = import("foo");', 'foo', 'ecmascript.dynamic-module'],
    ["import('import');", 'import', 'ecmascript.dynamic-module'],
    ['require("require");', 'require', 'ecmascript.require'],
    ["require('./module.js');", './module.js', 'ecmascript.require'],
    ['/// <reference path="reference" />', 'reference', 'typescript.reference-path'],
    ["/// <reference path='./types.d.ts' />", './types.d.ts', 'typescript.reference-path'],
    ['new URL("./asset.svg", import.meta.url);', './asset.svg', 'ecmascript.import-meta-url']
  ] as const)('limits references in %s to the quoted specifier', (source, value, extractorId) => {
    const parser = fileSpecifierParser('src/main.ts');
    expect(parser).toBeDefined();
    const quote = source.includes('"' + value + '"') ? '"' : "'";
    const from = source.indexOf(quote + value + quote) + 1;
    const to = from + value.length;
    expect(from).toBeGreaterThan(0);
    for (let column = 0; column <= source.length; column += 1) {
      const reference = referenceAt(parser, source, column);
      if (column >= from && column < to) {
        expect(reference, 'column ' + column).toEqual({
          value,
          from,
          to,
          languageId: 'ecmascript',
          extractorId,
          kind: value.startsWith('.') ? 'relative-file' : 'module'
        });
      } else {
        expect(reference, 'column ' + column).toBeUndefined();
      }
    }
  });

  it('extracts existing file-reference forms without selecting plain symbols', () => {
    expect(
      referenceAt(fileSpecifierParser('src/main.ts'), 'import { x } from "./module.js";', 22)
    ).toMatchObject({
      value: './module.js',
      from: 19,
      to: 30,
      languageId: 'ecmascript',
      extractorId: 'ecmascript.static-module',
      kind: 'relative-file'
    });
    for (const source of [
      'import "./setup.js";',
      'export { value } from "./module.js";',
      'import {\n  first,\n  second\n} from "./module.js";'
    ]) {
      const value = source.includes('setup') ? './setup.js' : './module.js';
      expect(
        referenceAt(fileSpecifierParser('src/main.ts'), source, source.indexOf(value))
      ).toMatchObject({
        value,
        extractorId: 'ecmascript.static-module'
      });
    }
    const unrelatedString = 'import "./setup.js";\nconst image = "./logo.png";';
    expect(
      referenceAt(
        fileSpecifierParser('src/main.ts'),
        unrelatedString,
        unrelatedString.indexOf('./logo.png')
      )
    ).toBeUndefined();
    expect(
      referenceAt(
        fileSpecifierParser('src/main.cpp', '#include "hal/ZOSHalMisc.h"'),
        '#include "hal/ZOSHalMisc.h"',
        15
      )
    ).toMatchObject({
      value: 'hal/ZOSHalMisc.h',
      from: 10,
      to: 26,
      languageId: 'cpp',
      kind: 'include'
    });
    expect(
      referenceAt(fileSpecifierParser('src/lib.rs'), 'pub(crate) mod child;', 16)
    ).toMatchObject({
      value: 'child',
      from: 15,
      to: 20,
      languageId: 'rust',
      kind: 'module'
    });
    expect(
      referenceAt(fileSpecifierParser('package/sub/current.py'), 'from ..parent import value', 7)
    ).toMatchObject({
      value: '..parent',
      languageId: 'python',
      extractorId: 'python.import',
      kind: 'relative-file'
    });
    expect(
      referenceAt(fileSpecifierParser('package/sub/current.py'), 'from . import sibling', 5)
    ).toMatchObject({
      value: '.',
      languageId: 'python',
      extractorId: 'python.import',
      kind: 'relative-file'
    });
    expect(
      referenceAt(fileSpecifierParser('package/sub/current.py'), 'from .. import parent', 5)
    ).toMatchObject({
      value: '..',
      languageId: 'python',
      extractorId: 'python.import',
      kind: 'relative-file'
    });
    expect(
      referenceAt(fileSpecifierParser('src/lib.rs'), '#[path = "child.rs"] mod child;', 12)
    ).toMatchObject({
      value: 'child.rs',
      languageId: 'rust',
      extractorId: 'rust.path-module',
      kind: 'relative-file'
    });
    expect(
      referenceAt(
        fileSpecifierParser('src/Current.java'),
        'import static com.example.Service.member;',
        20
      )
    ).toMatchObject({
      value: 'com.example.Service.member',
      languageId: 'jvm',
      extractorId: 'jvm.import',
      kind: 'namespace'
    });
    const cssImport = '@import "./theme.css";';
    expect(
      referenceAt(
        fileSpecifierParser('styles/main.css'),
        cssImport,
        cssImport.indexOf('./theme.css')
      )
    ).toMatchObject({
      value: './theme.css',
      languageId: 'css',
      extractorId: 'css.import'
    });
    const scssUse = '@use "palette";';
    expect(
      referenceAt(fileSpecifierParser('styles/main.scss'), scssUse, scssUse.indexOf('palette'))
    ).toMatchObject({
      value: 'palette',
      languageId: 'scss',
      extractorId: 'scss.import'
    });
    const sassForward = '@forward "palette";';
    expect(
      referenceAt(
        fileSpecifierParser('styles/main.sass'),
        sassForward,
        sassForward.indexOf('palette')
      )
    ).toMatchObject({
      value: 'palette',
      languageId: 'sass',
      extractorId: 'sass.import'
    });
    const lessImport = '@import (reference) "theme";';
    expect(
      referenceAt(fileSpecifierParser('styles/main.less'), lessImport, lessImport.indexOf('theme'))
    ).toMatchObject({
      value: 'theme',
      languageId: 'less',
      extractorId: 'less.import'
    });
    const html = '<link href="../styles/theme.css">';
    expect(
      referenceAt(
        fileSpecifierParser('pages/index.html'),
        html,
        html.indexOf('../styles/theme.css')
      )
    ).toMatchObject({
      value: '../styles/theme.css',
      languageId: 'html',
      extractorId: 'html.attribute'
    });
    const vueSource =
      '<template><img src="../assets/logo.svg"></template><script setup>import Child from "./Child.vue";</script><style>@use "../styles/palette";</style>';
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        vueSource,
        vueSource.indexOf('../assets/logo.svg')
      )
    ).toMatchObject({
      value: '../assets/logo.svg',
      languageId: 'vue',
      extractorId: 'vue.attribute'
    });
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        vueSource,
        vueSource.indexOf('./Child.vue')
      )
    ).toMatchObject({
      value: './Child.vue',
      languageId: 'ecmascript',
      extractorId: 'ecmascript.static-module'
    });
    const vueScss = '<style lang="scss">@use "../styles/palette";</style>';
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        vueScss,
        vueScss.indexOf('../styles/palette')
      )
    ).toMatchObject({
      value: '../styles/palette',
      languageId: 'scss',
      extractorId: 'scss.import'
    });
    const boundedVueScript =
      'const filler = true;\nimport Child from "./Child.vue";\nconst tail = true;';
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        boundedVueScript,
        boundedVueScript.indexOf('./Child.vue')
      )
    ).toMatchObject({
      value: './Child.vue',
      languageId: 'ecmascript',
      extractorId: 'ecmascript.static-module'
    });
    const boundedVueStyle =
      '.root { color: red; }\n@use "../styles/palette";\n.tail { color: blue; }';
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        boundedVueStyle,
        boundedVueStyle.indexOf('../styles/palette')
      )
    ).toMatchObject({
      value: '../styles/palette',
      languageId: 'scss',
      extractorId: 'scss.import'
    });
    const staticMarkup =
      '<img :src="../assets/dynamic.svg" data-src="../assets/ignored.svg" src="../assets/static.svg">';
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        staticMarkup,
        staticMarkup.indexOf('../assets/dynamic.svg')
      )
    ).toBeUndefined();
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        staticMarkup,
        staticMarkup.indexOf('../assets/ignored.svg')
      )
    ).toBeUndefined();
    expect(
      referenceAt(
        fileSpecifierParser('components/App.vue'),
        staticMarkup,
        staticMarkup.indexOf('../assets/static.svg')
      )
    ).toMatchObject({ value: '../assets/static.svg', extractorId: 'vue.attribute' });
    const goImports = 'import (\n  "example.test/project/internal/feature"\n)';
    expect(
      referenceAt(
        fileSpecifierParser('cmd/main.go'),
        goImports,
        goImports.indexOf('example.test/project/internal/feature')
      )
    ).toMatchObject({
      value: 'example.test/project/internal/feature',
      languageId: 'go',
      extractorId: 'go.import',
      kind: 'module'
    });
    const csharpUsing = 'global using Alias = Company.Project.Models.Widget;';
    expect(
      referenceAt(
        fileSpecifierParser('src/Program.cs'),
        csharpUsing,
        csharpUsing.indexOf('Company.Project.Models.Widget')
      )
    ).toMatchObject({
      value: 'Company.Project.Models.Widget',
      languageId: 'csharp',
      extractorId: 'csharp.using',
      kind: 'namespace'
    });
    const multilineImport = 'import {\n  value\n} from "./module.js";';
    expect(
      referenceAt(
        fileSpecifierParser('src/main.ts'),
        multilineImport,
        multilineImport.indexOf('./module.js')
      )
    ).toMatchObject({
      value: './module.js',
      extractorId: 'ecmascript.static-module',
      kind: 'relative-file'
    });
    expect(
      referenceAt(fileSpecifierParser('src/main.ts'), 'const target = call();', 7)
    ).toBeUndefined();
  });

  it('uses source probes for ambiguous C-family suffixes and preserves a conservative fallback', () => {
    const objectiveCSource = '@interface Service\n#import "Service.h"';
    expect(navigationLanguageForPath('src/Service.m', objectiveCSource)?.id).toBe('objective-c');
    expect(
      referenceAt(
        fileSpecifierParser('src/Service.m', objectiveCSource),
        objectiveCSource,
        objectiveCSource.indexOf('Service.h')
      )
    ).toMatchObject({
      value: 'Service.h',
      languageId: 'objective-c',
      extractorId: 'objective-c.include'
    });

    expect(navigationLanguageForPath('src/math.m', 'function y = add(x)\ny = x + 1;')?.id).toBe(
      'c-family'
    );
    expect(
      navigationLanguageForPath('include/Service.h', 'template <class T> class Box {};')?.id
    ).toBe('cpp');
    expect(
      navigationLanguageForPath('include/Service.h', '@interface Service : NSObject')?.id
    ).toBe('objective-c');
    expect(
      navigationLanguageForPath(
        'include/Service.h',
        '@interface Service : NSObject\nnamespace detail {}'
      )?.id
    ).toBe('objective-cpp');
    expect(navigationLanguageForPath('include/plain.h', '#pragma once')?.id).toBe('c-family');
  });

  it('extracts quoted and angle-bracket workspace include candidates', () => {
    expect(
      referenceAt(
        fileSpecifierParser('src/main.c', '#include "generated/config.inc"'),
        '#include "generated/config.inc"',
        22
      )
    ).toMatchObject({
      value: 'generated/config.inc',
      languageId: 'c',
      extractorId: 'c.include'
    });
    expect(
      referenceAt(fileSpecifierParser('src/main.mm'), '#import <Foundation/Foundation.h>', 23)
    ).toMatchObject({
      value: 'Foundation/Foundation.h',
      languageId: 'objective-cpp',
      extractorId: 'objective-cpp.include'
    });
    const continued = '#include \\\n  "generated/config.ipp"';
    expect(
      referenceAt(
        fileSpecifierParser('src/main.cpp', continued),
        continued,
        continued.indexOf('generated/config.ipp')
      )
    ).toMatchObject({
      value: 'generated/config.ipp',
      languageId: 'cpp',
      extractorId: 'cpp.include'
    });
  });

  it('extracts Markdown links and anchors from the fixed source window', () => {
    const inline = 'Read [the guide](../guides/setup.md#Install%20Now).';
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', inline),
        inline,
        inline.indexOf('../guides/setup.md')
      )
    ).toMatchObject({
      value: '../guides/setup.md',
      anchor: 'Install%20Now',
      languageId: 'markdown',
      extractorId: 'markdown.inline'
    });

    const reference = '[Guide][setup]\n\n[setup]: ../guides/setup.md#install';
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', reference),
        reference,
        reference.indexOf('Guide')
      )
    ).toMatchObject({
      value: '../guides/setup.md',
      anchor: 'install',
      languageId: 'markdown',
      extractorId: 'markdown.reference'
    });
    const autolink = '<../guides/setup.md#install>';
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', autolink),
        autolink,
        autolink.indexOf('../guides/setup.md')
      )
    ).toMatchObject({
      value: '../guides/setup.md',
      anchor: 'install',
      extractorId: 'markdown.autolink'
    });
    const html = '<img src="../images/diagram.png">';
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', html),
        html,
        html.indexOf('../images/diagram.png')
      )
    ).toMatchObject({ value: '../images/diagram.png', extractorId: 'markdown.html-attribute' });
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', '<img src="../images/diagram.png">'),
        '<img src="../images/diagram.png">',
        1
      )
    ).toBeUndefined();
    const staticHtml =
      '<img :src="../images/dynamic.png" data-src="../images/ignored.png" src="../images/static.png">';
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', staticHtml),
        staticHtml,
        staticHtml.indexOf('../images/dynamic.png')
      )
    ).toBeUndefined();
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', staticHtml),
        staticHtml,
        staticHtml.indexOf('../images/ignored.png')
      )
    ).toBeUndefined();
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', staticHtml),
        staticHtml,
        staticHtml.indexOf('../images/static.png')
      )
    ).toMatchObject({ value: '../images/static.png', extractorId: 'markdown.html-attribute' });
    expect(
      referenceAt(fileSpecifierParser('docs/current.md', '[Guide][missing]'), '[Guide][missing]', 2)
    ).toBeUndefined();
    const fenced = '```md\n[hidden](../hidden.md)\n```';
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', fenced),
        fenced,
        fenced.indexOf('../hidden.md')
      )
    ).toBeUndefined();
    const external = '[web](https://example.test/guide.md)';
    expect(
      referenceAt(
        fileSpecifierParser('docs/current.md', external),
        external,
        external.indexOf('https://')
      )
    ).toBeUndefined();
  });

  it('keeps Markdown code spans and prose attributes out of file navigation', () => {
    const parser = fileSpecifierParser('docs/current.md');
    // A code span owns every extraction form, including look-alike links.
    expect(
      referenceAt(
        parser,
        'Use `<./target.md>` here.',
        'Use `<./target.md>` here.'.indexOf('./target.md')
      )
    ).toBeUndefined();
    expect(
      referenceAt(
        parser,
        'Use `<img src="./target.md">` here.',
        'Use `<img src="./target.md">` here.'.indexOf('./target.md')
      )
    ).toBeUndefined();
    // Click the code span itself, not the definition outside it.
    const fake = 'Use `[fake][ref]` here.\n\n[ref]: ./target.md';
    expect(referenceAt(parser, fake, fake.indexOf('[fake]') + 1)).toBeUndefined();
    // Real links and real HTML tags keep working, including a label that looks
    // like code inside a real link.
    const real = 'Read [`shown`](./target.md).';
    expect(referenceAt(parser, real, real.indexOf('./target.md'))).toMatchObject({
      value: './target.md',
      extractorId: 'markdown.inline'
    });
    const tag = '<img src="./target.md">';
    expect(referenceAt(parser, tag, tag.indexOf('./target.md'))).toMatchObject({
      value: './target.md',
      extractorId: 'markdown.html-attribute'
    });
    const upper = '<IMG SRC="./target.md">';
    expect(referenceAt(parser, upper, upper.indexOf('./target.md'))).toMatchObject({
      value: './target.md',
      extractorId: 'markdown.html-attribute'
    });
    // Bare prose `src=` is not an element attribute.
    const prose = 'Assign src="./target.md" for the example.';
    expect(referenceAt(parser, prose, prose.indexOf('./target.md'))).toBeUndefined();
    // A tag may span lines, and an attribute value may contain look-alike text.
    const multiline = '<img\n  title=\'example src="./fake.md"\'\n  src="./target.md"\n>';
    expect(referenceAt(parser, multiline, multiline.indexOf('./fake.md'))).toBeUndefined();
    expect(referenceAt(parser, multiline, multiline.indexOf('./target.md'))).toMatchObject({
      value: './target.md',
      extractorId: 'markdown.html-attribute'
    });
    // Fenced blocks are recognized relative to the submitted window, including
    // blockquote-prefixed fences, and never contribute targets.
    const quoted = '> ```md\n> [hidden](./hidden.md)\n> ```';
    expect(referenceAt(parser, quoted, quoted.indexOf('./hidden.md'))).toBeUndefined();
  });

  it('selects only the destination token of an inline link', () => {
    const parser = fileSpecifierParser('docs/current.md');
    const source = '[ordinary label](./guide.md "ordinary title")';
    for (const token of ['ordinary label', 'ordinary title']) {
      expect(referenceAt(parser, source, source.indexOf(token))).toBeUndefined();
    }
    const target = source.indexOf('./guide.md');
    expect(referenceAt(parser, source, target)).toMatchObject({
      value: './guide.md',
      from: target,
      to: target + './guide.md'.length
    });
  });

  it('uses only prose definitions and does not match links in multiline code spans', () => {
    const parser = fileSpecifierParser('docs/current.md');
    const link = '[Guide][ref]';
    const sample = '```md\n[ref]: ./example.md\n```';
    expect(referenceAt(parser, `${link}\n\n${sample}`, 1)).toBeUndefined();
    expect(referenceAt(parser, `${link}\n\n[ref]: ./real.md\n\n${sample}`, 1)).toMatchObject({
      value: './real.md'
    });
    const inlineCode = 'Sample `continued\n[Guide](./example.md)` here.';
    expect(referenceAt(parser, inlineCode, inlineCode.indexOf('./example.md'))).toBeUndefined();
    const afterQuote = '> ```md\n> [Guide](./example.md)\n\n[Guide](./real.md)';
    expect(referenceAt(parser, afterQuote, afterQuote.indexOf('./real.md'))).toMatchObject({
      value: './real.md'
    });
  });

  it.each([
    ['const module = import("./lazy.js");', 24, './lazy.js', 'ecmascript.dynamic-module'],
    ['const module = require("./legacy.js");', 25, './legacy.js', 'ecmascript.require'],
    ['/// <reference path="./types.d.ts" />', 23, './types.d.ts', 'typescript.reference-path'],
    [
      'const asset = new URL("./asset.svg", import.meta.url);',
      25,
      './asset.svg',
      'ecmascript.import-meta-url'
    ]
  ] as const)('extracts %s', (line, column, value, extractorId) => {
    expect(referenceAt(fileSpecifierParser('src/main.ts'), line, column)).toMatchObject({
      value,
      extractorId,
      kind: 'relative-file'
    });
  });

  it('treats hyphens as language-specific symbol characters', () => {
    expect(navigationSymbolAt('styles/theme.css', '.main-color {}', 7)).toMatchObject({
      value: 'main-color',
      from: 1,
      to: 11
    });
    expect(navigationSymbolAt('Makefile', 'build-release:', 7)).toMatchObject({
      value: 'build-release'
    });
    expect(navigationSymbolAt('src/main.ts', 'left-right', 7)).toMatchObject({
      value: 'right'
    });
    expect(isNavigationSymbol('styles/theme.scss', '--main-color')).toBe(true);
    expect(isNavigationSymbol('src/main.ts', 'left-right')).toBe(false);
  });

  it.each([
    ['style.css', '.foo-bar {}', 2, 'foo-bar'],
    ['style.scss', 'color: $foo;', 9, '$foo'],
    ['code.ts', 'value = foo-bar', 9, 'foo'],
    ['Example.java', 'value = foo-bar', 9, 'foo']
  ])(
    'matches the same token in %s in the editor and across the workspace',
    (path, line, cursor, value) => {
      const token = navigationSymbolAt(path, line, cursor);
      expect(token?.value).toBe(value);
      expect(navigationSymbolLineMatcher(value)(path).matchColumn(line)).toBe(token?.from);
    }
  );

  it.each([
    ['file.css', 'left-right'],
    ['file.js', 'right'],
    ['file.go', 'right'],
    ['file.html', 'left-right'],
    ['file.java', 'right'],
    ['file.cs', 'right'],
    ['file.less', 'left-right'],
    ['file.md', 'left-right'],
    ['file.py', 'right'],
    ['file.sass', 'left-right'],
    ['file.scss', 'left-right'],
    ['file.c', 'right'],
    ['file.cpp', 'right'],
    ['file.mm', 'right'],
    ['file.h', 'right'],
    ['file.m', 'right'],
    ['file.rs', 'right'],
    ['file.vue', 'left-right'],
    ['file.unknown', 'left-right']
  ])('applies the symbol policy for %s', (path, value) => {
    expect(navigationSymbolAt(path, 'left-right', 7)?.value).toBe(value);
  });
});
