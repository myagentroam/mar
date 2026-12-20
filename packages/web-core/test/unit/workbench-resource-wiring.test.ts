import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, inject, reactive } from 'vue';
import { workspaceMenuKey } from '../../src/view/workspace/workspace-menu.js';
import Page from '../../src/view/workbench/WorkbenchPage.vue?unit-render';
import { renderComponent, flushComponent, trigger } from './support/component-renderer.js';

afterEach(() => vi.unstubAllGlobals());

vi.mock('../../src/view/workbench/WorkbenchNavigation.vue?unit-render', () => ({
  default: defineComponent({
    setup() {
      const menu = inject(workspaceMenuKey)!;
      const workspace = {
        id: 'workspace',
        path: '/workspace',
        kind: 'DIRECTORY' as const,
        displayName: 'Project',
        manageable: true
      };
      return () =>
        h('nav', [
          h('button', { onClick: () => menu.details('node', workspace) }, 'Open workspace'),
          h('button', { onClick: () => menu.moveGroup('node', workspace) }, 'Move to group')
        ]);
    }
  })
}));
vi.mock('../../src/view/workspace/WorkspaceGroupMoveDialog.vue?unit-render', () => ({
  default: { render: () => h('group-dialog') }
}));
vi.mock('../../src/view/workbench/WorkbenchSurface.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/workspace/QuickOpenDialog.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/conversation/ImagePreviewDialogs.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/settings/NodeDetailsDialogs.vue?unit-render', () => ({
  default: defineComponent({
    props: [
      'node',
      'nodeRefreshable',
      'nodeRefreshing',
      'workspace',
      'workspaceOpen',
      'workspaceSecretManageable'
    ],
    emits: ['refresh-node'],
    setup(props, { emit }) {
      return () =>
        h('resource-details', { ...props }, [
          h('button', { onClick: () => emit('refresh-node') }, 'Refresh node')
        ]);
    }
  })
}));

describe('Workbench default resource details wiring', () => {
  it('projects workspace permissions and refreshes live Node details without duplicate requests', async () => {
    vi.stubGlobal('window', {
      matchMedia: () => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      })
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshNodes = vi.fn(async () => {
      await pending;
      page.resources.nodes = [{ id: 'node', label: 'New capability snapshot', connected: true }];
    });
    const page = reactive({
      identity: {
        adminLoaded: true,
        admin: { authenticated: true },
        locked: false,
        loading: false
      },
      application: { view: 'nodes' },
      layout: { panelWidths: {} },
      tree: { orderedNodes: [], expandedNodeIds: [], orderedWorkspaces: () => [] },
      selection: { workspaceTabs: [], strip: { directory: 'nodes' } },
      sessionList: { sessions: [] },
      files: {},
      conversation: {},
      uploads: {},
      interactions: {},
      registration: { openNodeRegistrationFromTree: vi.fn() },
      resources: {
        workspaceTreeService: {},
        nodes: [{ id: 'node', label: 'Initial snapshot', connected: true }],
        nodeDetails: { id: 'node', label: 'Cached details' },
        nodeDetailsDialogOpen: true,
        nodeLabel: (node: { label: string }) => node.label,
        refreshNodes
      }
    });
    const opened = vi.fn();
    const view = renderComponent(Page, { page, surface: page, onOpenWorkspaceDetails: opened });
    try {
      await flushComponent();
      const details = () => view.findAll('resource-details')[0]!;
      expect(details().props.node).toMatchObject({ label: 'Initial snapshot' });
      expect(details().props.nodeRefreshable).toBe(true);
      await trigger(view.findAll('button')[0]!, 'onClick');
      expect(opened).toHaveBeenCalledWith('node', expect.objectContaining({ id: 'workspace' }));
      expect(details().props.workspace).toMatchObject({ id: 'workspace', label: 'Project' });
      expect(details().props.workspaceOpen).toBe(true);
      expect(details().props.workspaceSecretManageable).toBe(true);
      const refresh = view.findAll('button').at(-1)!;
      const first = trigger(refresh, 'onClick');
      await flushComponent();
      expect(details().props.nodeRefreshing).toBe(true);
      await trigger(refresh, 'onClick');
      expect(refreshNodes).toHaveBeenCalledOnce();
      release();
      await first;
      await flushComponent();
      expect(details().props.node).toMatchObject({ label: 'New capability snapshot' });
      expect(details().props.nodeRefreshing).toBe(false);
      await trigger(view.findAll('button')[1]!, 'onClick');
      await flushComponent();
      expect(view.findAll('group-dialog')).toHaveLength(1);
      page.identity.adminLoaded = false;
      await flushComponent();
      expect(view.findAll('resource-details')).toHaveLength(0);
      page.identity.adminLoaded = true;
      await flushComponent();
      expect(view.findAll('group-dialog')).toHaveLength(0);
      expect(details().props.workspaceOpen).toBe(false);
      expect(details().props.workspace).toBeUndefined();
    } finally {
      release();
      view.unmount();
    }
  });
});
