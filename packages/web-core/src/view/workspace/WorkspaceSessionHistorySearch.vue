<script setup lang="ts">
import '@myagentroam/mar-ui/region-status.css';
import '../../styles/region-retry-action.css';
import './file-explorer-utility.css';
import './inspector-row.css';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { SessionHistorySearchHit } from '@myagentroam/protocol';
import type { createWorkspaceSessionHistorySearchService } from '../../service/workspace-session-history-search-service.js';
import type { WorkbenchSelectionView } from '../../service/workbench-session-selection-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { absoluteSessionTime } from '../../util/workbench-presentation.js';

const props = defineProps<{
  service: ReturnType<typeof createWorkspaceSessionHistorySearchService>;
  enabled: boolean;
  active: boolean;
  openSession: WorkbenchSelectionView['openSession'];
}>();

const service = props.service;
const query = computed({
  get: () => service.searchQuery.value,
  set: (value: string) => service.setSearchQuery(value)
});
const formModel = computed(() => ({ query: query.value }));
const formRules = computed<FormRules>(() => ({
  query: [
    {
      required: true,
      whitespace: true,
      message: translate('generated.workspaceInspector.sessionHistorySearchQueryRequired')
    },
    {
      type: 'string',
      max: 256,
      message: translate('generated.workspaceInspector.sessionHistorySearchQueryTooLong')
    }
  ]
}));
const form = ref<FormInstance>();
const input = ref<{ focus(): void }>();
const openingSessionId = ref<string>();
const openError = shallowRef<unknown>();
let openGeneration = 0;
const matches = service.matches;
const hasSearched = service.hasSearched;
const nextCursor = service.nextCursor;
const partial = service.partial;
const loading = service.loading;
const refreshing = computed(() => loading.value && hasSearched.value);
const loadingMore = service.loadingMore;
const error = service.error;
const loadMoreError = service.loadMoreError;
const hasQuery = computed(() => service.searchQuery.value.trim() !== '');
const noMatches = computed(
  () =>
    hasQuery.value &&
    hasSearched.value &&
    matches.value.length === 0 &&
    !loading.value &&
    error.value === undefined &&
    !partial.value
);

async function submit(): Promise<void> {
  if (!props.enabled || loading.value) return;
  const currentForm = form.value;
  if (currentForm === undefined) return;
  try {
    await currentForm.validate();
  } catch {
    return;
  }
  if (props.enabled) {
    invalidateOpen();
    await service.search(query.value);
  }
}

async function retryLoadMore(): Promise<void> {
  await service.loadMore();
}

async function openHit(hit: SessionHistorySearchHit): Promise<void> {
  if (!props.enabled || !props.active) return;
  const generation = ++openGeneration;
  openError.value = undefined;
  openingSessionId.value = hit.sessionId;
  const isHistoryHitCurrent = () => generation === openGeneration;
  try {
    await props.openSession(hit.sessionId, {
      historyAnchor: { segmentId: hit.segmentId, itemId: hit.itemId },
      markReadAfterOpen: true,
      isHistoryHitCurrent
    });
  } catch (failure) {
    if (isHistoryHitCurrent()) openError.value = failure;
  } finally {
    if (generation === openGeneration) openingSessionId.value = undefined;
  }
}

function invalidateOpen(): void {
  openGeneration += 1;
  openingSessionId.value = undefined;
  openError.value = undefined;
}

