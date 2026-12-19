<script setup lang="ts">
import '@myagentroam/mar-ui/region-status.css';
import '../../styles/region-retry-action.css';
import './git-inline-loading.css';
import './inspector-row.css';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { historySearchHitKey, type SessionHistorySearchHit } from '@myagentroam/protocol';
import {
  WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT,
  type createWorkspaceSessionHistorySearchService
} from '../../service/workspace-session-history-search-service.js';
import type { WorkbenchSelectionView } from '../../service/workbench-session-selection-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { errorCode } from '../../util/api-error.js';
import { errorMessage, errorSummary } from '../../util/error-presentation.js';
import { absoluteSessionTime } from '../../util/workbench-presentation.js';

const props = defineProps<{
  service: ReturnType<typeof createWorkspaceSessionHistorySearchService>;
  enabled: boolean;
  active: boolean;
  currentSession?: boolean;
  openSession: WorkbenchSelectionView['openSession'];
}>();

const service = props.service;
const query = computed({
  get: () => service.searchQuery.value,
  set: (value: string) => service.setSearchQuery(value)
});
const input = ref<{ focus(): void }>();
const openingSessionId = ref<string>();
const openError = shallowRef<unknown>();
let openGeneration = 0;
const matches = service.matches;
const hasSearched = service.hasSearched;
const nextCursor = service.nextCursor;
const loading = service.loading;
const loadingMore = service.loadingMore;
const scanning = service.scanning;
const truncated = service.truncated;
const error = service.error;
const loadMoreError = service.loadMoreError;
const buttonLoading = computed(
  () => loading.value && hasSearched.value && error.value === undefined
);
const loadingText = computed(() => translate('generated.workspaceInspector.loading'));
const resultsBody = ref<HTMLElement>();
const appendMarker = ref<HTMLElement>();
const canAppend = computed(
  () =>
    props.enabled &&
    props.active &&
    service.ready.value &&
    nextCursor.value !== null &&
    !loading.value &&
    !loadingMore.value &&
    error.value === undefined &&
    loadMoreError.value === undefined
);
const hasQuery = computed(() => service.searchQuery.value.trim() !== '');
const noMatches = computed(
  () =>
    hasQuery.value &&
    hasSearched.value &&
    matches.value.length === 0 &&
    // An empty page with a continuation is not the end of the search.
    nextCursor.value === null &&
    !scanning.value &&
    !loading.value &&
    error.value === undefined
);

async function submit(): Promise<void> {
  // An empty search is no action, not an invalid form submission.
  if (!props.enabled || loading.value || !hasQuery.value) return;
  invalidateOpen();
  await service.search(query.value);
}

async function retryLoadMore(): Promise<void> {
  if (!props.enabled || !props.active || loading.value || loadingMore.value) return;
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
      message: {
        anchor:
          hit.messageRef !== undefined
            ? { messageRef: hit.messageRef }
            : { segmentId: hit.segmentId, itemId: hit.itemId },
        match: hit.snippet.match,
        isCurrent: isHistoryHitCurrent
      },
      markReadAfterOpen: true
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

watch(query, invalidateOpen, { flush: 'sync' });
watch(
  () => props.enabled && props.active,
  (active) => {
    // The surface stays mounted to preserve its results, but a hidden hit must not navigate.
    if (!active) invalidateOpen();
  },
  { flush: 'sync' }
);
watch(matches, async () => {
  const root = resultsBody.value;
  if (!root?.scrollTop || !props.active) return;
  const top = root.getBoundingClientRect().top;
  const current = Array.from(root.querySelectorAll('[data-session-history-result]')).find(
    (row) => row.getBoundingClientRect().bottom > top
  );
  if (!current) return;
  const before = current.getBoundingClientRect().top;
  await nextTick();
  // Keyed rows survive reordering. Only correct any displacement not handled by the browser.
  if (resultsBody.value === root && root.contains(current))
    root.scrollTop += current.getBoundingClientRect().top - before;
});
watch(
  [resultsBody, appendMarker, canAppend, nextCursor],
  ([root, marker, ready], _previous, onCleanup) => {
    if (!ready || !root || !marker || typeof IntersectionObserver === 'undefined') return;
    // Re-observe after each page: an empty batch can leave the boundary visible without a scroll.
    let observed = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          observed &&
          canAppend.value &&
          root.getClientRects().length > 0 &&
          entries.some((entry) => entry.isIntersecting)
        )
          void service.loadMore();
      },
      { root }
    );
    observer.observe(marker);
    onCleanup(() => {
      observed = false;
      observer.disconnect();
    });
  },
  { flush: 'post' }
);
onBeforeUnmount(invalidateOpen);

defineExpose({ focus: () => nextTick(() => input.value?.focus()) });
</script>

