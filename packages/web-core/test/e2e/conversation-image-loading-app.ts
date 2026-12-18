import { marUiLocaleKey } from '@myagentroam/mar-ui/locale';
import en from '@myagentroam/mar-ui/locale/en';
import zhCn from '@myagentroam/mar-ui/locale/zh-cn';
import { createApp, h, ref, shallowRef } from 'vue';
import '../../src/styles.css';
import ConversationImageThumbnail from '../../src/view/conversation/ConversationImageThumbnail.vue';
import ImagePreviewDialogs from '../../src/view/conversation/ImagePreviewDialogs.vue';
import AgentMarkdown from '../../src/view/conversation/AgentMarkdown.vue';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';
import { createConversationImageService } from '../../src/service/conversation-image-service.js';
import { ApiError } from '../../src/util/api-error.js';

const query = new URLSearchParams(location.search);
localePreferenceService().setLocale(query.get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US');
themePreferenceService().setTheme(query.get('theme') === 'daylight' ? 'daylight' : 'dark');
const source = (name: string) => `/api/agent-runs/fixture/images/${name}?nodeId=node`;
const first = source(query.get('first') ?? 'slow');
const second = source('fast');
const attachmentSource = ref(first);
const markdown = ref('![Markdown picture](picture.png)');
const name = query.get('name') ?? 'Image preview';
const images = createConversationImageService(ref('node'), {
  fileAttachments: {
    target: ref('fixture'),
    revalidate: async () => {
      if (!query.has('attachment-check')) return;
      const response = await fetch('/preview-fixture-check');
      if (!response.ok) throw new ApiError('FILE_NOT_FOUND', 'File not found.');
    },
    sourceUrl: () => first
  }
});
const { previewOpen: open, preview } = images;
function show(url: string): void {
  if (query.get('attachment') === '1' && url === first) {
    void images.openFileAttachment({ name, mime: 'image/png', path: 'image.png' });
  } else images.open({ name, previewUrl: url });
}

createApp({
  render: () =>
    h('main', { style: 'padding: 16px' }, [
      h(ConversationImageThumbnail, {
        source: attachmentSource.value,
        name: 'First image',
        onClick: () => show(attachmentSource.value)
      }),
      query.has('stream') &&
        h('button', { onClick: () => (attachmentSource.value = second) }, 'Replace attachment'),
      h('button', { onClick: () => show(second) }, 'Second image'),
      h(AgentMarkdown, {
        content: markdown.value,
        imageResourceUrl: (path: string) => (path === 'picture.png' ? second : source(path)),
        'onOpen-image': ({ previewUrl }: { previewUrl: string }) => show(previewUrl)
      }),
      query.has('stream') &&
        h('textarea', {
          'aria-label': 'Reply',
          onInput: (event: Event) => (markdown.value = (event.target as HTMLTextAreaElement).value)
        }),
      h(ImagePreviewDialogs, {
        attachmentOpen: false,
        attachment: undefined,
        conversationOpen: open.value,
        conversation: preview.value,
        onConversationClose: images.invalidateFilePreview,
        onConversationError: (url: string) => void images.previewFailed(url),
        'onUpdate:conversationOpen': (value: boolean) => {
          open.value = value;
        }
      })
    ])
})
  .use(i18n)
  .provide(marUiLocaleKey, shallowRef(query.get('locale') === 'zh-CN' ? zhCn : en))
  .directive('tooltip', {})
  .mount('#app');