function timestampAttribute(timestamp: number): string | undefined {
  const date = new Date(timestamp);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

watch(
  query,
  (value) => {
    invalidateOpen();
    if (value.trim() !== '') form.value?.clearValidate('query');
  },
  { flush: 'sync' }
);
watch(
  () => props.enabled && props.active,
  (active) => {
    // The surface stays mounted to preserve its results, but a hidden hit must not navigate.
    if (!active) invalidateOpen();
  },
  { flush: 'sync' }
);
onBeforeUnmount(invalidateOpen);

defineExpose({ focus: () => nextTick(() => input.value?.focus()) });
</script>

<template>
  <section class="session-history-search">
    <MarRegionStatus v-if="!enabled" class="session-history-search__unavailable">
      <p class="mar-region-status" role="status">
        {{ translate('generated.workspaceInspector.sessionHistorySearchUnavailable') }}
      </p>
    </MarRegionStatus>
    <template v-else>
      <div
        role="search"
        class="session-history-search__landmark"
        :aria-label="translate('generated.workspaceInspector.sessionHistorySearchTab')"
      >
        <MarForm
          ref="form"
          :model="formModel"
          :rules="formRules"
          novalidate
          @submit.prevent="submit"
        >
          <MarFormItem class="session-history-search__field" prop="query" :validate-event="false">
            <div class="session-history-search__controls">
              <MarInput
                v-model="query"
                ref="input"
                role="searchbox"
                type="text"
                name="query"
                autocomplete="off"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                enterkeyhint="search"
                :prefix-icon="marIcon('search')"
                :aria-label="translate('generated.workspaceInspector.searchSessionHistory')"
                :placeholder="translate('generated.workspaceInspector.searchSessionHistory')"
                :maxlength="256"
                required
                :validate-event="false"
              />
              <button
                v-tooltip="translate('generated.workspaceInspector.runSessionHistorySearch')"
                class="file-explorer-utility-button mar-icon-button mar-icon-action"
                :aria-label="translate('generated.workspaceInspector.runSessionHistorySearch')"
                :aria-busy="refreshing || undefined"
                :disabled="loading"
                type="submit"
              >
                <MarIcon :name="refreshing ? 'loading-action' : 'refresh'" />
              </button>
            </div>
          </MarFormItem>
        </MarForm>
      </div>

      <div class="session-history-search__body" :aria-busy="loading || loadingMore || undefined">
        <MarRegionStatus v-if="loading && !refreshing" placement="center">
          <p class="mar-region-status" role="status">
            <MarIcon name="loading-action" />
            {{ translate('generated.workspaceInspector.sessionHistorySearchLoading') }}
          </p>
        </MarRegionStatus>
        <MarRegionStatus v-if="error !== undefined" class="session-history-search__error">
          <p class="mar-region-status" role="alert">{{ errorMessage(error) }}</p>
          <MarButton link native-type="button" @click="submit">
            {{ translate('common.loadFailedRetry') }}
          </MarButton>
        </MarRegionStatus>
        <MarAlert
          v-if="partial"
          type="warning"
          show-icon
          :closable="false"
          :description="translate('generated.workspaceInspector.sessionHistorySearchPartial')"
        />
        <MarRegionStatus v-if="openError !== undefined" class="session-history-search__open-error">
          <p class="mar-region-status" role="alert">{{ errorMessage(openError) }}</p>
        </MarRegionStatus>
        <ul
          v-if="matches.length > 0"
          class="session-history-search__results"
          :aria-label="translate('generated.workspaceInspector.sessionHistorySearchResults')"
        >
          <li v-for="hit in matches" :key="`${hit.sessionId}:${hit.segmentId}:${hit.itemId}`">
            <button
              class="session-history-search__result mar-inspector-row mar-inspector-row-action mar-inspector-row-button"
              data-session-history-result
              type="button"
              :disabled="loading || openingSessionId !== undefined"
              :aria-busy="openingSessionId === hit.sessionId || undefined"
              @click="openHit(hit)"
            >
              <span class="session-history-search__meta">
                <strong>{{ hit.title }}</strong>
                <time v-if="hit.timestamp !== null" :datetime="timestampAttribute(hit.timestamp)">
                  {{ absoluteSessionTime(hit.timestamp) }}
                </time>
              </span>
              <code class="session-history-search__snippet"
                ><span>{{ hit.snippet.before }}</span
                ><mark>{{ hit.snippet.match }}</mark
                ><span>{{ hit.snippet.after }}</span></code
              >
            </button>
          </li>
        </ul>
        <p v-else-if="noMatches" class="session-history-search__empty mar-region-status">
          {{ translate('generated.workspaceInspector.sessionHistorySearchNoResults') }}
        </p>
        <div v-if="loadMoreError !== undefined" class="session-history-search__more-error">
          <p role="alert">{{ errorMessage(loadMoreError) }}</p>
          <MarButton link native-type="button" @click="retryLoadMore">
            {{ translate('common.loadFailedRetry') }}
          </MarButton>
        </div>
        <MarButton
          v-if="nextCursor !== null"
          class="session-history-search__load-more"
          native-type="button"
          :loading="loadingMore"
          :disabled="loading"
          @click="service.loadMore()"
        >
          {{ translate('generated.workspaceInspector.sessionHistorySearchLoadMore') }}
        </MarButton>
      </div>
    </template>
  </section>
</template>

<style scoped>
.session-history-search {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 0;
}

.session-history-search__landmark,
.session-history-search__body {
  min-height: 0;
  padding-inline: var(--mar-inspector-content-inset);
}

.session-history-search__landmark {
  display: block;
  border-bottom: 1px solid var(--mar-border-subtle);
  padding-block: 0.375rem;
}

.session-history-search__field {
  margin: 0;
}

.session-history-search__field :deep(.mar-ui-form-item__content) {
  min-block-size: 0;
}

.session-history-search__controls {
  display: grid;
  inline-size: 100%;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.25rem;
}

.session-history-search__body {
  display: flex;
  flex: 1;
  padding-block: 0.25rem;
  flex-direction: column;
  gap: 8px;
  overflow: auto;
  overscroll-behavior: contain;
}

.session-history-search__results {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.session-history-search__result {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
}

.session-history-search__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
}

.session-history-search__snippet {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.session-history-search__snippet mark {
  background: var(--mar-color-warning-bg);
  color: var(--mar-color-warning-text);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.session-history-search__more-error p {
  margin: 0;
}

.session-history-search__load-more {
  align-self: center;
}
</style>