<template>
  <section class="session-history-search">
    <MarRegionStatus v-if="!enabled" class="session-history-search__unavailable">
      <p class="mar-region-status" role="status">
        {{
          translate(
            currentSession
              ? 'generated.workspaceInspector.currentSessionSearchUnavailable'
              : 'generated.workspaceInspector.sessionHistorySearchUnavailable'
          )
        }}
      </p>
    </MarRegionStatus>
    <template v-else>
      <form
        role="search"
        class="session-history-search__landmark"
        :aria-label="translate('generated.workspaceInspector.sessionHistorySearchTab')"
        @submit.prevent="submit"
      >
        <MarInput
          v-model="query"
          ref="input"
          prefix-icon="search"
          role="searchbox"
          type="text"
          name="query"
          clearable
          autocomplete="off"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          enterkeyhint="search"
          class="mar-quick-filter"
          :aria-label="translate('generated.workspaceInspector.searchSessionHistory')"
          :placeholder="translate('generated.workspaceInspector.searchSessionHistory')"
          maxlength="256"
        />
        <button
          v-tooltip="translate('generated.workspaceInspector.runSessionHistorySearch')"
          class="file-explorer-utility-button mar-workbench-action mar-icon-button mar-icon-action"
          :aria-label="translate('generated.workspaceInspector.runSessionHistorySearch')"
          :aria-busy="buttonLoading || undefined"
          :disabled="loading"
          type="submit"
        >
          <MarIcon :name="buttonLoading ? 'loading-action' : 'refresh'" />
        </button>
      </form>

      <!-- Keep retry reachable without scrolling away from the current hits. -->
      <MarRegionStatus
        v-if="error !== undefined || (loading && !buttonLoading)"
        :placement="hasSearched ? 'top' : 'center'"
      >
        <MarButton
          v-if="error !== undefined"
          v-tooltip="!loading ? errorMessage(error) : ''"
          :aria-description="!loading ? errorMessage(error) : undefined"
          class="mar-region-retry-action"
          link
          :aria-disabled="loading"
          :aria-busy="loading || undefined"
          :aria-label="loading ? loadingText : undefined"
          @click="submit"
        >
          <span v-if="loading" class="mar-inline-loading">
            <MarIcon name="loading-action" />{{ loadingText }}
          </span>
          <template v-else>{{
            errorCode(error) === 'SESSION_HISTORY_SEARCH_INTERRUPTED'
              ? errorSummary(error)
              : translate('common.loadFailedRetry')
          }}</template>
        </MarButton>
        <p v-else class="mar-region-status" role="status">
          <MarIcon name="loading-action" />
          {{ loadingText }}
        </p>
      </MarRegionStatus>
      <div v-show="hasSearched" ref="resultsBody" class="session-history-search__body">
        <MarAlert
          v-if="openError !== undefined"
          class="session-history-search__notice"
          type="error"
          show-icon
          :closable="false"
          :description="errorMessage(openError)"
        />
        <!-- While a refresh is waiting for new results, the displayed results keep their notice. -->
        <MarAlert
          v-if="truncated && (loading || !scanning)"
          class="session-history-search__notice"
          type="warning"
          show-icon
          :closable="false"
          :description="
            translate('generated.workspaceInspector.sessionHistorySearchTruncated', {
              limit: WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT
            })
          "
        />
        <ul
          v-if="matches.length > 0"
          class="session-history-search__results"
          :aria-label="translate('generated.workspaceInspector.sessionHistorySearchResults')"
          :aria-busy="loading || undefined"
        >
          <li v-for="hit in matches" :key="historySearchHitKey(hit)">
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
        <div
          v-if="nextCursor !== null || (scanning && !loading)"
          ref="appendMarker"
          class="mar-list-append-state session-history-search__append"
        >
          <p
            v-if="(loadingMore || scanning) && loadMoreError === undefined"
            class="mar-region-status"
            role="status"
          >
            <MarIcon name="loading-action" />
            {{ loadingText }}
          </p>
          <MarButton
            v-if="loadMoreError !== undefined"
            v-tooltip="!loadingMore ? errorMessage(loadMoreError) : ''"
            :aria-description="!loadingMore ? errorMessage(loadMoreError) : undefined"
            link
            :aria-disabled="loadingMore || loading || undefined"
            :aria-busy="loadingMore || undefined"
            :aria-label="loadingMore ? loadingText : undefined"
            @click="retryLoadMore"
          >
            <span v-if="loadingMore" class="mar-inline-loading">
              <MarIcon name="loading-action" />
              {{ loadingText }}
            </span>
            <template v-else>{{ translate('common.loadFailedRetry') }}</template>
          </MarButton>
        </div>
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
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.25rem;
  border-bottom: 1px solid var(--mar-workbench-divider);
  padding-block: 0.375rem;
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

.session-history-search__notice {
  flex: none;
  padding: 0.375rem 0.5rem;
  font-size: var(--mar-font-size-meta);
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

.session-history-search__append p {
  margin: 0;
}
</style>
