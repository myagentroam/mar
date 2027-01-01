import * as presentation from '@myagentroam/web-core/workbench-presentation';
import * as files from '@myagentroam/web-core/file-presentation';
import * as conversation from '@myagentroam/web-core/conversation-presentation';
import { errorMessage } from '@myagentroam/web-core/error-presentation';
import { userInputQuestions } from '../../packages/web-core/src/util/conversation-user-input.js';
import { composerEnUS, composerZhCN } from '@myagentroam/web-core/composer-messages';
import {
  conversationHistoryEnUS,
  conversationHistoryZhCN
} from '@myagentroam/web-core/conversation-messages';
import { terminalEnUS, terminalZhCN } from '@myagentroam/web-core/terminal-messages';
import {
  sessionPresentationEnUS,
  sessionPresentationZhCN
} from '@myagentroam/web-core/session-messages';
import { errorPresentationEnUS, errorPresentationZhCN } from '@myagentroam/web-core/error-messages';
import type { SkillSourceCard, SkillSourceInput } from '@myagentroam/web-core/skill-center';
import type { McpCatalogCard } from '@myagentroam/web-core/mcp-center';
import type {
  EnvironmentSecretInput,
  EnvironmentSecretSummary
} from '@myagentroam/web-core/environment-secrets';
import type { createWorkbenchWorkspaceSelectionService } from '@myagentroam/web-core/workspace-selection';
import type { WorkbenchWorkspaceTreeControllerOptions } from '@myagentroam/web-core/workspace-tree-controller';
import type * as Core from '@myagentroam/web-core/workbench-model';
import type * as Enterprise from '../../ee/web/src/model/workbench.js';
import { enUS } from '../../ee/web/src/i18n/messages.en-US.js';
import { zhCN } from '../../ee/web/src/i18n/messages.zh-CN.js';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';
import { parse } from 'vue/compiler-sfc';
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { consoleKeyboardShortcutService } from '../../packages/web-core/src/service/console-keyboard-shortcut-service.js';
import { createWorkbenchPageController } from '../../packages/web-core/src/service/workbench-page-controller.js';
import { createWorkbenchNavigationService } from '../../ee/web/src/service/workbench-navigation-service.js';
import EnterpriseLogin from '../../ee/web/src/view/auth/EnterpriseLoginExtension.vue?unit-render';
import type { WorkspaceRegistrationInput } from '@myagentroam/web-core/workspace-registration';
import {
  flushComponent,
  renderComponent
} from '../../packages/web-core/test/unit/support/component-renderer.js';
import {
  localePreferenceService,
  translate
} from '../../ee/web/src/service/locale-preference-service';

// These Node fixtures exercise workbench composition, not the browser-only VNC transport.
vi.mock('../../packages/web-core/src/service/browser-viewport.js', () => ({
  BrowserViewport: class {}
}));

const root = 'packages/web-core';
const read = (path: string) => readFileSync(path, 'utf8');
const manifest = JSON.parse(read(`${root}/package.json`));
function expectSharedEntry(entry: string): string {
  expect(manifest.exports).toHaveProperty([`./${entry}`], expect.any(String));
  return posix.join(root, manifest.exports[`./${entry}`]);
}

// Check module ownership, not local component names, template syntax or import formatting.
function dependencies(file: string, source = read(file), runtimeOnly = false): string[] {
  if (file.endsWith('.vue')) {
    const { descriptor, errors } = parse(source, { filename: file });
    expect(errors, file).toEqual([]);
    source = [descriptor.script?.content, descriptor.scriptSetup?.content].join('\n');
  }
  if (runtimeOnly)
    source = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true,
        target: ts.ScriptTarget.ESNext
      }
    }).outputText;
  return ts
    .preProcessFile(source)
    .importedFiles.map(({ fileName }) =>
      fileName.startsWith('.') ? posix.join(posix.dirname(file), fileName) : fileName
    );
}

