import { tooltips } from './tooltips.ts';
import { computed, createApp, h, nextTick, ref, shallowRef, watch } from 'vue';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarIconGraphic } from '@myagentroam/mar-ui/icons';
import { marUiLocaleKey } from '@myagentroam/mar-ui/locale';
import en from '@myagentroam/mar-ui/locale/en';
import zh from '@myagentroam/mar-ui/locale/zh-cn';
import type { LocalState } from './page.ts';

/** Free text belongs to the form; choosing a saved server uses the same guarded submit path. */
export function serverHistory(
  form: HTMLFormElement,
  state: LocalState,
  forget: (value: string) => Promise<string[]>,
  resize: (height: number) => void
) {
  const mount = form.querySelector<HTMLElement>('#server-address')!;
  const draft = ref(state.address);
  const recent = shallowRef(state.recent ?? []);
  const locales = { 'en-US': en, 'zh-CN': zh };
  const app = createApp({
    setup() {
      const select = shallowRef<{ expanded: boolean; toggleMenu(): void }>();
      const filter = ref('');
      const matches = computed(() =>
        recent.value.filter((url) => url.toLowerCase().includes(filter.value))
      );
      // Outside pointerdown dismisses the popup before the footer receives its click.
      const pressing = ref(false);
      const footer = document.querySelector('footer')!;
      window.addEventListener(
        'pointerdown',
        (event) => {
          pressing.value = event.target instanceof Node && footer.contains(event.target);
        },
        true
      );
      const release = () => {
        pressing.value = false;
      };
      window.addEventListener(
        'pointerup',
        () => {
          if (pressing.value) setTimeout(release, 0);
        },
        true
      );
      window.addEventListener('pointercancel', release, true);
      window.addEventListener('blur', release);
      watch(
        () => select.value?.expanded,
        (open) => {
          if (!open) filter.value = '';
          // Start with the newest entry. Keyboard navigation reveals its active row after render.
          else mount.querySelector('[role=listbox] > div')!.scrollTop = 0;
        }
      );
      // A native resize can make the popup cover the footer or flip over the label.
      // Dismiss instead of fighting the user's drag by expanding the window again.
      let requiredHeight = 0;
      let fitted = false;
      window.addEventListener('resize', () => {
        const field = select.value;
        if (!field?.expanded) return;
        // A resize from the preceding collapse can arrive after a rapid reopen.
        if (window.innerHeight + 1 >= requiredHeight) fitted = true;
        else if (fitted) field.toggleMenu();
      });
      // Measure the layout, not the current viewport: feedback can wrap and the
      // popover can still be clipped or flipped before the native window grows.
      function fitHistory() {
        if (pressing.value) return;
        if (!select.value?.expanded) {
          mount.style.removeProperty('padding-bottom');
          requiredHeight = 0;
          fitted = false;
          return resize(0);
        }
        const list = mount.querySelector<HTMLElement>('[role=listbox]')!;
        const content = list.firstElementChild!;
        const style = getComputedStyle(content);
        const inset = parseFloat(style.paddingBlockStart) + parseFloat(style.paddingBlockEnd);
        const row = content.querySelector<HTMLElement>('[role=option]');
        if (!row) return resize(0);
        const cap = inset + 6 * row.offsetHeight;
        const gap = parseFloat(list.style.getPropertyValue('--mar-ui-popup-anchor-gap'));
        const panel =
          gap + Math.min(content.scrollHeight, cap) + list.offsetHeight - content.clientHeight;
        if (form.closest('dialog')) {
          mount.style.paddingBottom = panel + 'px';
          return;
        }
        const bottom = mount.getBoundingClientRect().bottom + window.scrollY;
        const padding = parseFloat(getComputedStyle(form.parentElement!).paddingBottom);
        requiredHeight = Math.ceil(bottom + panel + footer.offsetHeight + padding);
        fitted = window.innerHeight + 1 >= requiredHeight;
        resize(requiredHeight);
      }
      const observer = new ResizeObserver(() => {
        if (select.value?.expanded) fitHistory();
      });
      observer.observe(form.querySelector('[role=status]')!);
      observer.observe(footer);
      watch([pressing, () => select.value?.expanded, matches], fitHistory, { flush: 'post' });
      return () =>
        h(
          MarSelect,
          {
            ref: select,
            id: 'address',
            filterable: true,
            remote: true,
            placeholder: '',
            required: true,
            spellcheck: false,
            draft: draft.value,
            'onUpdate:draft': (value: string) => {
              draft.value = value;
              if (select.value?.expanded) filter.value = value.toLowerCase();
            },
            onChange: (value: string) => {
              draft.value = value;
              void nextTick(() => form.requestSubmit());
            }
          },
          () =>
            matches.value.map((url) =>
              h(MarOption, { key: url, value: url }, () => [
                h(
                  'span',
                  {
                    class: 'server-url',
                    onVnodeMounted: (node: import('vue').VNode) =>
                      tooltips.update(node.el as Element, { content: url, overflowOnly: true })
                  },
                  url
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    tabindex: -1,
                    class: 'mar-icon-action mar-icon-action--inline mar-icon-button',
                    onVnodeMounted: (node: import('vue').VNode) =>
                      tooltips.update(node.el as Element, state.t.removeRecent),
                    'aria-label': state.t.removeRecent + ' ' + url,
                    onClick: async (e: MouseEvent) => {
                      e.stopPropagation();
                      recent.value = await forget(url);
                    }
                  },
                  [h(MarIconGraphic, { name: 'close', size: 14 })]
                )
              ])
            )
        );
    }
  });
  app.provide(marUiLocaleKey, shallowRef(locales[state.locale]));
  app.mount(mount);
  return mount.querySelector('input')!;
}
