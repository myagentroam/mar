import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { describe, expect, it } from 'vitest';
import MarIcon from '../../../mar-ui/icons/MarIcon.vue';
import { iconShapes, marIconSvg, type MarIconName } from '@myagentroam/mar-ui/icon-shapes';
import { marIcon } from '@myagentroam/mar-ui/icons';
import ConversationRecordIcon from '../../src/view/conversation/ConversationRecordIcon.vue';

describe('shared MAR icons', () => {
  it.each(Object.keys(iconShapes) as (keyof typeof iconShapes)[])(
    'renders %s without an EL wrapper or fixed color',
    async (name) => {
      const html = await renderToString(createSSRApp(MarIcon, { name, size: 16 }));
      expect(html).toContain(`data-mar-icon="${name}"`);
      expect(html).toContain('width="16"');
      expect(html).toContain('height="16"');
      expect(html).toContain('stroke="currentColor"');
      expect(html).toContain('aria-hidden="true"');
      expect(html).toContain('focusable="false"');
      expect(html).not.toContain('el-icon');
      expect(html).not.toMatch(/(?:fill|stroke)="(?:#|rgb)/);
      expect(html.match(/<svg\b/g)).toHaveLength(1);
      expect(html).toContain(iconShapes[name]);
      expect(marIconSvg(name)).toContain(iconShapes[name]);
    }
  );

  it('registers each shape once and shares the circled cross across control roles', async () => {
    const shapes = Object.values(iconShapes);
    expect(new Set(shapes).size).toBe(shapes.length);
    for (const name of ['error', 'clear-input'] as const) {
      const html = await renderToString(createSSRApp(MarIcon, { name }));
      expect(html).toContain(`data-mar-icon="${name}"`);
      expect(html).toContain(iconShapes['circle-x']);
      expect(marIconSvg(name)).toContain(iconShapes['circle-x']);
    }
  });

  it('reuses stable prop adapters without multiplying loading animation', async () => {
    expect(marIcon('search')).toBe(marIcon('search'));
    const html = await renderToString(createSSRApp(marIcon('loading-action'), { size: 20 }));
    expect(html).toContain('width="20"');
    expect(html).not.toContain('mar-icon--spinning');
    const direct = await renderToString(createSSRApp(MarIcon, { name: 'loading-action' }));
    expect(direct).toContain('mar-icon--spinning');
  });

  it('keeps action spokes uniformly opaque during whole-icon rotation', async () => {
    const html = await renderToString(createSSRApp(MarIcon, { name: 'loading-action' }));
    const paths = Array.from(html.matchAll(/<path\b[^>]*>/g), (match) => match[0]);
    expect(paths).toHaveLength(8);
    for (const path of paths) {
      const opacity = path.match(/\bopacity="([^"]+)"/)?.[1] ?? '1';
      expect(Number(opacity)).toBe(1);
    }
    expect(html).toContain('stroke-linecap="round"');
    expect(html).not.toMatch(/<(?:animate|animateTransform|set)\b/);
  });

  it('keeps the reasoning marker static and distinct from the model and loading icons', async () => {
    const html = await renderToString(createSSRApp(MarIcon, { name: 'reasoning', size: 18 }));
    expect(html).toContain('fill="none"');
    expect(html).not.toContain('mar-icon--spinning');
    expect(html).not.toMatch(/<(?:animate|animateTransform|set)\b/);
    expect(iconShapes.reasoning).not.toEqual(iconShapes.model);
    expect(iconShapes.reasoning).not.toEqual(iconShapes['loading-action']);
    expect(iconShapes.reasoning).not.toEqual(iconShapes['loading-content']);
  });

  it('distinguishes administration from personal settings and inline adjustments', () => {
    expect(iconShapes.administration).not.toEqual(iconShapes.settings);
    expect(iconShapes.administration).not.toEqual(iconShapes.adjustments);
  });

  it('distinguishes relative and absolute folder paths without replacing generic copy', async () => {
    expect(iconShapes).toHaveProperty('path-relative');
    expect(iconShapes).toHaveProperty('path-absolute');
    const relative = await renderToString(
      createSSRApp(MarIcon, { name: 'path-relative', size: 16 })
    );
    const absolute = await renderToString(
      createSSRApp(MarIcon, { name: 'path-absolute', size: 16 })
    );
    expect(relative).toContain('data-mar-icon="path-relative"');
    expect(absolute).toContain('data-mar-icon="path-absolute"');
    expect(relative.match(/<circle\b/g)).toHaveLength(1);
    expect(relative).toContain('fill="currentColor" stroke="none"');
    expect(absolute).not.toContain('<circle');
    const outline = relative.match(/<path\b[^>]*>/)?.[0];
    expect(outline).toEqual(expect.any(String));
    expect(absolute.match(/<path\b[^>]*>/)?.[0]).toBe(outline);
    expect(relative).not.toContain('data-mar-icon="copy"');
    expect(absolute).not.toContain('data-mar-icon="copy"');
  });

  it('distinguishes the collaboration network from collections and copying', () => {
    expect(iconShapes['collaboration-network']).toEqual(expect.any(String));
    expect(iconShapes['collaboration-network']).not.toEqual(iconShapes.collection);
    expect(iconShapes['collaboration-network']).not.toEqual(iconShapes.copy);
  });

  it('renders overlapping recent-session cards with content on both layers', async () => {
    const html = await renderToString(createSSRApp(MarIcon, { name: 'recent-sessions', size: 24 }));
    expect(html.match(/<(?:path|rect)\b/g)).toEqual(['<path', '<path', '<rect', '<path']);
    expect(html).not.toContain('mar-icon--spinning');
  });

  it('keeps a disconnected Node distinct from connection actions', async () => {
    expect(iconShapes['connection-off']).toEqual(expect.any(String));
    expect(iconShapes['connection-off']).not.toEqual(iconShapes.connection);
    expect(iconShapes['connection-off']).not.toEqual(iconShapes.link);
    const html = await renderToString(createSSRApp(MarIcon, { name: 'connection-off', size: 28 }));
    expect(html).toContain('data-mar-icon="connection-off"');
    expect(html).not.toContain('mar-icon--spinning');
  });

  it('distinguishes the workspace, host and new conversation without changing button semantics', async () => {
    expect(iconShapes.workspace).not.toEqual(iconShapes.node);
    expect(iconShapes['session-add']).not.toEqual(iconShapes.conversation);
    const html = await renderToString(
      createSSRApp({
        render: () =>
          h(
            'button',
            {
              disabled: true,
              'aria-label': 'New session'
            },
            [h(MarIcon, { name: 'session-add' })]
          )
      })
    );
    expect(html).toContain('disabled');
    expect(html).toContain('aria-label="New session"');
    expect(html).toContain('data-mar-icon="session-add"');
  });

  it('distinguishes a Node from remote desktop with a complete monitor and a lighter pointer', async () => {
    const renderIcon = (name: MarIconName) =>
      renderToString(createSSRApp(MarIcon, { name, size: 16 }));
    const [node, desktop, workspace] = await Promise.all([
      renderIcon('node'),
      renderIcon('desktop'),
      renderIcon('workspace')
    ]);
    const frame = (html: string) => html.match(/<rect\b[^>]*>/g);
    expect(frame(node)).toHaveLength(1);
    expect(frame(desktop)).toEqual(frame(node));
    expect(frame(workspace)).toEqual(frame(node));
    expect(node.match(/<path\b/g)).toHaveLength(1);
    const desktopPaths = desktop.match(/<path\b[^>]*>/g);
    expect(desktopPaths).toHaveLength(2);
    expect(desktopPaths?.[1]).toContain('stroke-width="1"');
    expect(iconShapes.node).not.toEqual(iconShapes.desktop);
    expect(iconShapes.desktop).not.toEqual(iconShapes.workspace);
  });

  it.each([
    ['reasoning', 'reasoning'],
    ['READ', 'document'],
    ['WEB_SEARCH', 'search'],
    ['WEB_FETCH', 'web'],
    ['SKILL', 'skill'],
    ['SLEEP', 'clock'],
    ['command_execution', 'terminal'],
    ['file_change', 'file-change'],
    ['todo_list', 'task-list'],
    ['tool_call', 'tool']
  ] as const)('maps %s to the shared %s geometry', async (kind, name) => {
    const html = await renderToString(createSSRApp(ConversationRecordIcon, { kind }));
    expect(html).toContain(`data-mar-icon="${name}"`);
    expect(html).toContain(iconShapes[name]);
  });
});