describe('single shared Web implementation', () => {
  it('builds the private Web Core from source in the product without a separate library bundle', () => {
    expect(manifest.private).toBe(true);
    expect(
      Object.values(manifest.exports).every(
        (path) => typeof path === 'string' && /^\.\/(src|scripts)\//u.test(path)
      )
    ).toBe(true);
    for (const target of Object.values<string>(manifest.exports)) {
      expect(existsSync(`${root}/${target}`), target).toBe(true);
    }
    expect(manifest.scripts.build).toContain('--noEmit');
    expect(manifest.scripts.build).not.toContain('vite build');
    expect(manifest.scripts['build:library']).toContain('vite build');
  });

  it('keeps enterprise adapters dependent on their shared entry points', () => {
    for (const [entry, target] of Object.entries<string>(manifest.exports)) {
      // The generated catalog selects shared namespaces before the EE locale root assembles them.
      const adapter =
        entry === './messages'
          ? 'ee/web/src/i18n/messages.generated.ts'
          : posix.join('ee/web', target);
      if (!existsSync(adapter) || !/\.(ts|vue)$/u.test(adapter)) continue;
      // Both management hosts compose the EE panel, which extends the shared panel.
      const expected = ['./NodeManagementPage.vue', './WorkspaceManagementPage.vue'].includes(entry)
        ? 'ee/web/src/view/settings/ResourceManagementPanel.vue'
        : `@myagentroam/web-core/${entry.slice(2)}`;
      expect(dependencies(adapter), adapter).toContain(expected);
    }
    expect(
      dependencies('ee/web/src/view/settings/ConversationTemplateManagementPage.vue')
    ).toContain('@myagentroam/web-core/ConversationTemplateManagementPage.vue');
  });

  it('composes the public hosting maintenance card behind the enterprise policy adapter', () => {
    const base = expectSharedEntry('NodeDetailsDialogs.vue');
    const hosting = expectSharedEntry('HostingNodeDetailsDialogs.vue');
    const card = `${root}/src/view/settings/ConversationHostingMaintenanceCard.vue`;
    expect(dependencies(hosting, read(hosting), true)).toEqual(
      expect.arrayContaining([base, card])
    );
    expect(dependencies(base, read(base), true)).not.toContain(card);
    expect(dependencies('ee/web/src/service/resource-hosting-service.ts')).toContain(
      '@myagentroam/web-core/resource-hosting'
    );
    expect(dependencies('ee/web/src/view/settings/NodeDetailsDialogs.vue')).toContain(
      '@myagentroam/web-core/HostingNodeDetailsDialogs.vue'
    );
  });

  it('shares complete model, credential and connector flows with private ownership and grant extensions', () => {
    const file = 'ee/web/src/view/settings/MarAgentModelManagementPage.vue';
    const adapter = dependencies(file);
    expect(read(file)).not.toContain('/api/admin/mar-agent');
    expect(adapter).toEqual(
      expect.arrayContaining([
        '@myagentroam/web-core/MarAgentModelManagementPage.vue',
        'ee/web/src/view/settings/ModelGrantExtension.vue',
        '@/service/model-credential-ownership-service'
      ])
    );
    const grant = 'ee/web/src/view/settings/ConnectorGrantExtension.vue';
    expect(adapter).not.toContain(grant);
    expect(dependencies('ee/web/src/view/settings/ConnectorManagementPage.vue')).toEqual(
      expect.arrayContaining([
        '@myagentroam/web-core/ConnectorManagement.vue',
        grant,
        '@/service/model-credential-ownership-service'
      ])
    );
    expect(adapter).not.toContain('@myagentroam/web-core/codex-credential-management');
    expectSharedEntry('codex-credential-management');
  });

  it('uses public Skill and MCP source pages with ownership-only enterprise adapters', () => {
    type CatalogFields = keyof SkillSourceCard | keyof SkillSourceInput | keyof McpCatalogCard;
    expectTypeOf<Extract<CatalogFields, 'organizationId' | 'ownerOrganizationId'>>().toBeNever();
    expectTypeOf<SkillSourceCard['scope']>().toEqualTypeOf<string>();
    expectTypeOf<McpCatalogCard['scope']>().toEqualTypeOf<string>();
    for (const name of ['SkillSourceManagementPage', 'McpSourceManagementPage']) {
      expectSharedEntry(`${name}.vue`);
      const adapter = dependencies(`ee/web/src/view/skill/${name}.vue`);
      expect(adapter).toContain(`@myagentroam/web-core/${name}.vue`);
      expect(adapter).toContain('@/service/catalog-ownership-service');
    }
  });

  it('shares secret and system configuration pages while keeping organization and audit extensions private', () => {
    for (const name of [
      'EnvironmentSecretManager',
      'SecretManagementPage',
      'SystemConfigurationPage'
    ]) {
      expect(read(expectSharedEntry(`${name}.vue`)), name).not.toMatch(
        /@\/|organizationId|ORGANIZATION|ENTERPRISE|audit-retention|auditRetentionDays/u
      );
      const host = dependencies(`ee/web/src/view/settings/${name}.vue`);
      expect(host).toContain(`@myagentroam/web-core/${name}.vue`);
    }
    expect(dependencies('ee/web/src/service/environment-secret-service.ts')).toContain(
      '@myagentroam/web-core/environment-secrets'
    );
    expectTypeOf<
      Extract<
        keyof EnvironmentSecretInput | keyof EnvironmentSecretSummary,
        'organizationId' | 'visibility'
      >
    >().toBeNever();
    expectSharedEntry('management');
    expectSharedEntry('management-url');
  });

  it('uses public workbench shell components with host-supplied management IDs and version', () => {
    for (const entry of [
      'WorkbenchHeader.vue',
      'WorkbenchNavigation.vue',
      'WebPerformanceIndicator.vue',
      'WorkspaceTree.vue',
      'WorkspaceTabs.vue',
      'WorkspaceSessionList.vue',
      'WorkspaceSessionCleanupDialog.vue'
    ])
      expect(read(expectSharedEntry(entry)), entry).not.toMatch(
        /__MAR_WEB_VERSION__|ownerOrganizationId/u
      );
    expectSharedEntry('mcp-center');
    expectSharedEntry('McpCenterPanel.vue');
  });

  it('shares the Conversation client while keeping template management and Server admission private', () => {
    const templateClient = expectSharedEntry('conversation-template-management').replace(
      /\.ts$/u,
      '.js'
    );
    for (const entry of [
      'conversation-entry',
      'conversation-workspace',
      'conversation-file-preview',
      'conversation-file-tree',
      'workbench-clock'
    ]) {
      const file = expectSharedEntry(entry);
      expect(dependencies(file), file).not.toContain(templateClient);
      expect(read(file), file).not.toMatch(/\/api\/admin\//u);
    }
    for (const name of [
      'ConversationMessageComposer',
      'ConversationEntryPage',
      'ConversationWorkspacePage'
    ]) {
      expect(read(expectSharedEntry(`${name}.vue`)), name).not.toMatch(
        /from ['"]@\/|@myagentroam-enterprise|new WebSocket|\/api\/admin\//u
      );
    }
    const templateManagement = dependencies('ee/web/src/service/conversation-template-service.ts');
    expect(templateManagement).toContain('@myagentroam/web-core/conversation-template-management');

    expect(dependencies('packages/web-core/src/view/workbench/WorkbenchSurface.vue')).toContain(
      `${root}/src/view/conversation/ConversationWorkspacePage.vue`
    );
  });

  it('shares Conversation views, rendering and scroll/image state without private implementation copies', () => {
    for (const name of [
      'ConversationHeader',
      'ConversationScroll',
      'ConversationTimeline',
      'ImagePreviewDialogs',
      'AgentMarkdown'
    ]) {
      const view = `src/view/conversation/${name}.vue`;
      if (name === 'AgentMarkdown') {
        expect(manifest.exports['./AgentMarkdown.vue']).toBeUndefined();
        expect(dependencies(`${root}/src/view/conversation/ConversationTimeline.vue`)).toContain(
          `${root}/${view}`
        );
      } else {
        expectSharedEntry(`${name}.vue`);
      }
      expect(read(`${root}/${view}`)).not.toMatch(
        /from ['"]@\/|@myagentroam-enterprise|fetch\(|new WebSocket|PageController/u
      );
    }
    for (const entry of [
      'conversation-scroll',
      'conversation-images',
      'conversation-presentation',
      'conversation-domain'
    ])
      expectSharedEntry(entry);
    const directory = `${root}/src/view/conversation`;
    const window = dependencies(`${directory}/ConversationWindow.vue`);
    expect(window).toContain(`${directory}/ConversationTimeline.vue`);
    expect(window).toContain(`${directory}/ConversationScroll.vue`);
    expect(window).not.toContain(`${directory}/ConversationHeader.vue`);
    expect(dependencies(`${directory}/ConversationWorkspacePage.vue`)).toContain(
      `${directory}/ConversationMessageComposer.vue`
    );
    for (const host of [
      'workbench/WorkspaceSessionPane',
      'conversation/ConversationMessageComposer'
    ]) {
      const imports = dependencies(`${root}/src/view/${host}.vue`);
      expect(imports).toContain(`${directory}/ConversationWindow.vue`);
      for (const child of [
        'conversation/ConversationTimeline',
        'conversation/ConversationScroll',
        'composer/ConversationComposer'
      ]) {
        expect(imports).not.toContain(`${root}/src/view/${child}.vue`);
      }
    }
  });

  it('assembles independent Workspace tools with page-owned subscriptions', () => {
    const surface = dependencies(`${root}/src/view/workbench/WorkbenchSurface.vue`);
    for (const name of [
      'WorkspaceFilesPanel',
      'WorkspaceSearchPanel',
      'WorkspaceContentSearch',
      'WorkspaceGitChanges',
      'WorkspaceGitHistory',
      'WorkspaceFileWorkbench'
    ]) {
      const host =
        name === 'WorkspaceContentSearch'
          ? dependencies(`${root}/src/view/workspace/WorkspaceSearchPanel.vue`)
          : surface;
      expect(host).toContain(`${root}/src/view/workspace/${name}.vue`);
      const file = `${root}/src/view/workspace/${name}.vue`;
      // Panels consume status types; only the page may construct a Watch service.
      const source = read(file);
      for (const target of dependencies(file, source, true))
        expect(target, file).not.toMatch(
          /\/(?:conversation-(?:workspace|directory)-|(?:workspace|session)-watch-service\.)/u
        );
      expect(source, file).not.toMatch(/\bnew\s+WebSocket\b/u);
    }
    expectSharedEntry('trailing-task');
  });

  it('exposes the same presentation functions to workbench and domain consumers', () => {
    expect(presentation.currentChangesBranch).toBe(files.currentChangesBranch);
    expect(presentation.fileSizeLabel).toBe(files.fileSizeLabel);
    expect(presentation.absoluteMessageTime).toBe(conversation.absoluteMessageTime);
    expect(presentation.errorMessage).toBe(errorMessage);
    expect(conversation.userInputQuestions).toBe(userInputQuestions);
  });

  it('shares file preview, editing and Diff views without private implementation copies', () => {
    for (const name of [
      'GitDiffViewer',
      'CodeFileEditor',
      'MarkdownFilePreview',
      'PdfFilePreview',
      'InlineFindBar',
      'StandaloneFilePreviewPage'
    ]) {
      const file = expectSharedEntry(`${name}.vue`);
      const imports = dependencies(file);
      if (name === 'CodeFileEditor') expect(imports).toContain('@myagentroam/code-editor/editor');
      // Only the standalone host composes the dedicated Chat file window.
      expect(
        imports.filter((target) => target.includes('/view/conversation/')),
        file
      ).toEqual(
        name === 'StandaloneFilePreviewPage'
          ? [`${root}/src/view/conversation/StandaloneConversationFiles.vue`]
          : []
      );
      for (const target of imports)
        expect(target, file).not.toMatch(
          /\/conversation-(?:workspace|directory|project|snapshot)-/u
        );
      expect(read(file), file).not.toContain('/api/conversations');
    }
    expect(dependencies('ee/web/src/bootstrap.ts')).toContain(
      '@myagentroam/web-core/StandaloneFilePreviewPage.vue'
    );
    for (const host of ['ConversationWorkspacePage', 'StandaloneConversationFiles']) {
      expect(dependencies(`${root}/src/view/conversation/${host}.vue`)).toContain(
        `${root}/src/view/conversation/ConversationFileWindow.vue`
      );
    }
    for (const host of [
      'workspace/WorkspaceFileWorkbench',
      'conversation/ConversationFileWindow'
    ]) {
      expect(dependencies(`${root}/src/view/${host}.vue`)).toContain(
        `${root}/src/view/workspace/WorkspaceTextFilePage.vue`
      );
    }
    for (const entry of [
      'file-editor-preference',
      'markdown-preview-preference',
      'file-preview',
      'markdown-preview',
      'mobile-preview-pinch-zoom'
    ])
      expectSharedEntry(entry);
  });

  it('shares file navigation, file icons and local assets without private copies', () => {
    for (const entry of [
      'FileTypeIcon.vue',
      'WorkspaceFileTree.vue',
      'QuickOpenDialog.vue',
      'ComposerReferencePicker.vue'
    ])
      expectSharedEntry(entry);
    expect(dependencies(`${root}/src/view/workspace/FileTypeIcon.vue`)).toContain(
      expectSharedEntry('icon-themes').replace('.ts', '.js')
    );
    expect(manifest.exports).not.toHaveProperty(['./icon-theme-preference']);
    expectSharedEntry('workspace-file-tree');
    expect(dependencies(`${root}/src/view/workspace/WorkspaceFilesPanel.vue`)).toContain(
      `${root}/src/view/workspace/WorkspaceFileTree.vue`
    );
    expect(
      dependencies('packages/web-core/src/view/workspace/WorkspaceRegistrationPicker.vue')
    ).toContain(`${root}/src/view/workspace/FileTypeIcon.vue`);
    expect(dependencies('packages/web-core/src/view/workbench/WorkbenchPage.vue')).toContain(
      `${root}/src/view/workspace/QuickOpenDialog.vue`
    );
    expect(dependencies('packages/web-core/src/view/workbench/WorkspaceSessionPane.vue')).toContain(
      `${root}/src/view/composer/ComposerReferencePicker.vue`
    );
    expect(dependencies('mar-web-console/vite.config.ts')).toContain(
      '@myagentroam/web-core/build/third-party-notices'
    );
    expect(JSON.parse(read('mar-web-console/package.json')).devDependencies).toMatchObject({
      '@myagentroam/web-core': 'workspace:*'
    });
    expect(dependencies(`${root}/vite.config.mts`)).toContain(
      `${root}/scripts/third-party-notices.js`
    );
  });

  it('composes the same public Composer views in Workspace sessions and Conversations', () => {
    const components = [
      'ConversationComposer',
      'ComposerToolbar',
      'ComposerQueue',
      'ComposerAttachments',
      'ComposerCommandPicker'
    ];
    const surface = dependencies(`${root}/src/view/workbench/WorkbenchSurface.vue`);
    const pane = dependencies(`${root}/src/view/workbench/WorkspaceSessionPane.vue`);
    expect(surface).toContain(`${root}/src/view/workbench/WorkspaceSessionPane.vue`);
    for (const name of components) {
      const file = expectSharedEntry(`${name}.vue`);
      const owner =
        name === 'ConversationComposer'
          ? dependencies(`${root}/src/view/conversation/ConversationWindow.vue`)
          : pane;
      expect(owner).toContain(file);
      const source = read(file);
      expect(source).not.toMatch(/PageController|fetch\(|new WebSocket|from ['"]@\//u);
    }
  });

  // The application merges host translations at registration. Compare the two source catalogs,
  // not the already merged locale, so a private value cannot mask a missing shared message.
  it.each([
    [
      'en-US',
      enUS,
      composerEnUS,
      conversationHistoryEnUS,
      terminalEnUS,
      sessionPresentationEnUS,
      errorPresentationEnUS
    ],
    [
      'zh-CN',
      zhCN,
      composerZhCN,
      conversationHistoryZhCN,
      terminalZhCN,
      sessionPresentationZhCN,
      errorPresentationZhCN
    ]
  ] as const)(
    'preserves shared messages and adds private errors in %s',
    (_, enterprise, composer, history, terminal, session, common) => {
      expect(enterprise.generated).toMatchObject({
        sessionPresentation: session.generated.sessionPresentation,
        runnerProfileService: composer.generated.runnerProfileService,
        workbenchComposerController: composer.generated.workbenchComposerController,
        terminalDock: terminal.generated.terminalDock,
        terminalTabView: terminal.generated.terminalTabView,
        terminalRelayService: terminal.generated.terminalRelayService,
        workbenchConversationPagingService: history.generated.workbenchConversationPagingService
      });
      for (const code of ['LICENSE_MANAGEMENT_FROZEN', 'ENTERPRISE_LICENSE_REQUIRED']) {
        expect(enterprise.errors).toHaveProperty([code], expect.stringMatching(/\S/u));
        expect(common.errors).not.toHaveProperty([code]);
      }
      expect(
        Object.keys(common.errors).filter((code) => code.startsWith('CONVERSATION_HOSTING_'))
      ).toEqual([]);
    }
  );

  it('tracks shared locale changes in enterprise translation state', () => {
    const preference = localePreferenceService();
    const previous = preference.locale.value;
    try {
      preference.setLocale('zh-CN');
      expect(translate('generated.sessionPresentation.newSession')).toBe('新建会话');
      expect(translate('navigation.help')).toBe('帮助');
      expect(translate('generated.oAuthManagementPage.saveAndDisable')).toBe('保存并停用');
      preference.setLocale('en-US');
      expect(translate('generated.sessionPresentation.newSession')).toBe('New Session');
      expect(translate('navigation.help')).toBe('Help');
      expect(translate('generated.oAuthManagementPage.saveAndDisable')).toBe('Save and disable');
    } finally {
      preference.setLocale(previous);
    }
  });

  it('leaves private management pages to the enterprise composition', () => {
    for (const file of [
      'ee/web/src/composition/common-management.ts',
      expectSharedEntry('SettingsContent.vue'),
      `${root}/src/view/SystemInformationPage.vue`,
      `${root}/src/view/workbench/WorkbenchSurface.vue`
    ]) {
      for (const target of dependencies(file)) {
        expect(target, file).not.toMatch(
          /\/(?:LicenseManagementPage|OrganizationManagementPage|EnterpriseUserManagementPage|OAuthManagementPage|AuditManagementPage)\.vue$/u
        );
        if (file.endsWith('/WorkbenchSurface.vue'))
          expect(target, file).not.toMatch(/\/ConversationTemplateManagementPage\.vue$/u);
      }
    }
  });

  it('builds public pages without enterprise imports, messages or API clients', () => {
    expect(manifest.name).toBe('@myagentroam/web-core');
    expect(manifest.dependencies['@myagentroam/protocol']).toBe('workspace:*');
    const inspect = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = posix.join(dir, entry.name);
        if (entry.isDirectory()) inspect(path);
        else if (/\.(?:ts|vue)$/u.test(path)) {
          const text = read(path);
          for (const target of dependencies(path, text)) {
            expect(target, path).not.toMatch(
              /^(?:@\/|@myagentroam-enterprise\/|ee\/|packages\/enterprise-)/u
            );
          }
          expect(text, path).not.toMatch(
            /\/api\/(?:oauth|organizations|enterprise|license|resource-grants)|enterpriseLogin|orEnterprise|__MAR_WEB_/u
          );
        }
      }
    };
    inspect(`${root}/src`);
    // Authentication reports the license state; workbench views consume the projected policy.
    expect(read(`${root}/src/view/workbench/WorkbenchSurface.vue`)).not.toMatch(
      /ENTERPRISE_FROZEN|node-ownership/u
    );
  });

  it('keeps ordinary page services and presentation in the public implementation', () => {
    for (const entry of [
      'workspace-session',
      'page-lifecycle',
      'event-projection',
      'performance-diagnostics',
      'capability-service',
      'entity-service',
      'entity-controller',
      'presentation-state',
      'page-interaction',
      'new-session-controller',
      'runner-usage',
      'workbench-presentation',
      'workbench-guards',
      'session-list'
    ])
      expectSharedEntry(entry);
  });

  it('uses one public notification, upload and update client implementation', () => {
    for (const entry of [
      'notifications',
      'notification-navigation',
      'workspace-upload',
      'pwa-application'
    ])
      expectSharedEntry(entry);
    expect(dependencies(`${root}/src/view/workbench/WorkbenchNavigation.vue`)).toContain(
      `${root}/src/view/workbench/WorkbenchActivityCenter.vue`
    );
  });

  it('keeps enterprise page assembly limited to explicit shared page extensions', () => {
    const controller = dependencies('ee/web/src/service/workbench-page-controller.ts');
    expect(controller).toContain('@myagentroam/web-core/page-controller');
    expect(controller).not.toContain('@myagentroam/web-core/workspace-watch');
    const surface = dependencies('ee/web/src/view/workbench/WorkbenchSurface.vue');
    expect(surface).toContain('@myagentroam/web-core/WorkbenchSurface.vue');
    expect(surface).toContain('@/view/workspace/WorkspaceRegistrationPicker.vue');
    const page = dependencies('ee/web/src/view/workbench/WorkbenchPage.vue');
    expect(page).toContain('@myagentroam/web-core/WorkbenchPage.vue');
    expect(page).toContain('@/view/auth/EnterpriseLoginExtension.vue');
  });

  it('uses shared gates and a private OAuth extension instead of duplicate login pages', () => {
    expect(dependencies('packages/web-core/src/view/workbench/WorkbenchPage.vue')).toContain(
      `${root}/src/view/LoginPage.vue`
    );
    expect(dependencies('ee/web/src/service/admin-auth-service.ts')).toContain(
      '@myagentroam/web-core/auth'
    );
  });

  it('offers sign-in only for valid providers returned by the private extension endpoint', async () => {
    const request = vi.fn().mockResolvedValue({
      providers: [
        { providerKey: 'org-sso', name: 'Company' },
        { providerKey: '../invalid', name: 'Invalid' }
      ]
    });
    const view = renderComponent(EnterpriseLogin, { request });
    onTestFinished(() => view.unmount());
    await flushComponent();
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/oauth/providers');
    expect(view.findAll('MarButton').map((button) => button.props.href)).toEqual([
      expect.stringMatching(/^\/api\/oauth\/org-sso\/login\?locale=(?:en-US|zh-CN)$/u)
    ]);
  });

  async function mountAuthenticatedWorkbench(
    nodes: { id: string; connected: boolean; disabled: boolean }[] = []
  ) {
    let resolvePending!: (response: Response) => void;
    let resolveUnauthenticated!: (response: Response) => void;
    const pendingResponse = new Promise<Response>((resolve) => (resolvePending = resolve));
    const unauthenticatedResponse = new Promise<Response>(
      (resolve) => (resolveUnauthenticated = resolve)
    );
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const path = String(input);
      if (path === '/api/nodes') return Promise.resolve(Response.json({ nodes }));
      if (path === '/api/pending') return pendingResponse;
      if (path === '/api/unauthenticated') return unauthenticatedResponse;
      if (path === '/api/auth/me')
        return Promise.resolve(
          Response.json({ authenticated: true, userId: 1, mustChangePassword: false })
        );
      if (path === '/api/auth/csrf')
        return Promise.resolve(Response.json({ csrfToken: 'fixture-csrf' }));
      return Promise.resolve(Response.json({ nodes: [], notifications: [], recentRuns: [] }));
    });
    const storage = new Map<string, string>();
    const sessionStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    };
    const location = Object.assign(new URL('https://console.example.test/console'), {
      reload: vi.fn()
    });
    const history = { state: null, replaceState: vi.fn() };
    vi.stubGlobal('localStorage', sessionStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', history);
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), {
        location,
        history,
        sessionStorage,
        matchMedia: () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {}
        })
      })
    );
    vi.stubGlobal(
      'document',
      Object.assign(new EventTarget(), {
        visibilityState: 'visible',
        hasFocus: () => true,
        documentElement: { dataset: {}, style: { setProperty() {} } }
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    // Keep background Workbench recovery local while the HTTP responses are under test.
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        close() {}
      }
    );

    let page!: ReturnType<typeof createWorkbenchPageController>;
    let rendered: ReturnType<typeof renderComponent> | undefined;
    onTestFinished(() => {
      try {
        rendered?.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });
    const navigation = createWorkbenchNavigationService();
    rendered = renderComponent(
      defineComponent({
        setup() {
          page = createWorkbenchPageController({
            navigation,
            management: { items: () => [] },
            systemManagementSection: 'system',
            nodeManagementSection: 'resource-nodes',
            webVersion: '0.10.1'
          });
          return () => h('div');
        }
      })
    );

    await vi.waitFor(() => expect(page.identity.admin.authenticated).toBe(true));
    expect(page.identity.csrfToken).toBe('fixture-csrf');
    await vi.waitFor(() => expect(page.resources.nodes).toEqual(nodes));
    // Conversations share the Work entry. Quick Open remains available without a Node.
    const navigationIds = page.application.navigationItems.map((item) => item.id);
    expect(navigationIds).toContain('nodes');
    expect(navigationIds).not.toContain('conversations');
    expect(page.conversation.conversationWorkspace).toBeDefined();
    return { page, navigation, fetchMock, resolvePending, resolveUnauthenticated };
  }

  it('returns to Work and reveals the selected Workspace through the page controller', async () => {
    const target = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    const { page, navigation } = await mountAuthenticatedWorkbench([
      { id: target.nodeId, connected: false, disabled: false },
      { id: 'node-2', connected: false, disabled: false }
    ]);
    await page.tree.openWorkspaceFromTree(target.nodeId, target.workspaceId);
    expect(page.selection.workspaceTarget).toEqual(target);
    const firstReveal = page.tree.workspaceTreeRevealTarget;
    expect(firstReveal).toEqual(target);
    navigation.selectView('conversations');
    expect(navigation.view.value).toBe('conversations');
    await page.tree.openWorkspaceFromTree(target.nodeId, target.workspaceId);
    expect(navigation.view.value).toBe('nodes');
    expect(page.tree.workspaceTreeRevealTarget).not.toBe(firstReveal);
    expect(page.tree.workspaceTreeRevealTarget).toEqual(target);

    // Workspace IDs alone cannot distinguish the same local identity on two Nodes.
    const other = { nodeId: 'node-2', workspaceId: target.workspaceId };
    await page.tree.openWorkspaceFromTree(other.nodeId, other.workspaceId);
    expect(page.selection.workspaceTarget).toEqual(other);
    expect(page.tree.workspaceTreeRevealTarget).toEqual(other);
  });

  it('invalidates pending workbench requests when authentication is revoked', async () => {
    const { page, fetchMock, resolvePending, resolveUnauthenticated } =
      await mountAuthenticatedWorkbench();

    vi.stubGlobal('HTMLElement', class {});
    const quickOpen = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'o',
      ctrlKey: true,
      shiftKey: true
    });
    consoleKeyboardShortcutService.handle(quickOpen as KeyboardEvent);
    expect(page.interactions.quickOpenVisible).toBe(true);

    const pendingRejected = expect(page.identity.request('/api/pending')).rejects.toMatchObject({
      name: 'AbortError'
    });
    const unauthenticatedRejected = expect(
      page.identity.request('/api/unauthenticated')
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    resolveUnauthenticated(Response.json({ error: 'UNAUTHENTICATED' }, { status: 401 }));
    try {
      await unauthenticatedRejected;
      expect(fetchMock).toHaveBeenCalledWith('/api/pending', expect.anything());
      expect(fetchMock).toHaveBeenCalledWith('/api/unauthenticated', expect.anything());
      expect(page.identity.admin.authenticated).toBe(false);
      expect(page.identity.csrfToken).toBe('');
      expect(page.interactions.quickOpenVisible).toBe(false);
    } finally {
      resolvePending(Response.json({ completed: true }));
      await pendingRejected;
    }
    expect(page.identity.admin.authenticated).toBe(false);
  });

  it('uses a single shared application bootstrap', () => {
    expect(dependencies('ee/web/src/bootstrap.ts')).toContain('@myagentroam/web-core/bootstrap');

    expectSharedEntry('theme');
    for (const target of dependencies(`${root}/src/App.vue`))
      expect(target).not.toMatch(
        /\/(?:MarketingHomePage|WorkbenchPage|StandaloneFilePreviewPage)\.vue$/u
      );
  });

  it('shares the Conversation lifecycle adapter without duplicating the generic Watch coordinator', () => {
    const coordinator = `${root}/src/service/workbench-watch-coordinator.ts`;
    for (const target of dependencies(coordinator))
      expect(target).not.toMatch(/\/conversation-[^/]+$/u);
    expect(read(coordinator)).not.toMatch(/\/api\//u);
    expect(dependencies(`${root}/src/service/conversation-watch-coordinator.ts`)).toContain(
      `${root}/src/service/workbench-watch-coordinator.js`
    );
    expectSharedEntry('conversation-watch-coordinator');
  });

  it('exports the shared realtime connection', () => {
    expectSharedEntry('live');
  });

  it('shares Workspace subscriptions and leases without importing enterprise ownership models', () => {
    expectSharedEntry('watch-lease');
    expect(dependencies(expectSharedEntry('workspace-watch'))).not.toContain(
      `${root}/src/model/workbench.js`
    );
  });

  it('shares native Session observation and models while keeping resource ownership and navigation private', () => {
    expectSharedEntry('conversation-segments');
    expectTypeOf<Extract<keyof Core.Workspace, 'ownership' | 'ownerOrganizationId'>>().toBeNever();
    expectTypeOf<Enterprise.Workspace>().toExtend<Core.Workspace>();
    expectTypeOf<{ ownerType: 'ORGANIZATION'; ownerOrganizationId: number }>().toExtend<
      Enterprise.Workspace['ownership']
    >();
    expectTypeOf<Enterprise.Session>().toEqualTypeOf<Core.Session>();
    expectTypeOf<Enterprise.ConversationTurn>().toEqualTypeOf<Core.ConversationTurn>();
    for (const target of dependencies(expectSharedEntry('session-watch-controller')))
      expect(target).not.toMatch(/\/conversation-(?:template|workspace|watch)-/u);
  });

  it('keeps conversation and Run projection plus workspace caches in the public dependency graph', () => {
    for (const entry of [
      'run-state',
      'conversation-state',
      'conversation-projection',
      'workspace-cache'
    ]) {
      const file = expectSharedEntry(entry);
      for (const target of dependencies(file))
        expect(target, file).not.toMatch(
          /\/conversation-(?:workspace|directory|project|snapshot)-/u
        );
      expect(read(file), file).not.toMatch(/\/api\//u);
    }
    expectSharedEntry('conversation-history');
  });

  it('exports shared Composer state and public version gates', () => {
    for (const entry of [
      'runner-profile',
      'runner-interaction',
      'composer-configuration',
      'composer-controller',
      'composer-queue',
      'composer-skills',
      'file-reference',
      'quick-prompts',
      'composer-interaction'
    ])
      expectSharedEntry(entry);
    expectSharedEntry('node-features');
  });

  it('exports shared draft, paging, refresh and skill state', () => {
    for (const entry of [
      'session-paging',
      'session-draft',
      'snapshot-refresh',
      'skill-tokens',
      'effective-skills'
    ])
      expectSharedEntry(entry);
  });

  it('keeps selection recovery independent of routing and Conversation services', () => {
    for (const name of [
      'workbench-navigation-service',
      'workbench-navigation-watch-service',
      'workbench-selection-persistence-service'
    ]) {
      const file = `${root}/src/service/${name}.ts`;
      for (const target of dependencies(file)) {
        expect(target, file).not.toMatch(/\/conversation[^/]*$/u);
        // Navigation consumes the public route type; recovery does not own routing.
        if (name !== 'workbench-navigation-service')
          expect(target, file).not.toMatch(
            /\/(?:workbench-route(?:-service)?|route-service)(?:\.[jt]s)?$/u
          );
      }
    }
    expectSharedEntry('route-service');
    expect(dependencies(`${root}/src/service/workbench-route-service.ts`)).toContain(
      `${root}/src/service/workbench-selection-persistence-service.js`
    );
    expectSharedEntry('workbench-route');
    expect(dependencies('ee/web/src/util/workbench-route.ts')).toContain(
      '@myagentroam/web-core/workbench-route'
    );
    expectSharedEntry('view-watch');
    expect(dependencies('ee/web/src/service/workbench-navigation-service.ts')).toContain(
      '@myagentroam/web-core/navigation'
    );
  });

  it('keeps Workspace selection, tree and cache controllers public without product page identifiers', () => {
    for (const entry of [
      'workspace-tabs',
      'workspace-tree',
      'session-selection',
      'workspace-cache-controller'
    ])
      expectSharedEntry(entry);
    type SelectionOptions = Parameters<typeof createWorkbenchWorkspaceSelectionService>[0];
    expectTypeOf<
      Extract<keyof SelectionOptions | keyof WorkbenchWorkspaceTreeControllerOptions, 'view'>
    >().toBeNever();
    for (const entry of ['workspace-selection', 'workspace-tree-controller']) {
      const file = expectSharedEntry(entry);
      for (const target of dependencies(file))
        expect(target, file).not.toMatch(/\/workbench-(?:navigation-service|route)\.js$/u);
    }
  });

  it('keeps base state independent of the host navigation implementation', () => {
    const imports = dependencies(`${root}/src/service/workbench-base-state-service.ts`);
    expect(imports).not.toContain(`${root}/src/service/workbench-navigation-service.js`);
  });

  it('keeps the ordinary execution transaction chain public without enterprise copies', () => {
    for (const entry of ['approval', 'workspace-queue', 'session-message', 'user-input']) {
      const file = expectSharedEntry(entry);
      for (const target of dependencies(file))
        expect(target, file).not.toMatch(
          /\/conversation-(?:workspace|directory|project|snapshot)-/u
        );
    }
  });

  it('exports the shared context command, plan and run controls', () => {
    expectSharedEntry('context-command');
    expectSharedEntry('plan');
    expectSharedEntry('run-control');
  });

  it('keeps shared submission and attachment services independent of the Hosted domain', () => {
    for (const entry of [
      'submission',
      'composer-attachments',
      'attachment-drag',
      'attachment-input',
      'composer-paste'
    ]) {
      const file = expectSharedEntry(entry);
      for (const target of dependencies(file))
        expect(target, file).not.toMatch(/\/conversation[^/]*$/u);
    }
  });

  it('composes the single public Terminal UI without presentation dependencies', () => {
    for (const name of ['TerminalDock', 'TerminalTabView']) {
      const file = `${root}/src/view/terminal/${name}.vue`;
      for (const target of dependencies(file))
        expect(target, file).not.toMatch(/\/workbench-presentation(?:\.js)?$/u);
    }
    expect(dependencies(`${root}/src/view/workbench/WorkbenchSurface.vue`)).toContain(
      `${root}/src/view/terminal/TerminalDock.vue`
    );
  });

  it('keeps workspace registration state and directory UI public with narrow ownership extensions', () => {
    expectTypeOf<
      Extract<
        keyof WorkspaceRegistrationInput,
        'ownerOrganizationId' | 'ownerType' | 'nodeOwnership'
      >
    >().toBeNever();
    const wrapper = dependencies('ee/web/src/view/workspace/WorkspaceRegistrationPicker.vue');
    expect(wrapper).toContain('@myagentroam/web-core/WorkspaceRegistrationPicker.vue');
  });

  it('exports history and realtime services and keeps the Terminal client in Core', () => {
    for (const entry of ['conversation-paging', 'conversation-realtime']) expectSharedEntry(entry);
    expect(dependencies(`${root}/src/view/terminal/TerminalTabView.vue`)).toContain(
      `${root}/src/service/terminal-service.js`
    );
  });
});
