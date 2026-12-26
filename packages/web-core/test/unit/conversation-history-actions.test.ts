import { nextTick, shallowReactive } from 'vue';
import { expect, it, vi } from 'vitest';
import ConversationScroll from '../../src/view/conversation/ConversationScroll.vue?unit-render';
import { renderComponent } from './support/component-renderer.js';

it.each(['initial', 'older'] as const)(
  'retains and guards manual %s history actions until settlement',
  async (kind) => {
    const props = shallowReactive({
      hasOlder: true,
      hasTurns: kind === 'older',
      following: false,
      loadingInitial: false,
      initialLoadFailed: kind === 'initial',
      loadingOlder: false,
      olderError: 'History unavailable'
    });
    const loadingKey = kind === 'initial' ? 'loadingInitial' : 'loadingOlder';
    const request = vi.fn<() => void>(() =>
      Object.assign(props, { [loadingKey]: true, initialLoadFailed: false, olderError: '' })
    );
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
    });
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('document', { activeElement: {} });
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1)
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const app = renderComponent(
      ConversationScroll,
      Object.assign(props, { onReload: request, onLoadOlder: request })
    );
    const action = () =>
      app
        .findAll('MarButton')
        .find((x) =>
          kind === 'initial'
            ? String(x.props.class).includes('conversation-reload')
            : x.props['data-history-action'] === 'retry'
        );
    const activate = () => (action()!.props.onClick as () => Promise<void>)();
    try {
      await activate();
      expect(action()!.props['aria-busy']).toBe(true);
      if (kind === 'older') expect(action()!.props['data-history-action']).toBe('retry');
      await activate();
      expect(request).toHaveBeenCalledTimes(1);
      Object.assign(props, {
        [loadingKey]: false,
        initialLoadFailed: kind === 'initial',
        olderError: 'Retry failed'
      });
      await nextTick();
      expect(action()!.props['aria-busy']).toBe(false);
      await activate();
      expect(request).toHaveBeenCalledTimes(2);
      props[loadingKey] = false;
      await nextTick();
      expect(action()).toBeUndefined();
      props.initialLoadFailed = kind === 'initial';
      props.olderError = 'Retry failed';
      await nextTick();
      // If the parent rejects a request without starting loading, the control remains usable.
      request.mockImplementation(() => undefined);
      await activate();
      await nextTick();
      expect(request).toHaveBeenCalledTimes(3);
      expect(action()!.props['aria-busy']).toBe(false);
      if (kind === 'older') {
        const button = action()!;
        const focus = vi.fn();
        const scroll = app
          .findAll('div')
          .find((x) => String(x.props.class).split(' ').includes('conversation-scroll'))!;
        Object.assign(scroll, { querySelector: () => button, focus });
        vi.stubGlobal('document', { activeElement: button });
        props.olderError = '';
        props.loadingOlder = true;
        await nextTick();
        expect(action()).toBeUndefined();
        props.loadingOlder = false;
        await nextTick();
        expect(focus).toHaveBeenCalledWith({ preventScroll: true });
        vi.stubGlobal('document', { activeElement: {} });
        props.loadingOlder = true;
        await nextTick();
        expect(action()).toBeUndefined();
      }
    } finally {
      app.unmount();
      vi.unstubAllGlobals();
    }
  }
);
