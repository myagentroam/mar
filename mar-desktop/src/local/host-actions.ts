import { createApp, h, shallowRef, ref, watch, type VNode } from 'vue';
import { tooltips } from './tooltips.ts';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { messages } from '../messages.ts';
import type { Palette } from '../main/policy.ts';
import type { DownloadStatus } from '../download-entry.ts';
interface State {
  locale: keyof typeof messages;
  loading: boolean;
  scale: number;
  inset: number;
  colors?: Palette;
  status: DownloadStatus;
}
export function renderHostActions(theme: (palette?: Palette) => void) {
  const host = (
    window as Window & {
      hostActions?: {
        listen: (fn: (state: State) => void) => void;
        hint: (content?: string, center?: number) => void;
        onDismissHint: (close: () => void) => void;
        open: (kind: string, keyboard: boolean) => void;
      };
    }
  ).hostActions!;
  host.onDismissHint(tooltips.close);
  watch(tooltips.active, (active) => {
    const rect = active?.target.getBoundingClientRect();
    host.hint(
      active?.content,
      rect
        ? innerWidth -
            (current.value?.loading ? current.value.inset : 0) -
            rect.left -
            rect.width / 2
        : undefined
    );
  });
  const current = shallowRef<State>();
  const system = matchMedia('(prefers-color-scheme: dark)');
  system.addEventListener('change', () => theme(current.value?.colors));
  const complete = ref(false),
    pulse = ref(0);
  let timer: number | undefined;
  document.body.className = 'host-actions';
  const main = document.querySelector('main')!;
  main.hidden = false;
  createApp(() => {
    const s = current.value;
    if (!s) return null;
    const t = messages[s.locale];
    const hint = (label: string, keys: string) => {
      const content = s.locale === 'zh-CN' ? `${label}（${keys}）` : `${label} (${keys})`;
      const update = (node: VNode) => tooltips.update(node.el as Element, content);
      return { onVnodeMounted: update, onVnodeUpdated: update };
    };
    const label = [
      t.downloads,
      s.status.active && t.progressing,
      s.status.failed && t.interrupted,
      complete.value && t.completed
    ]
      .filter(Boolean)
      .join(' · ');
    return [
      s.loading
        ? h(
            'div',
            {
              role: 'status',
              class: 'connecting',
              onPointerdown: () => host.open('dismiss', false)
            },
            [h('img', { src: 'logo.png', alt: '', width: 40, height: 40 }), t.busy]
          )
        : null,
      h(
        'div',
        {
          class: 'host-buttons',
          style: { zoom: s.scale, right: (s.loading ? s.inset / s.scale : 0) + 'px' }
        },
        [
          h(
            MarButton,
            {
              text: true,
              class: 'desktop-downloads',
              'aria-label': label,
              'aria-keyshortcuts': 'Control+j',
              ...hint(label, 'Ctrl+J'),
              onClick: () => host.open('downloads', false)
            },
            () => [
              h(MarIcon, {
                key: complete.value ? 'complete' : pulse.value,
                name: complete.value ? 'check' : 'download',
                class: { 'download-start': pulse.value > 0 && !complete.value },
                'aria-hidden': true
              }),
              s.status.failed || s.status.active
                ? h('span', {
                    class: ['download-dot', { 'download-failed': s.status.failed }],
                    'aria-hidden': true
                  })
                : null
            ]
          ),
          h(MarButton, {
            text: true,
            icon: 'more',
            class: 'desktop-menu',
            'aria-haspopup': 'menu',
            'aria-label': t.more,
            'aria-keyshortcuts': 'Alt',
            ...hint(t.more, 'Alt'),
            onClick: (e: MouseEvent) => host.open('more', e.detail === 0)
          })
        ]
      )
    ];
  }).mount(main);
  host.listen((state) => {
    current.value = state;
    document.documentElement.lang = state.locale;
    document.body.classList.toggle('pending', state.loading);
    theme(state.colors);
    if (state.status.event === 'start') pulse.value++;
    if (state.status.event === 'completed') {
      pulse.value = 0;
      complete.value = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => (complete.value = false), 1200);
    } else if (state.status.active || state.status.failed) complete.value = false;
  });
}
