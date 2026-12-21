import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { consoleKeyboardShortcutService } from '../../packages/web-core/src/service/console-keyboard-shortcut-service.js';
import { createConversationTemplateService } from '../../ee/web/src/service/conversation-template-service.js';
import { createWorkbenchPageController } from '../../packages/web-core/src/service/workbench-page-controller.js';
import { createWorkbenchNavigationService } from '../../ee/web/src/service/workbench-navigation-service.js';
import { renderComponent } from '../../packages/web-core/test/unit/support/component-renderer.js';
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
function expectSharedEntry(path: string, entry: string): void {
  expect(existsSync(path)).toBe(false);
  const manifest = JSON.parse(read(`${root}/package.json`));
  const target: unknown = manifest.exports[`./${entry}`];
  expect(typeof target).toBe('string');
  expect(existsSync(`${root}/${target}`)).toBe(true);
}
describe('single shared Web implementation', () => {
  it('builds the private Web Core from source in the product without a separate library bundle', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    expect(manifest.private).toBe(true);
    expect(manifest.exports).not.toHaveProperty(['./ImageGenerationManagement.vue']);
    expect(
      Object.values(manifest.exports).every(
        (path) => typeof path === 'string' && /^\.\/(src|scripts)\//u.test(path)
      )
    ).toBe(true);
    for (const target of Object.values<string>(manifest.exports)) {
      expect(existsSync(`${root}/${target}`), target).toBe(true);
    }
    expect(manifest.scripts.build).toContain('vue-tsc -p tsconfig.json --noEmit');
    expect(manifest.scripts.build).not.toContain('vite build');
    expect(manifest.scripts['build:library']).toContain('vite build');
  });

  it('shares complete model, credential and connector flows with private ownership and grant extensions', () => {
    const page = read(`${root}/src/view/settings/MarAgentModelManagementPage.vue`);
    expect(page).not.toMatch(
      /props\.edition|props\.role|\/api\/organizations|\/api\/resource-grants|ownerOrganizationId/u
    );
    for (const slot of [
      'credential-ownership',
      'model-actions',
      'model-access-column',
      'model-access-details',
      'model-extensions'
    ]) {
      expect(page).toContain(`name="${slot}"`);
    }
    const adapter = read('ee/web/src/view/settings/MarAgentModelManagementPage.vue');
    expect(adapter).toContain('@myagentroam/web-core/MarAgentModelManagementPage.vue');
    expect(adapter).toContain('ModelGrantExtension');
    expect(adapter).toContain('createModelCredentialOwnershipService');
    expect(adapter).not.toMatch(/CodexLoginAttemptPoller|\/api\/admin\/mar-agent/u);
    expect(existsSync('ee/web/src/view/settings/ConnectorManagement.vue')).toBe(false);
    expectSharedEntry(
      'ee/web/src/service/codex-credential-management-service.ts',
      'codex-credential-management'
    );
  });

  it('uses public Skill and MCP source pages with ownership-only enterprise adapters', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const name of ['SkillSourceManagementPage', 'McpSourceManagementPage']) {
      expect(manifest.exports[`./${name}.vue`]).toBe(`./src/view/skill/${name}.vue`);
      expect(read(`${root}/src/view/skill/${name}.vue`)).not.toMatch(
        /@\/|ORGANIZATION|ENTERPRISE|organizationId/u
      );
      const adapter = read(`ee/web/src/view/skill/${name}.vue`);
      expect(adapter).toContain(`@myagentroam/web-core/${name}.vue`);
      expect(adapter).toContain('createCatalogOwnershipService');
      expect(adapter).not.toContain('<el-table');
      expect(adapter).not.toContain('check-update');
    }
  });

  it('shares secret and system configuration pages while keeping organization and audit extensions private', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const name of [
      'EnvironmentSecretManager',
      'SecretManagementPage',
      'SystemConfigurationPage'
    ]) {
      expect(manifest.exports[`./${name}.vue`]).toBe(`./src/view/settings/${name}.vue`);
      expect(read(`${root}/src/view/settings/${name}.vue`)).not.toMatch(
        /@\/|organizationId|ORGANIZATION|ENTERPRISE|audit-retention|auditRetentionDays/u
      );
      const host = read(`ee/web/src/view/settings/${name}.vue`);
      expect(host).toContain(`@myagentroam/web-core/${name}.vue`);
      expect(host).not.toContain('<el-table');
    }
    expect(read('ee/web/src/service/environment-secret-service.ts')).toContain(
      '@myagentroam/web-core/environment-secrets'
    );
    expect(read(`${root}/src/service/environment-secret-service.ts`)).not.toMatch(
      /organizationId|visibility|ORGANIZATION|ENTERPRISE/u
    );
    expect(read('ee/web/src/view/settings/SystemConfigurationPage.vue')).toContain(
      "key: 'audit-retention'"
    );
    expectSharedEntry('ee/web/src/service/management-url-service.ts', 'management-url');
  });

  it('uses public workbench shell components with host-supplied management IDs and version', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const [directory, name] of [
      ['workbench', 'WorkbenchHeader'],
      ['workbench', 'WorkbenchNavigation'],
      ['workbench', 'WebPerformanceIndicator'],
      ['workspace', 'WorkspaceTree'],
      ['workspace', 'WorkspaceTabs'],
      ['workspace', 'WorkspaceSessionList'],
      ['workspace', 'WorkspaceSessionCleanupDialog']
    ]) {
      expect(existsSync(`ee/web/src/view/${directory}/${name}.vue`)).toBe(false);
      expect(manifest.exports[`./${name}.vue`]).toBe(`./src/view/${directory}/${name}.vue`);
      expect(read(`${root}/src/view/${directory}/${name}.vue`)).not.toMatch(
        /@\/|@myagentroam-enterprise|__MAR_WEB_VERSION__|ownerOrganizationId|\/api\/organizations/u
      );
    }
    expect(read(`${root}/src/view/workbench/WorkbenchNavigation.vue`)).toContain(
      'readonly webVersion: string'
    );
    expect(read(`${root}/src/service/mcp-center-service.ts`)).not.toMatch(
      /ENTERPRISE|ORGANIZATION|PERSONAL/u
    );
    expectSharedEntry('ee/web/src/service/mcp-center-service.ts', 'mcp-center');
    expectSharedEntry('ee/web/src/view/skill/McpCenterPanel.vue', 'McpCenterPanel.vue');
  });

  it('shares the Conversation client while keeping template management and Server admission private', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const [file, entry] of [
      ['conversation-entry-service', 'conversation-entry'],
      ['conversation-workspace-service', 'conversation-workspace'],
      ['conversation-file-preview-service', 'conversation-file-preview'],
      ['conversation-file-tree-service', 'conversation-file-tree'],
      ['workbench-clock-service', 'workbench-clock']
    ]) {
      expect(manifest.exports[`./${entry}`]).toBe(`./src/service/${file}.ts`);
      expect(existsSync(`ee/web/src/service/${file}.ts`)).toBe(false);
      expect(read(`${root}/src/service/${file}.ts`)).not.toMatch(
        /@myagentroam-enterprise|ConversationTemplateService|conversation-template-service|\/api\/admin\/|resource-grants/u
      );
    }
    for (const name of [
      'ConversationMessageComposer',
      'ConversationEntryPage',
      'ConversationWorkspacePage'
    ]) {
      expect(manifest.exports[`./${name}.vue`]).toBe(`./src/view/conversation/${name}.vue`);
      expect(existsSync(`ee/web/src/view/conversation/${name}.vue`)).toBe(false);
      expect(read(`${root}/src/view/conversation/${name}.vue`)).not.toMatch(
        /from ['"]@\/|@myagentroam-enterprise|new WebSocket|\/api\/admin\//u
      );
    }
    const templateManagement = read('ee/web/src/service/conversation-template-service.ts');
    expect(templateManagement).toContain('@myagentroam/web-core/conversation-template-management');
    const commonTemplateManagement = read(`${root}/src/service/conversation-template-service.ts`);
    expect(commonTemplateManagement).not.toContain('/api/resource-grants');
    expect(read('packages/web-core/src/view/workbench/WorkbenchSurface.vue')).toContain(
      '../../view/conversation/ConversationWorkspacePage.vue'
    );
  });

  it('routes template lists and enterprise grants through the supplied client', async () => {
    const grant = {
      id: 'grant-1',
      resourceType: 'TEMPLATE',
      templateId: 'template-1',
      targetType: 'ORGANIZATION',
      targetOrganizationId: 2,
      grantScopeOrganizationId: 1,
      createdByUserId: 3,
      createdAt: 1
    };
    const requests: string[] = [];
    const service = createConversationTemplateService(async (path) => {
      const url = new URL(path, 'https://console.test');
      requests.push(url.pathname);
      if (url.pathname === '/api/resource-grants') {
        expect(url.searchParams.getAll('resourceType')).toEqual(['TEMPLATE']);
        expect(url.searchParams.getAll('templateId')).toEqual([grant.templateId]);
        return { grants: [grant] } as never;
      }
      return { templates: [] } as never;
    });
    await expect(service.listAvailable()).resolves.toEqual([]);
    await expect(service.listAdmin()).resolves.toEqual([]);
    await expect(service.listGrants(grant.templateId)).resolves.toEqual([grant]);
    expect(requests).toEqual([
      '/api/conversation-templates',
      '/api/admin/conversation-templates',
      '/api/resource-grants'
    ]);
  });

  it('shares Conversation views, rendering and scroll/image state without private implementation copies', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const name of [
      'ConversationHeader',
      'ConversationScroll',
      'ConversationTimeline',
      'ImagePreviewDialogs',
      'AgentMarkdown'
    ]) {
      const view = `src/view/conversation/${name}.vue`;
      expect(existsSync(`ee/web/${view}`)).toBe(false);
      if (name === 'AgentMarkdown') {
        expect(existsSync('ee/web/src/view/common/AgentMarkdown.vue')).toBe(false);
        expect(manifest.exports['./AgentMarkdown.vue']).toBeUndefined();
        expect(read(`${root}/src/view/conversation/ConversationTimeline.vue`)).toContain(
          "import AgentMarkdown from './AgentMarkdown.vue'"
        );
      } else {
        expect(manifest.exports[`./${name}.vue`]).toBe(`./${view}`);
      }
      expect(read(`${root}/${view}`)).not.toMatch(
        /from ['"]@\/|@myagentroam-enterprise|fetch\(|new WebSocket|PageController/u
      );
    }
    for (const [file, entry] of [
      ['service/conversation-scroll-service', 'conversation-scroll'],
      ['service/conversation-image-service', 'conversation-images'],
      ['util/conversation-presentation', 'conversation-presentation'],
      ['util/conversation-domain', 'conversation-domain']
    ]) {
      expect(existsSync(`ee/web/src/${file}.ts`)).toBe(false);
      expect(manifest.exports[`./${entry}`]).toBe(`./src/${file}.ts`);
    }
    const window = read(`${root}/src/view/conversation/ConversationWindow.vue`);
    expect(window).toContain('./ConversationTimeline.vue');
    expect(window).toContain('./ConversationScroll.vue');
    expect(window).not.toContain('ConversationHeader');
    expect(read(`${root}/src/view/conversation/ConversationWorkspacePage.vue`)).toContain(
      '<ConversationMessageComposer'
    );
    for (const adapter of [
      'workbench/WorkspaceSessionPane',
      'conversation/ConversationMessageComposer'
    ]) {
      const source = read(`${root}/src/view/${adapter}.vue`);
      expect(source).toContain('<ConversationWindow');
      expect(source).not.toMatch(
        /<(ConversationTimeline|ConversationScroll|ConversationComposer)\b/u
      );
    }
    expect(read(`${root}/src/util/workbench-presentation.ts`)).toContain(
      "export { absoluteMessageTime } from './conversation-presentation.js'"
    );
    expect(existsSync('ee/web/src/util/workbench-presentation.ts')).toBe(false);
  });

  it('assembles independent Workspace tools with page-owned subscriptions', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    expect(existsSync(`${root}/src/view/workspace/WorkspaceInspector.vue`)).toBe(false);
    expect(manifest.exports['./WorkspaceInspector.vue']).toBeUndefined();
    const surface = read(`${root}/src/view/workbench/WorkbenchSurface.vue`);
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
          ? read(`${root}/src/view/workspace/WorkspaceSearchPanel.vue`)
          : surface;
      expect(host).toContain(`<${name}`);
      expect(read(`${root}/src/view/workspace/${name}.vue`)).not.toMatch(
        /from ['"]@\/|@myagentroam-enterprise|Conversation(?:Directory|Workspace|Project(?!ion)|Snapshot\b)|new WebSocket|createWorkspaceWatchService|createSessionWatchService/u
      );
    }
    expectSharedEntry('ee/web/src/util/trailing-task.ts', 'trailing-task');
    const presentation = read(`${root}/src/util/workbench-presentation.ts`);
    expect(presentation).toContain('./file-presentation.js');
    expect(presentation).not.toMatch(/function (?:currentChangesBranch|fileSizeLabel)\(/u);
  });

  it('shares file preview, editing and Diff views without private implementation copies', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const name of [
      'GitDiffViewer',
      'CodeFileEditor',
      'MarkdownFilePreview',
      'PdfFilePreview',
      'InlineFindBar',
      'StandaloneFilePreviewPage'
    ]) {
      expect(existsSync(`ee/web/src/view/workspace/${name}.vue`)).toBe(false);
      const target =
        name === 'CodeFileEditor'
          ? './src/view/workspace/code-file-editor.ts'
          : `./src/view/workspace/${name}.vue`;
      expect(manifest.exports[`./${name}.vue`]).toBe(target);
      const source = read(`${root}/${target}`);
      if (name === 'CodeFileEditor') {
        expect(source).toContain("export { default } from '@myagentroam/code-editor/editor'");
        expect(existsSync(`${root}/src/view/workspace/CodeFileEditor.vue`)).toBe(false);
      }
      expect(source).not.toMatch(
        /from ['"]@\/|enterprise-web|Conversation(?:Directory|Workspace|Project(?!ion)|Snapshot\b)|\/api\/conversations/u
      );
    }
    expect(read('ee/web/src/bootstrap.ts')).toContain(
      '@myagentroam/web-core/StandaloneFilePreviewPage.vue'
    );
    for (const [file, componentImport] of [
      [
        `${root}/src/view/workspace/WorkspaceFileWorkbench.vue`,
        "import WorkspaceTextFilePage from './WorkspaceTextFilePage.vue';"
      ],
      [
        `${root}/src/view/conversation/ConversationWorkspacePage.vue`,
        "import WorkspaceTextFilePage from '../workspace/WorkspaceTextFilePage.vue';"
      ]
    ]) {
      expect(read(file!)).toContain(componentImport!);
    }
    for (const [path, entry] of [
      ['service/file-editor-preference-service', 'file-editor-preference'],
      ['service/markdown-preview-preference-service', 'markdown-preview-preference'],
      ['util/file-preview', 'file-preview'],
      ['util/markdown-preview', 'markdown-preview'],
      ['util/mobile-preview-pinch-zoom', 'mobile-preview-pinch-zoom']
    ]) {
      expect(existsSync(`ee/web/src/${path}.ts`)).toBe(false);
      expect(manifest.exports[`./${entry}`]).toBe(`./src/${path}.ts`);
    }
  });

  it('shares file navigation, icon preferences and local assets without private copies', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const [name, folder] of [
      ['FileTypeIcon', 'workspace'],
      ['WorkspaceFileTree', 'workspace'],
      ['QuickOpenDialog', 'workspace'],
      ['ComposerReferencePicker', 'composer']
    ]) {
      expect(existsSync(`ee/web/src/view/${folder}/${name}.vue`)).toBe(false);
      expect(manifest.exports[`./${name}.vue`]).toBe(`./src/view/${folder}/${name}.vue`);
    }
    expect(existsSync('ee/web/src/icon-themes')).toBe(false);
    expectSharedEntry(
      'ee/web/src/service/icon-theme-preference-service.ts',
      'icon-theme-preference'
    );
    expectSharedEntry('ee/web/src/service/workspace-file-tree-service.ts', 'workspace-file-tree');
    expect(read(`${root}/src/view/workspace/WorkspaceFilesPanel.vue`)).toContain(
      './WorkspaceFileTree.vue'
    );
    expect(read('packages/web-core/src/view/workspace/WorkspaceRegistrationPicker.vue')).toContain(
      "import FileTypeIcon from '../workspace/FileTypeIcon.vue'"
    );
    expect(read('packages/web-core/src/view/workbench/WorkbenchPage.vue')).toContain(
      '../../view/workspace/QuickOpenDialog.vue'
    );
    expect(read('packages/web-core/src/view/workbench/WorkspaceSessionPane.vue')).toContain(
      '../composer/ComposerReferencePicker.vue'
    );
    expect(read('mar-web-console/vite.config.ts')).toContain(
      '@myagentroam/web-core/build/third-party-notices'
    );
    expect(JSON.parse(read('mar-web-console/package.json')).devDependencies).toMatchObject({
      '@myagentroam/web-core': 'workspace:*'
    });
    expect(read('mar-web-console/vite.config.ts')).not.toContain('ee/web/src/icon-themes');
    expect(read(`${root}/vite.config.mts`)).toContain('thirdPartyNoticesPlugin');
  });

  it('composes the same public Composer views in Workspace sessions and Conversations', () => {
    const components = [
      'ConversationComposer',
      'ComposerToolbar',
      'ComposerQueue',
      'ComposerAttachments',
      'ComposerCommandPicker'
    ];
    const manifest = JSON.parse(read(`${root}/package.json`));
    const surface = read('packages/web-core/src/view/workbench/WorkbenchSurface.vue');
    const pane = read('packages/web-core/src/view/workbench/WorkspaceSessionPane.vue');
    expect(surface).toContain('./WorkspaceSessionPane.vue');
    for (const name of components) {
      expect(existsSync(`ee/web/src/view/composer/${name}.vue`)).toBe(false);
      expect(manifest.exports[`./${name}.vue`]).toBe(`./src/view/composer/${name}.vue`);
      const owner =
        name === 'ConversationComposer'
          ? read(`${root}/src/view/conversation/ConversationWindow.vue`)
          : pane;
      expect(owner).toContain(`../composer/${name}.vue`);
      const source = read(`${root}/src/view/composer/${name}.vue`);
      expect(source).not.toMatch(/PageController|fetch\(|new WebSocket|from ['"]@\//u);
    }
    expect(read(`${root}/src/view/conversation/ConversationMessageComposer.vue`)).toContain(
      './ConversationWindow.vue'
    );
  });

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

  it('builds public pages without enterprise imports, messages or API clients', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    expect(manifest.name).toBe('@myagentroam/web-core');
    expect(manifest.dependencies['@myagentroam/protocol']).toBe('workspace:*');
    const inspect = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) inspect(path);
        else if (/\.(?:ts|vue)$/u.test(path)) {
          const text = read(path);
          expect(text).not.toMatch(
            /@myagentroam-enterprise|packages\/enterprise-|\/api\/(?:oauth|organizations|enterprise|license|resource-grants)|enterpriseLogin|orEnterprise/u
          );
          expect(text).not.toMatch(/from ['"]@\//u);
        }
      }
    };
    inspect(`${root}/src`);
  });

  it('keeps ordinary page services and presentation in the public implementation', () => {
    const entries = {
      'service/workspace-session-service': 'workspace-session',
      'service/workbench-page-lifecycle-service': 'page-lifecycle',
      'service/workbench-event-projection-service': 'event-projection',
      'service/web-performance-diagnostic-service': 'performance-diagnostics',
      'service/workbench-capability-service': 'capability-service',
      'service/workbench-entity-service': 'entity-service',
      'service/workbench-entity-controller': 'entity-controller',
      'service/workbench-presentation-state-service': 'presentation-state',
      'service/workbench-page-interaction-service': 'page-interaction',
      'service/workbench-new-session-controller': 'new-session-controller',
      'service/runner-usage-service': 'runner-usage',
      'util/workbench-presentation': 'workbench-presentation',
      'util/workbench-guards': 'workbench-guards',
      'util/session-list': 'session-list'
    };
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const [name, entry] of Object.entries(entries)) {
      expect(existsSync(`ee/web/src/${name}.ts`)).toBe(false);
      expect(manifest.exports[`./${entry}`]).toBe(`./src/${name}.ts`);
      expect(read(`${root}/src/${name}.ts`)).not.toMatch(
        /@\/|@myagentroam-enterprise|\/api\/organizations|ownerOrganizationId|ENTERPRISE_LICENSE/u
      );
    }
  });

  it('uses one public notification, upload and update client implementation', () => {
    const manifest = JSON.parse(read(`${root}/package.json`));
    for (const [name, entry] of [
      ['workbench-notification-service', 'notifications'],
      ['workbench-notification-navigation-service', 'notification-navigation'],
      ['workspace-upload-service', 'workspace-upload'],
      ['pwa-application-service', 'pwa-application']
    ]) {
      expect(existsSync(`ee/web/src/service/${name}.ts`)).toBe(false);
      expect(manifest.exports[`./${entry}`]).toBe(`./src/service/${name}.ts`);
    }
    expect(existsSync('ee/web/src/view/workbench/WorkbenchActivityCenter.vue')).toBe(false);
    expect(read(`${root}/src/view/workbench/WorkbenchNavigation.vue`)).toContain(
      './WorkbenchActivityCenter.vue'
    );
  });

  it('keeps enterprise page assembly limited to explicit shared page extensions', () => {
    const controller = read('ee/web/src/service/workbench-page-controller.ts');
    expect(controller).toContain('@myagentroam/web-core/page-controller');
    expect(controller).not.toContain('createWorkspaceWatchService');
    const surface = read('ee/web/src/view/workbench/WorkbenchSurface.vue');
    expect(surface).toContain('@myagentroam/web-core/WorkbenchSurface.vue');
    expect(surface).toContain('#workspace-registration');
    expect(surface).toContain('#management-notice');
    const page = read('ee/web/src/view/workbench/WorkbenchPage.vue');
    expect(page).toContain('@myagentroam/web-core/WorkbenchPage.vue');
    expect(page).toContain('EnterpriseLoginExtension');
  });

  it('uses shared gates and a private OAuth extension instead of duplicate login pages', () => {
    expect(existsSync('ee/web/src/view/auth/LoginPage.vue')).toBe(false);
    expect(existsSync('ee/web/src/view/auth/PasswordGate.vue')).toBe(false);
    expect(read('packages/web-core/src/view/workbench/WorkbenchPage.vue')).toContain(
      '../../view/LoginPage.vue'
    );
    expect(read(`${root}/src/view/LoginPage.vue`)).toContain('<slot name="identity-extension"');
    expect(read('ee/web/src/view/auth/EnterpriseLoginExtension.vue')).toContain(
      '/api/oauth/providers'
    );
    expect(read('ee/web/src/service/admin-auth-service.ts')).not.toContain("'/api/auth/login'");
  });

  it('shares locale and registry mechanisms but keeps product page IDs and messages private', () => {
    expect(read(`${root}/src/service/management-composition.ts`)).not.toMatch(
      /['"](?:organizations|users|oauth|audit|conversation-templates)['"]/u
    );
    expect(existsSync('ee/web/src/view/settings/SystemInformationPage.vue')).toBe(false);
    expect(read(`${root}/src/view/SystemInformationPage.vue`)).not.toMatch(/license|License/u);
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
      rendered?.unmount();
      vi.unstubAllGlobals();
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
      { id: target.nodeId, connected: false, disabled: false }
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
    expect(fetchMock).toHaveBeenCalledWith('/api/pending', expect.anything());
    expect(fetchMock).toHaveBeenCalledWith('/api/unauthenticated', expect.anything());
    resolveUnauthenticated(Response.json({ error: 'UNAUTHENTICATED' }, { status: 401 }));
    await unauthenticatedRejected;
    expect(page.identity.admin.authenticated).toBe(false);
    expect(page.identity.csrfToken).toBe('');
    expect(page.interactions.quickOpenVisible).toBe(false);

    resolvePending(Response.json({ completed: true }));
    await pendingRejected;
    expect(page.identity.admin.authenticated).toBe(false);
  });

  it('uses the shared shell, bootstrap and styles rather than a second application implementation', () => {
    expect(existsSync('ee/web/src/App.vue')).toBe(false);
    const bootstrap = read('ee/web/src/bootstrap.ts');
    expect(bootstrap).toContain("from '@myagentroam/web-core/bootstrap'");
    expect(bootstrap).not.toMatch(/createApp|app\.mount|serviceWorker\.register/u);
    expectSharedEntry('ee/web/src/service/theme-preference-service.ts', 'theme');
    expect(existsSync('ee/web/src/styles.css')).toBe(false);
    expect(read(`${root}/src/App.vue`)).not.toMatch(
      /MarketingHomePage|WorkbenchPage|StandaloneFilePreviewPage/u
    );
  });

  it('shares the Conversation lifecycle adapter without duplicating the generic Watch coordinator', () => {
    const common = read(`${root}/src/service/workbench-watch-coordinator.ts`);
    expect(common).not.toMatch(/hosted|Hosted|conversation-templates|\/api\//u);
    const adapter = read(`${root}/src/service/conversation-watch-coordinator.ts`);
    expect(adapter).toContain("from './workbench-watch-coordinator.js'");
    expectSharedEntry(
      'ee/web/src/service/workbench-watch-coordinator.ts',
      'conversation-watch-coordinator'
    );
  });

  it('reuses the public realtime connection without a second enterprise socket implementation', () => {
    expectSharedEntry('ee/web/src/service/workbench-live-service.ts', 'live');
  });

  it('shares Workspace subscriptions and leases without importing enterprise ownership models', () => {
    expectSharedEntry('ee/web/src/service/workspace-watch-service.ts', 'workspace-watch');
    expectSharedEntry('ee/web/src/service/watch-lease-lifecycle-service.ts', 'watch-lease');
    expect(read(`${root}/src/service/workspace-watch-service.ts`)).not.toMatch(
      /ownership|ORGANIZATION|ownerOrganizationId|model\/workbench/u
    );
  });

  it('shares native Session observation and models while keeping resource ownership and navigation private', () => {
    expectSharedEntry(
      'ee/web/src/service/workbench-session-watch-controller.ts',
      'session-watch-controller'
    );
    expectSharedEntry('ee/web/src/util/conversation-segments.ts', 'conversation-segments');
    expect(read(`${root}/src/model/workbench.ts`)).not.toMatch(
      /ownership|ORGANIZATION|ownerOrganizationId|ManagementSection|WorkbenchView/u
    );
    const enterpriseModel = read('ee/web/src/model/workbench.ts');
    expect(enterpriseModel).toContain('Workspace extends CoreWorkspace');
    expect(enterpriseModel).toContain("ownerType: 'ORGANIZATION'");
    expect(enterpriseModel).not.toContain('interface Session');
    expect(enterpriseModel).not.toContain('interface ConversationTurn');
    expect(read(`${root}/src/service/workbench-session-watch-controller.ts`)).not.toMatch(
      /hosted|Hosted|conversation-templates/u
    );
    for (const locale of ['en-US', 'zh-CN']) {
      expect(read(`ee/web/src/i18n/messages.generated.${locale}.ts`)).not.toMatch(
        /'sessionPresentation\.[^']+':/u
      );
    }
  });

  it('keeps conversation and Run projection plus workspace caches in the public dependency graph', () => {
    for (const [file, entry] of [
      ['run-service', 'run-state'],
      ['conversation-state-service', 'conversation-state'],
      ['conversation-projection-service', 'conversation-projection'],
      ['workspace-view-cache-service', 'workspace-cache']
    ]) {
      expectSharedEntry(`ee/web/src/service/${file}.ts`, entry!);
      expect(read(`${root}/src/service/${file}.ts`)).not.toMatch(
        /Conversation(?:Directory|Workspace|Project(?!ion)|Snapshot\b)|\/api\/|ownerOrganizationId/u
      );
    }
    expectSharedEntry('ee/web/src/util/conversation-history.ts', 'conversation-history');
  });

  it('shares Composer state and public version gates without including enterprise features', () => {
    for (const [file, entry] of [
      ['runner-profile-service', 'runner-profile'],
      ['runner-interaction-service', 'runner-interaction'],
      ['composer-configuration-service', 'composer-configuration'],
      ['workbench-composer-controller', 'composer-controller'],
      ['composer-queue-service', 'composer-queue'],
      ['composer-skill-service', 'composer-skills'],
      ['file-reference-service', 'file-reference'],
      ['quick-prompt-service', 'quick-prompts'],
      ['workbench-composer-interaction-controller', 'composer-interaction']
    ]) {
      expectSharedEntry(`ee/web/src/service/${file}.ts`, entry!);
    }
    expectSharedEntry('ee/web/src/util/node-features.ts', 'node-features');
    for (const locale of ['en-US', 'zh-CN']) {
      expect(read(`ee/web/src/i18n/messages.generated.${locale}.ts`)).not.toMatch(
        /'(?:runnerProfileService|workbenchComposerController)\.[^']+':/u
      );
    }
  });

  it('reuses public draft, paging, refresh and skill state without private implementations', () => {
    for (const [file, entry] of [
      ['workspace-session-paging-service', 'session-paging'],
      ['session-draft-service', 'session-draft'],
      ['session-snapshot-refresh-service', 'snapshot-refresh'],
      ['composer-skill-token-service', 'skill-tokens'],
      ['effective-workspace-skill-service', 'effective-skills']
    ]) {
      expectSharedEntry(`ee/web/src/service/${file}.ts`, entry!);
    }
    expect(read(`${root}/src/service/workbench-workspace-selection-service.ts`)).not.toMatch(
      /ownership|Organization|Hosted/u
    );
  });

  it('keeps neutral selection recovery separate from public routes and private management identifiers', () => {
    const privateManagement = /['"](?:organizations|users|oauth|audit|conversation-templates)['"]/u;
    const conversationDependency = /['"][^'"\s]*\/conversation[^'"\s]*['"]/u;
    const routeDependency =
      /['"][^'"\s]*\/(?:workbench-route(?:-service)?|route-service)(?:\.[jt]s)?['"]/u;
    const navigation = read(`${root}/src/service/workbench-navigation-service.ts`);
    // Public navigation can present the Conversation page without owning its domain or parsing routes.
    expect(navigation).not.toMatch(privateManagement);
    expect(navigation).not.toMatch(conversationDependency);
    expect(navigation).not.toMatch(/parseWorkbenchRoute/u);

    for (const file of [
      'workbench-navigation-watch-service',
      'workbench-selection-persistence-service'
    ]) {
      const neutral = read(`${root}/src/service/${file}.ts`);
      expect(neutral, file).not.toMatch(privateManagement);
      expect(neutral, file).not.toMatch(conversationDependency);
      expect(neutral, file).not.toMatch(routeDependency);
      expect(neutral, file).not.toMatch(
        /Conversation|conversation|['"]conversations['"]|parseWorkbenchRoute/u
      );
    }
    expectSharedEntry('ee/web/src/service/workbench-route-service.ts', 'route-service');
    expect(read(`${root}/src/service/workbench-route-service.ts`)).toContain(
      "from './workbench-selection-persistence-service.js'"
    );
    expect(read(`${root}/src/util/workbench-route.ts`)).not.toMatch(
      /MANAGEMENT_SECTIONS|organizations|users|oauth|audit/u
    );
    expect(read('ee/web/src/util/workbench-route.ts')).toContain(
      '@myagentroam/web-core/workbench-route'
    );
    expectSharedEntry('ee/web/src/service/workbench-navigation-watch-service.ts', 'view-watch');
    expect(read('ee/web/src/service/workbench-navigation-service.ts')).toContain(
      '@myagentroam/web-core/navigation'
    );
  });

  it('has one Workspace identity and no independently selectable foreground Node', () => {
    const selection = read(`${root}/src/service/workbench-workspace-selection-service.ts`);
    expect(selection).toContain('workspaceTarget');
    expect(selection).not.toMatch(/selectedNodeId|selectedWorkspaceId/u);
    expect(read(`${root}/src/service/workbench-workspace-tree-controller.ts`)).not.toMatch(
      /CrossNode|selectNode/u
    );
    const exports = JSON.parse(read(`${root}/package.json`)).exports;
    expect(exports).not.toHaveProperty('./node-selection');
    const navigation = read(`${root}/src/view/workspace/WorkspaceTree.vue`);
    expect(navigation).not.toContain("emit('selectNode'");
  });

  it('keeps Workspace selection, tree and cache controllers public without product page identifiers', () => {
    for (const [name, entry] of [
      ['workspace-tab-service', 'workspace-tabs'],
      ['workspace-tree-service', 'workspace-tree'],
      ['workbench-workspace-tree-controller', 'workspace-tree-controller'],
      ['workbench-workspace-selection-service', 'workspace-selection'],
      ['workbench-session-selection-service', 'session-selection'],
      ['workbench-workspace-cache-controller', 'workspace-cache-controller']
    ]) {
      expectSharedEntry(`ee/web/src/service/${name}.ts`, entry!);
    }
    for (const name of [
      'workbench-workspace-selection-service',
      'workbench-workspace-tree-controller'
    ]) {
      const source = read(`packages/web-core/src/service/${name}.ts`);
      expect(source).not.toMatch(
        /WorkbenchView|options\.view\b|['"]conversations['"]|['"]nodes['"]/u
      );
    }
  });

  it('composes Workspace and Conversation foreground state publicly while the host supplies navigation', () => {
    const common = read('packages/web-core/src/service/workbench-base-state-service.ts');
    expect(common).not.toMatch(/createWorkbenchNavigation|enterprise|@\//u);
    expect(existsSync('ee/web/src/service/workbench-base-state-service.ts')).toBe(false);
    const page = read('packages/web-core/src/service/workbench-page-controller.ts');
    expect(page).toContain('createWorkbenchPageStateService({');
    expect(page).toContain('navigation: options.navigation');
    expect(existsSync('packages/web-core/src/service/workbench-surface-state-service.ts')).toBe(
      false
    );
    expect(JSON.parse(read(`${root}/package.json`)).exports).not.toHaveProperty('./surface-state');
  });

  it('keeps the ordinary execution transaction chain public without enterprise copies', () => {
    for (const [name, entry] of [
      ['workbench-approval-service', 'approval'],
      ['workspace-queue-service', 'workspace-queue'],
      ['workbench-session-message-service', 'session-message'],
      ['conversation-user-input-service', 'user-input']
    ]) {
      expectSharedEntry(`ee/web/src/service/${name}.ts`, entry!);
      expect(read(`packages/web-core/src/service/${name}.ts`)).not.toMatch(
        /enterprise|Conversation(?:Directory|Workspace|Project(?!ion)|Snapshot\b)|conversation-(?:workspace|directory)|organizationId|@\//u
      );
    }
    expect(read(`${root}/src/util/conversation-presentation.ts`)).toContain(
      "export { userInputQuestions } from './conversation-user-input.js'"
    );
    expect(existsSync('ee/web/src/util/conversation-presentation.ts')).toBe(false);
    expect(existsSync('ee/web/src/util/conversation-domain.ts')).toBe(false);
  });

  it('uses one shared submission gate for ordinary sessions and enterprise conversations', () => {
    expectSharedEntry('ee/web/src/service/workbench-context-command-service.ts', 'context-command');
    expectSharedEntry('ee/web/src/service/workbench-plan-service.ts', 'plan');
    expectSharedEntry('ee/web/src/service/workbench-run-control-service.ts', 'run-control');
    expectSharedEntry('ee/web/src/service/workbench-submission-service.ts', 'submission');
    expect(read('packages/web-core/src/service/workbench-submission-service.ts')).not.toMatch(
      /enterprise|Conversation|@\//u
    );
  });

  it('reuses public attachment services and keeps enterprise error semantics private', () => {
    for (const [file, entry] of [
      ['composer-attachment-service', 'composer-attachments'],
      ['composer-attachment-drag-tracker', 'attachment-drag'],
      ['composer-attachment-input-service', 'attachment-input'],
      ['composer-paste-service', 'composer-paste']
    ]) {
      expectSharedEntry(`ee/web/src/service/${file}.ts`, entry!);
      expect(read(`packages/web-core/src/service/${file}.ts`)).not.toMatch(
        /enterprise|conversation|Conversation|@\//u
      );
    }
    expect(read(`${root}/src/util/workbench-presentation.ts`)).toContain('./error-presentation.js');
    for (const locale of ['en-US', 'zh-CN']) {
      const common = read(`packages/web-core/src/i18n/error-presentation.${locale}.ts`);
      expect(common).not.toMatch(
        /LICENSE_MANAGEMENT_FROZEN|ENTERPRISE_LICENSE_REQUIRED|CONVERSATION_HOSTING_/u
      );
      const enterprise = read(`ee/web/src/i18n/messages.${locale}.ts`);
      expect(enterprise).toContain('LICENSE_MANAGEMENT_FROZEN');
      expect(enterprise).toContain('ENTERPRISE_LICENSE_REQUIRED');
    }
  });

  it('composes the single public Terminal UI without enterprise imports or duplicated messages', () => {
    for (const name of ['TerminalDock', 'TerminalTabView']) {
      const source = read(`packages/web-core/src/view/terminal/${name}.vue`);
      expect(source).not.toMatch(/@\/|enterprise|workbench-presentation/u);
    }
    expect(read('packages/web-core/src/view/workbench/WorkbenchSurface.vue')).toContain(
      "import TerminalDock from '../../view/terminal/TerminalDock.vue'"
    );
    for (const locale of ['en-US', 'zh-CN']) {
      expect(read(`ee/web/src/i18n/messages.generated.${locale}.ts`)).not.toMatch(
        /'terminal(?:Dock|TabView)\.[^']+':/u
      );
    }
  });

  it('keeps workspace registration state and directory UI public with narrow ownership extensions', () => {
    const service = read('packages/web-core/src/service/workspace-registration-service.ts');
    const picker = read('packages/web-core/src/view/workspace/WorkspaceRegistrationPicker.vue');
    expect(service).not.toMatch(/ownerOrganizationId|ownerType|ORGANIZATION|Enterprise/u);
    expect(picker).not.toMatch(
      /ownerOrganizationId|nodeOwnership|Enterprise|\/api\/organizations/u
    );
    expect(picker).toContain('<slot name="ownership" />');
    const wrapper = read('ee/web/src/view/workspace/WorkspaceRegistrationPicker.vue');
    expect(wrapper).toContain('@myagentroam/web-core/WorkspaceRegistrationPicker.vue');
  });

  it('shares history pagination, realtime coordination and terminal services without private copies', () => {
    for (const [file, entry] of [
      ['workbench-conversation-paging-service', 'conversation-paging'],
      ['workbench-conversation-realtime-service', 'conversation-realtime']
    ]) {
      expectSharedEntry(`ee/web/src/service/${file}.ts`, entry!);
    }
    expect(existsSync('ee/web/src/service/terminal-relay-service.ts')).toBe(false);
    expect(existsSync('ee/web/src/service/terminal-service.ts')).toBe(false);
    expect(existsSync(`${root}/src/service/terminal-service.ts`)).toBe(true);
    for (const locale of ['en-US', 'zh-CN']) {
      expect(read(`ee/web/src/i18n/messages.generated.${locale}.ts`)).not.toMatch(
        /'(?:workbenchConversationPagingService|terminalRelayService)\.[^']+':/u
      );
    }
  });
});
