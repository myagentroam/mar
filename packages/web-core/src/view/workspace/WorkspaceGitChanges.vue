<script setup lang="ts">
import { useMessageBoxSignal } from '../../service/message-box-lifetime.js';
import '../../styles/region-retry-action.css';
import '../../styles/file-change-colors.css';
import './git-inline-loading.css';
import './inspector-row.css';
import '@myagentroam/mar-ui/region-status.css';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { computed, h, ref, watch, watchEffect } from 'vue';
import type { MessageType } from '../../model/message-feedback.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarMessageBox } from '../../service/message-box-service.js';
import type { PublicError } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';
import type { WorkspaceGitService } from '../../service/workspace-git-service.js';
import type { WorkspaceWatchTopicStatus } from '../../service/workspace-watch-service.js';
import { changeKey, directoryRestoreKey } from '../../service/workspace-git-service.js';
import {
  gitChangesViewPreferenceService,
  type GitChangesViewMode
} from '../../service/git-changes-view-preference-service.js';
import type { WorkspaceFileOperationTarget } from '../../service/workspace-file-operation-service.js';
import type {
  ChangeEntry,
  ChangeRepository,
  GitWorktreeSummary
} from '../../model/workspace-git.js';
import {
  workspaceChangePath,
  shortChange,
  changeFileName,
  changeDirectory,
  limitChangeRepositories
} from '../../util/workspace-git.js';
import {
  buildGitChangeTree,
  canDeleteUntrackedChange,
  untrackedDeletePaths,
  groupGitChangeItems,
  headRestoreSelection,
  type GitChangeItem,
  type HeadRestoreSelection,
  visibleGitChangeRows,
  type GitChangeTreeRow
} from '../../util/git-change-tree.js';
import { errorMessage } from '../../util/error-presentation.js';
import { ApiError } from '../../util/api-error.js';
import FileTypeIcon from './FileTypeIcon.vue';
import { usesRawFilePreview } from '../../util/file-preview.js';

const props = defineProps<{
  readonly service: WorkspaceGitService;
  readonly target: WorkspaceFileOperationTarget | undefined;
  readonly watchStatus?: WorkspaceWatchTopicStatus;
}>();
const dialogSignal = useMessageBoxSignal(
  () => props.target?.nodeId,
  () => props.target?.workspaceId
);
const emit = defineEmits<{
  open: [entry: ChangeEntry, external: boolean];
  notice: [value: string, type: MessageType, cause?: unknown];
  retryWatch: [];
}>();
const {
  repositories: visibleChangeRepositories,
  worktrees: visibleGitWorktrees,
  worktreesTruncated: gitWorktreesTruncated,
  discoveryErrors: changeDiscoveryErrors,
  changesRefreshing,
  syncSupported,
  syncingRepositories,
  headRestoreSupported,
  untrackedBatchDeleteSupported,
  restoringPath,
  loadChanges
} = props.service;
// Read state belongs to the Git/Watch services; this view owns only the local render window
// and its scroll observer. Appending already-read entries does not create a request busy state.
const changesLoading = computed(() => changesRefreshing.value || props.watchStatus === 'loading');
const changesReady = computed(() => props.service.changes.value !== undefined);
const changesReadFailed = computed(
  () => props.watchStatus === 'failed' || (!changesReady.value && props.service.changesError.value)
);
// This owns the retry control's lifetime, not the authoritative request busy state.
const keepRetryControl = ref(false);
const showRetryControl = computed(
  () => changesReadFailed.value || (keepRetryControl.value && changesLoading.value)
);
watch([changesLoading, changesReadFailed], ([loading, failed]) => {
  if (!loading && !failed) keepRetryControl.value = false;
});
watch([() => props.target?.nodeId, () => props.target?.workspaceId], () => {
  keepRetryControl.value = false;
});
// Keyboard and button refreshes share the root action without inserting a row above the list.
const refreshBusy = computed(
  () =>
    changesRefreshing.value &&
    !showRetryControl.value &&
    visibleChangeRepositories.value.some(({ source }) => source === 'ROOT')
);
function refreshChanges(): void {
  if (!changesLoading.value) void loadChanges(true);
}
function retryRead(): void {
  if (changesLoading.value) return;
  keepRetryControl.value = true;
  if (props.watchStatus === 'failed') emit('retryWatch');
  else if (props.service.changesError.value) void props.service.retryChanges();
}
const CHANGE_RENDER_BATCH = 100;
const changeRenderLimit = ref(CHANGE_RENDER_BATCH);
const changesContainer = ref<HTMLElement>();
const loadMoreElements = ref<HTMLElement[]>([]);
const { mode: viewMode, setMode: setViewMode } = gitChangesViewPreferenceService();
const flat = computed(() => viewMode.value === 'flat');
const viewModes = ['tree', 'flat'] as const satisfies readonly GitChangesViewMode[];
const viewModeLabels = {
  tree: 'fileTreeView.tree',
  flat: 'generated.workspaceInspector.changesViewFlat'
} as const;
const collapsedDirectories = ref(new Map<string, Set<string>>());
const repositoryItems = computed(() =>
  visibleChangeRepositories.value.map((repository) => ({
    repository,
    entries: groupGitChangeItems(repository.changes)
  }))
);
const treeRows = computed(
  () =>
    new Map(
      repositoryItems.value.map(({ repository, entries }) => [
        repositoryKey(repository),
        buildGitChangeTree(entries)
      ])
    )
);
const visibleRepositories = computed(() =>
  repositoryItems.value.map(({ repository, entries }) => ({
    repository,
    changes: flat.value
      ? entries.map((entry): GitChangeTreeRow => ({ kind: 'entry', entry, depth: 0 }))
      : visibleGitChangeRows(
          treeRows.value.get(repositoryKey(repository)) ?? [],
          collapsedDirectories.value.get(repositoryKey(repository))
        )
  }))
);
const renderWindow = computed(() => {
  const groups = limitChangeRepositories(visibleRepositories.value, changeRenderLimit.value);
  const count = visibleRepositories.value.reduce((total, group) => total + group.changes.length, 0);
  const boundary =
    count > changeRenderLimit.value
      ? groups.findLast((group) => group.changes.length > 0)?.repository
      : undefined;
  return { groups, boundary };
});
watch([visibleChangeRepositories, flat], () => {
  changeRenderLimit.value = CHANGE_RENDER_BATCH;
});
watch([() => props.target?.nodeId, () => props.target?.workspaceId], () => {
  collapsedDirectories.value.clear();
});

function toggleDirectory(repository: ChangeRepository, path: string): void {
  const key = repositoryKey(repository);
  let collapsed = collapsedDirectories.value.get(key);
  if (collapsed === undefined) {
    collapsedDirectories.value.set(key, new Set([path]));
  } else if (!collapsed.delete(path)) {
    collapsed.add(path);
  }
}
watchEffect(
  (onCleanup) => {
    const element = loadMoreElements.value[0];
    const root = changesContainer.value;
    const limit = changeRenderLimit.value;
    if (!element || !root || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          active &&
          changeRenderLimit.value === limit &&
          entries.some((entry) => entry.isIntersecting)
        )
          changeRenderLimit.value += CHANGE_RENDER_BATCH;
      },
      { root }
    );
    observer.observe(element);
    onCleanup(() => {
      active = false;
      observer.disconnect();
    });
  },
  { flush: 'post' }
);
function worktreeReference(worktree: GitWorktreeSummary): string {
  return (
    worktree.branch ??
    translate('gitWorktrees.detachedHead', {
      head: worktree.head.slice(0, 8)
    })
  );
}

function worktreeStatusLabel(status: GitWorktreeSummary['status']): string {
  if (status === 'CLEAN') return translate('gitWorktrees.clean');
  if (status === 'DIRTY') return translate('gitWorktrees.dirty');
  return translate('gitWorktrees.unavailable');
}

function worktreeStatusType(status: GitWorktreeSummary['status']): 'success' | 'warning' | 'info' {
  if (status === 'CLEAN') return 'success';
  if (status === 'DIRTY') return 'warning';
  return 'info';
}

function repositoryKey(repository: ChangeRepository): string {
  return `${repository.source}:${repository.worktreePath ?? repository.repositoryPath}`;
}

// An unchanged relative path is not enough to reuse a destructive confirmation after a refresh.
function confirmedRepository(repository: ChangeRepository) {
  return repositoryItems.value.find(
    ({ repository: candidate }) =>
      repositoryKey(candidate) === repositoryKey(repository) &&
      candidate.physicalPath === repository.physicalPath &&
      candidate.branch === repository.branch &&
      candidate.head === repository.head
  );
}

function syncLabel(repository: ChangeRepository): string {
  const counts = repository.tracking;
  if (!counts) return '';
  const { upstream, ahead, behind } = counts;
  const detail = translate('gitSync.description', { upstream, ahead, behind });
  return syncSupported?.value &&
    counts.upstreamHead &&
    (counts.ahead || counts.behind) &&
    repository.head &&
    repository.branch
    ? `${translate('gitSync.action')} · ${detail}`
    : detail;
}

async function sync(repository: ChangeRepository): Promise<void> {
  const { tracking, head, branch, repositoryPath, worktreePath } = repository;
  const target = props.target;
  if (
    !target ||
    !tracking ||
    !branch ||
    syncingRepositories.has(repositoryKey(repository)) ||
    restoringPath.value !== undefined
  )
    return;
  if (!tracking.ahead && !tracking.behind) {
    emit('notice', translate('gitSync.local'), 'info');
    return;
  }
  if (!head || !tracking.upstreamHead || !syncSupported.value) return;
  const path = worktreePath || repositoryPath || repository.physicalPath;
  const resultLabel = (message: string) => `${path || repository.repositoryName} · ${message}`;
  const explanation = tracking.ahead
    ? tracking.behind
      ? 'gitSync.confirmMerge'
      : 'gitSync.confirmPush'
    : 'gitSync.confirmPull';
  try {
    await MarMessageBox.confirm(
      h('div', [
        h('strong', { style: { color: 'var(--mar-ui-text-primary)' } }, repository.repositoryName),
        path && path !== repository.repositoryName ? h('div', path) : null,
        h('div', `${branch} → ${tracking.upstream} · ↓ ${tracking.behind} ↑ ${tracking.ahead}`),
        h('p', { style: { marginBlockStart: '8px' } }, translate(explanation))
      ]),
      translate('gitSync.title'),
      {
        signal: dialogSignal(),
        confirmButtonText: translate('gitSync.action'),
        cancelButtonText: translate('generated.workspaceInspector.cancel3')
      }
    );
  } catch {
    return;
  }
  if (!sameTarget(target)) return;
  const latest = confirmedRepository(repository)?.repository.tracking;
  if (
    !latest ||
    latest.upstream !== tracking.upstream ||
    latest.upstreamHead !== tracking.upstreamHead ||
    latest.ahead !== tracking.ahead ||
    latest.behind !== tracking.behind ||
    !syncSupported.value
  ) {
    emit('notice', resultLabel(translate('gitSync.result.changed')), 'warning');
    return;
  }
  try {
    const result = await props.service.syncRepository(
      {
        repositoryPath,
        worktreePath,
        head,
        branch,
        ...tracking,
        upstreamHead: tracking.upstreamHead
      },
      repositoryKey(repository),
      target
    );
    if (!result || !sameTarget(target)) return;
    const type =
      result.outcome === 'current'
        ? 'info'
        : ['merged', 'pulled', 'pushed'].includes(result.outcome)
          ? 'success'
          : ['dirty', 'busy', 'changed', 'conflict', 'unsupported'].includes(result.outcome)
            ? 'warning'
            : 'error';
    emit(
      'notice',
      resultLabel(
        translate(
          `gitSync.result.${result.outcome}`,
          'count' in result ? { count: result.count } : {}
        )
      ),
      type
    );
  } catch (error) {
    if (sameTarget(target))
      emit('notice', resultLabel(translate('gitSync.result.unknown')), 'error', error);
  }
}

function restoreUnavailable(
  repository: ChangeRepository,
  entry?: GitChangeItem
): string | undefined {
  if (repository.changesTruncated) return translate('gitWorktrees.changesTruncated');
  if (entry && !entry.directory && entry.restoreUnavailable) {
    return translate(
      {
        CONFLICT: 'generated.workspaceInspector.restoreConflict',
        RENAME: 'generated.workspaceInspector.restoreRename',
        SUBMODULE: 'generated.workspaceInspector.restoreSubmodule',
        NO_HEAD: 'generated.workspaceInspector.restoreNoHead',
        OCCUPIED: 'generated.workspaceInspector.restoreOccupied'
      }[entry.restoreUnavailable]
    );
  }
  if (headRestoreSupported?.value !== true)
    return translate('generated.workspaceInspector.restoreUnsupported');
  return undefined;
}

function sameTarget(target: WorkspaceFileOperationTarget): boolean {
  return props.target?.nodeId === target.nodeId && props.target.workspaceId === target.workspaceId;
}

function folderRestoreUnavailable(
  repository: ChangeRepository,
  row: Extract<GitChangeTreeRow, { kind: 'folder' }>
): string | undefined {
  // The repository already explains an incomplete list; there is nothing to explain on an untracked-only row.
  if (repository.changesTruncated || !row.hasTrackedChanges) return undefined;
  return (
    restoreUnavailable(repository) ??
    (row.selection ? undefined : translate('generated.workspaceInspector.restoreFolderBlocked'))
  );
}

function canDeleteUntrackedBatch(repository: ChangeRepository): boolean {
  return !repository.changesTruncated && untrackedBatchDeleteSupported.value;
}

function folderDeleteKey(repository: ChangeRepository, path: string): string {
  return `delete:${directoryRestoreKey(repository, path)}`;
}

async function deleteFolderUntracked(
  repository: ChangeRepository,
  path: string,
  paths: readonly string[]
): Promise<void> {
  const target = props.target;
  if (
    !target ||
    restoringPath.value !== undefined ||
    !paths.length ||
    !canDeleteUntrackedBatch(repository)
  )
    return;
  const action = translate('generated.workspaceInspector.deleteUntrackedBatch');
  try {
    await MarMessageBox.confirm(
      h('div', [
        translate('generated.workspaceInspector.confirmFolderDeleteUntracked', {
          repository: repository.repositoryName,
          path,
          count: paths.length
        }),
        h(
          'ul',
          { class: 'git-changes-confirm-files', tabindex: 0, 'aria-label': action },
          paths.map((file) => h('li', { key: file }, file.slice(path.length + 1)))
        )
      ]),
      action,
      {
        signal: dialogSignal(),
        confirmButtonText: translate('generated.workspaceInspector.delete2'),
        cancelButtonText: translate('generated.workspaceInspector.cancel3'),
        type: 'danger'
      }
    );
  } catch {
    return;
  }
  if (!sameTarget(target)) return;
  const current = confirmedRepository(repository);
  if (
    !current ||
    !canDeleteUntrackedBatch(current.repository) ||
    JSON.stringify(
      untrackedDeletePaths(current.entries.filter((entry) => entry.path.startsWith(`${path}/`)))
    ) !== JSON.stringify(paths)
  ) {
    notifyDeleteSelectionChanged();
    return;
  }
  if (
    (await props.service.deleteUntrackedBatch(
      repository,
      folderDeleteKey(repository, path),
      paths,
      target
    )) &&
    sameTarget(target)
  )
    emit(
      'notice',
      translate('generated.workspaceInspector.deletedUntrackedBatch', {
        count: paths.length,
        path
      }),
      'success'
    );
}

async function restoreToHead(
  repository: ChangeRepository,
  path: string,
  selection: HeadRestoreSelection | undefined,
  scope: 'file' | 'folder',
  key: string
): Promise<void> {
  const target = props.target;
  if (!target || restoringPath.value !== undefined || !selection || restoreUnavailable(repository))
    return;
  const action = translate('generated.workspaceInspector.restoreToHead');
  try {
    await MarMessageBox.confirm(
      translate(
        scope === 'folder'
          ? 'generated.workspaceInspector.confirmFolderRestoreToHead'
          : 'generated.workspaceInspector.confirmFileRestoreToHead',
        {
          path: workspaceChangePath({ ...repository, path }),
          repository: repository.repositoryName,
          count: selection.paths.length
        }
      ) +
        (selection.removeAdded.length
          ? ' ' +
            translate('generated.workspaceInspector.restoreRemovesAdded', {
              count: selection.removeAdded.length
            })
          : ''),
      action,
      {
        signal: dialogSignal(),
        confirmButtonText: action,
        cancelButtonText: translate('generated.workspaceInspector.cancel3'),
        type: 'danger'
      }
    );
  } catch {
    return;
  }
  if (!sameTarget(target)) return;
  const current = confirmedRepository(repository);
  const currentSelection =
    current &&
    headRestoreSelection(
      current.entries.filter((entry) =>
        scope === 'folder' ? entry.path.startsWith(`${path}/`) : entry.path === path
      )
    );
  // A background update must never expand or change what this confirmation authorized.
  if (
    !current ||
    restoreUnavailable(current.repository) ||
    !currentSelection ||
    JSON.stringify(currentSelection) !== JSON.stringify(selection)
  ) {
    emit('notice', translate('generated.workspaceInspector.restoreSelectionChanged'), 'warning');
    return;
  }
  if (
    (await props.service.restoreToHead(repository, key, selection, target)) &&
    sameTarget(target)
  ) {
    emit('notice', translate('generated.workspaceInspector.restoredToHead', { path }), 'success');
  }
}

function repositoryKindLabel(source: ChangeRepository['source']): string {
  if (source === 'ROOT') return translate('gitWorktrees.rootRepository');
  if (source === 'SUBMODULE') return translate('gitWorktrees.submodule');
  return translate('gitWorktrees.worktree');
}

function repositoryReference(repository: ChangeRepository): string | undefined {
  if (repository.branch !== null) return repository.branch;
  if (repository.head === undefined) return undefined;
  return translate('gitWorktrees.detachedHead', { head: repository.head.slice(0, 8) });
}

function shortState(state: ChangeEntry['state']): string {
  return { STAGED: 'S', UNSTAGED: 'W', UNTRACKED: '?' }[state];
}

function gitGroupErrorMessage(error: PublicError): string {
  return errorMessage(new ApiError(error.code, error.message, error.parameters, error.details));
}

function notifyDeleteSelectionChanged(): void {
  emit(
    'notice',
    translate('generated.workspaceInspector.deleteUntrackedSelectionChanged'),
    'warning'
  );
}

async function deleteUntracked(repository: ChangeRepository, entry: ChangeEntry): Promise<void> {
  const target = props.target;
  if (!target || restoringPath.value !== undefined) return;
  const path = workspaceChangePath(entry);
  try {
    await MarMessageBox.confirm(
      translate('generated.workspaceInspector.confirmDeleteUntrackedFile', { path }),
      translate('generated.workspaceInspector.deleteUntrackedFile'),
      {
        signal: dialogSignal(),
        confirmButtonText: translate('generated.workspaceInspector.delete2'),
        cancelButtonText: translate('generated.workspaceInspector.cancel3'),
        type: 'danger'
      }
    );
  } catch {
    return;
  }
  if (!sameTarget(target)) return;
  const current = confirmedRepository(repository)?.entries.find(
    (candidate) =>
      !candidate.directory && candidate.path === entry.path && canDeleteUntrackedChange(candidate)
  );
  if (!current || current.directory) {
    notifyDeleteSelectionChanged();
    return;
  }
  if ((await props.service.deleteUntrackedChange(current, target)) && sameTarget(target)) {
    emit('notice', translate('generated.workspaceInspector.deleted', { value0: path }), 'success');
  }
}
</script>

<template>
  <section ref="changesContainer" class="current-changes">
    <MarRegionStatus
      v-if="!refreshBusy && (showRetryControl || changesLoading)"
      class="changes-read-state"
      :placement="changesReady ? 'top' : 'center'"
    >
      <MarButton
        class="mar-region-retry-action"
        v-if="showRetryControl"
        v-tooltip="
          !changesLoading && service.changesError.value
            ? errorMessage(service.changesFailureCause.value)
            : ''
        "
        link
        :aria-description="
          !changesLoading && service.changesError.value
            ? errorMessage(service.changesFailureCause.value)
            : undefined
        "
        :aria-disabled="changesLoading"
        :aria-busy="changesLoading || undefined"
        :aria-label="changesLoading ? translate('generated.workspaceInspector.loading') : undefined"
        @click="retryRead"
      >
        <span v-if="changesLoading" class="mar-inline-loading">
          <MarIcon name="loading-action" />{{ translate('generated.workspaceInspector.loading') }}
        </span>
        <template v-else>{{ translate('common.loadFailedRetry') }}</template>
      </MarButton>
      <p v-else class="mar-region-status" role="status">
        <MarIcon name="loading-action" /> {{ translate('generated.workspaceInspector.loading') }}
      </p>
    </MarRegionStatus>
    <MarAlert
      v-if="changesReady && service.changesFetchFailed.value"
      class="git-fetch-notice"
      type="warning"
      show-icon
      :closable="false"
      :description="translate('gitSync.fetchFailed')"
    />
    <div v-if="visibleGitWorktrees.length > 0" class="git-worktrees">
      <div class="git-worktree-heading">
        <strong>{{ translate('gitWorktrees.title') }}</strong>
        <small v-if="gitWorktreesTruncated">
          {{ translate('gitWorktrees.truncated') }}
        </small>
      </div>
      <ul class="git-worktree-list" :aria-label="translate('gitWorktrees.title')">
        <li
          v-for="(worktree, index) in visibleGitWorktrees"
          :key="`${worktree.directoryName}:${worktree.head}:${index}`"
        >
          <strong v-tooltip="worktree.directoryName" class="git-worktree-name">
            {{ worktree.directoryName }}
          </strong>
          <code v-tooltip="worktreeReference(worktree)">
            {{ worktreeReference(worktree) }}
          </code>
          <span class="git-worktree-statuses">
            <MarTag
              compact
              v-if="worktree.current"
              class="repository-current"
              type="info"
              effect="plain"
            >
              {{ translate('gitWorktrees.current') }}
            </MarTag>
            <MarTag compact :type="worktreeStatusType(worktree.status)" effect="plain">
              {{ worktreeStatusLabel(worktree.status) }}
            </MarTag>
            <MarTag compact v-if="worktree.locked" type="warning" effect="plain">
              {{ translate('gitWorktrees.locked') }}
            </MarTag>
            <MarTag compact v-if="worktree.prunable" type="info" effect="plain">
              {{ translate('gitWorktrees.prunable') }}
            </MarTag>
          </span>
        </li>
      </ul>
    </div>
    <p v-else-if="gitWorktreesTruncated" class="git-worktrees-truncated" role="status">
      {{ translate('gitWorktrees.truncated') }}
    </p>
    <p
      v-for="(error, index) in changeDiscoveryErrors"
      :key="index"
      class="change-repository-empty"
      role="status"
    >
      {{ gitGroupErrorMessage(error) }}
    </p>
    <MarRegionStatus
      v-if="
        changesReady &&
        visibleChangeRepositories.length === 0 &&
        !changesLoading &&
        !changesReadFailed &&
        changeDiscoveryErrors.length === 0 &&
        visibleGitWorktrees.length === 0 &&
        !gitWorktreesTruncated
      "
      class="changes-empty"
    >
      {{ translate('generated.workspaceInspector.theWorkspaceHasNoRepositoriesToDisplay') }}
    </MarRegionStatus>
    <ul v-else-if="visibleChangeRepositories.length > 0" class="change-list">
      <template
        v-for="{ repository, changes: rows } in renderWindow.groups"
        :key="repositoryKey(repository)"
      >
        <li class="change-repository-heading" :data-repository-path="repository.repositoryPath">
          <div class="repository-heading-content">
            <div class="repository-title-row">
              <strong v-tooltip="repository.physicalPath || repository.repositoryPath">
                {{
                  repository.repositoryName ||
                  translate('generated.workspaceInspector.rootRepository')
                }}
              </strong>
              <code
                v-tooltip="repositoryReference(repository)"
                v-if="repositoryReference(repository)"
                class="repository-branch current-branch"
              >
                {{ repositoryReference(repository) }}
              </code>
              <button
                v-if="repository.source === 'ROOT'"
                v-tooltip="translate('generated.workspaceInspector.refreshGitChanges2')"
                class="changes-refresh-button file-explorer-utility-button mar-workbench-action mar-icon-button mar-icon-action"
                :disabled="changesLoading"
                :aria-label="translate('generated.workspaceInspector.refreshGitChanges')"
                :aria-busy="refreshBusy || undefined"
                type="button"
                @click="refreshChanges"
              >
                <MarIcon :name="refreshBusy ? 'loading-action' : 'refresh'" />
              </button>
              <!-- @vue-generic {GitChangesViewMode} -->
              <MarDropdown
                v-if="repository.source === 'ROOT'"
                placement="bottom-end"
                :persistent="false"
                @command="setViewMode"
              >
                <button
                  v-tooltip="translate('generated.workspaceInspector.changesViewLabel')"
                  class="changes-view-button file-explorer-utility-button mar-workbench-action mar-icon-button mar-icon-action"
                  :aria-label="translate('generated.workspaceInspector.changesViewLabel')"
                  type="button"
                >
                  <MarIcon name="adjustments" />
                </button>
                <template #dropdown>
                  <MarDropdownMenu>
                    <MarDropdownItem
                      v-for="mode in viewModes"
                      :key="mode"
                      :command="mode"
                      :checked="viewMode === mode"
                    >
                      {{ translate(viewModeLabels[mode]) }}
                    </MarDropdownItem>
                  </MarDropdownMenu>
                </template>
              </MarDropdown>
            </div>
            <div class="repository-tags-row">
              <MarTag compact class="repository-kind" type="info" effect="plain">
                {{ repositoryKindLabel(repository.source) }}
              </MarTag>
              <MarTag
                compact
                v-if="repository.current"
                class="repository-current"
                type="info"
                effect="plain"
              >
                {{ translate('gitWorktrees.current') }}
              </MarTag>
              <MarTag
                compact
                v-if="repository.status"
                :type="worktreeStatusType(repository.status)"
                effect="plain"
              >
                {{ worktreeStatusLabel(repository.status) }}
              </MarTag>
              <MarTag compact v-if="repository.locked" type="warning" effect="plain">
                {{ translate('gitWorktrees.locked') }}
              </MarTag>
              <MarTag compact v-if="repository.prunable" type="info" effect="plain">
                {{ translate('gitWorktrees.prunable') }}
              </MarTag>
              <button
                v-if="
                  repository.tracking &&
                  repository.branch &&
                  ((!repository.tracking.ahead && !repository.tracking.behind) ||
                    (syncSupported && repository.head && repository.tracking.upstreamHead))
                "
                type="button"
                class="repository-sync-tag"
                v-tooltip="syncLabel(repository)"
                :aria-label="syncLabel(repository)"
                :disabled="
                  syncingRepositories.has(repositoryKey(repository)) || restoringPath !== undefined
                "
                :aria-busy="syncingRepositories.has(repositoryKey(repository))"
                @click="sync(repository)"
              >
                <MarTag compact effect="plain" aria-hidden="true">
                  <MarIcon
                    v-if="syncingRepositories.has(repositoryKey(repository))"
                    name="loading-action"
                  />
                  <span>↓ {{ repository.tracking.behind }} ↑ {{ repository.tracking.ahead }}</span>
                </MarTag>
              </button>
              <MarTag
                compact
                v-else-if="repository.tracking"
                class="repository-sync-tag"
                effect="plain"
                v-tooltip="syncLabel(repository)"
                :aria-label="syncLabel(repository)"
              >
                <span aria-hidden="true"
                  >↓ {{ repository.tracking.behind }} ↑ {{ repository.tracking.ahead }}</span
                >
              </MarTag>
            </div>
            <code
              v-tooltip="repository.repositoryPath"
              v-if="repository.source === 'SUBMODULE' && repository.repositoryPath"
              class="repository-relative-path"
            >
              {{ repository.repositoryPath }}
            </code>
            <code
              v-tooltip="repository.physicalPath"
              v-if="
                (repository.source === 'WORKTREE' || repository.source === 'ROOT') &&
                repository.physicalPath
              "
              class="repository-physical-path"
            >
              {{ repository.physicalPath }}
            </code>
          </div>
        </li>
        <li
          v-if="repository.changes.length === 0 && !repository.changesTruncated"
          class="change-repository-empty"
        >
          {{
            repository.error !== undefined
              ? gitGroupErrorMessage(repository.error)
              : repository.status === 'UNAVAILABLE'
                ? translate('gitWorktrees.unavailable')
                : translate('generated.workspaceInspector.noUncommittedChanges')
          }}
        </li>
        <li v-if="repository.changesTruncated" class="change-repository-empty" role="status">
          {{ translate('gitWorktrees.changesTruncated') }}
        </li>
        <template
          v-for="row in rows"
          :key="
            row.kind === 'folder'
              ? `folder:${row.path}`
              : row.entry.directory
                ? `directory:${row.entry.path}`
                : changeKey(row.entry)
          "
        >
          <li
            v-if="row.kind === 'folder'"
            class="change-entry change-tree-folder mar-inspector-row"
          >
            <button
              v-tooltip="row.path"
              class="change-path change-tree-path mar-inspector-row-action"
              :style="{ '--change-indent': row.depth }"
              :aria-expanded="row.expanded"
              :aria-description="folderRestoreUnavailable(repository, row)"
              type="button"
              @click="toggleDirectory(repository, row.path)"
            >
              <MarIcon
                :name="row.expanded ? 'chevron-down' : 'chevron-right'"
                class="change-tree-chevron"
              />
              <span class="change-file-heading">
                <FileTypeIcon :name="row.name" kind="DIRECTORY" />
                <span class="change-tree-name">{{ row.name }}</span>
              </span>
            </button>
            <div class="change-folder-actions">
              <MarButton
                v-if="row.selection && !restoreUnavailable(repository)"
                v-tooltip="translate('generated.workspaceInspector.restoreToHead')"
                class="change-restore mar-icon-action mar-icon-action--inline"
                text
                :icon="marIcon('undo')"
                :loading="restoringPath === directoryRestoreKey(repository, row.path)"
                :disabled="restoringPath !== undefined || syncingRepositories.size > 0"
                :aria-label="
                  translate('generated.workspaceInspector.restorePathToHead', {
                    path: row.path
                  })
                "
                @click="
                  restoreToHead(
                    repository,
                    row.path,
                    row.selection,
                    'folder',
                    directoryRestoreKey(repository, row.path)
                  )
                "
              />
              <MarButton
                v-if="row.untrackedPaths.length && canDeleteUntrackedBatch(repository)"
                v-tooltip="translate('generated.workspaceInspector.deleteUntrackedBatch')"
                class="change-restore mar-icon-action mar-icon-action--inline"
                text
                :icon="marIcon('delete')"
                :loading="restoringPath === folderDeleteKey(repository, row.path)"
                :disabled="restoringPath !== undefined || syncingRepositories.size > 0"
                :aria-label="
                  translate('generated.workspaceInspector.deleteFolderUntracked', {
                    path: row.path
                  })
                "
                @click="deleteFolderUntracked(repository, row.path, row.untrackedPaths)"
              />
              <span
                v-if="folderRestoreUnavailable(repository, row)"
                v-tooltip="folderRestoreUnavailable(repository, row)"
                class="change-restore-blocked"
                aria-hidden="true"
              >
                <MarIcon name="warning" />
              </span>
            </div>
          </li>
          <li
            v-else
            v-for="entry in [row.entry]"
            :key="entry.directory ? `directory:${entry.path}` : changeKey(entry)"
            class="change-entry"
            :class="entry.directory ? 'change-entry-directory' : 'mar-inspector-row'"
            :style="flat ? undefined : { '--change-indent': row.depth }"
          >
            <template v-if="entry.directory">
              <strong class="change-directory-path">{{ entry.path }}/</strong>
              <span>{{ translate('generated.workspaceInspector.untrackedDirectory') }}</span>
              <span class="change-directory-explanation">
                {{ translate('generated.workspaceInspector.untrackedDirectoryNoDiff') }}
              </span>
            </template>
            <template v-else>
              <button
                v-tooltip="workspaceChangePath(entry)"
                class="change-path mar-inspector-row-action"
                :class="{ 'change-tree-path': !flat }"
                type="button"
                :aria-label="
                  entry.diffAvailable && !usesRawFilePreview(entry.path)
                    ? translate('generated.workspaceInspector.viewDiffFor', {
                        value0: workspaceChangePath(entry)
                      })
                    : translate('generated.workspaceInspector.preview', {
                        value0: workspaceChangePath(entry)
                      })
                "
                @click="emit('open', entry, $event.ctrlKey || $event.metaKey)"
              >
                <span class="change-path-content">
                  <span class="change-file-heading"
                    ><FileTypeIcon :name="changeFileName(entry.path)" /><strong
                      class="change-file-name"
                      >{{ changeFileName(entry.path) }}</strong
                    ></span
                  >
                  <small v-if="flat && changeDirectory(entry.path)" class="change-directory">
                    {{ changeDirectory(entry.path) }}
                  </small>
                </span>
              </button>
              <span class="change-status-group">
                <span
                  v-tooltip="entry.change"
                  class="mar-file-change-status"
                  :data-file-change="entry.change"
                  >{{ shortChange(entry.change) }}</span
                >
                <small
                  v-tooltip="
                    entry.states
                      .map((state) =>
                        translate(
                          {
                            STAGED: 'generated.workspaceInspector.stagedStatus',
                            UNSTAGED: 'generated.workspaceInspector.unstagedStatus',
                            UNTRACKED: 'generated.workspaceInspector.untrackedStatus'
                          }[state]
                        )
                      )
                      .join(' / ')
                  "
                  class="change-layer-status"
                  :data-multiple="entry.states.length > 1 || undefined"
                  >{{ entry.states.map(shortState).join(' ') }}</small
                >
              </span>
              <MarButton
                v-if="
                  entry.state === 'UNTRACKED'
                    ? canDeleteUntrackedChange(entry)
                    : !restoreUnavailable(repository, entry)
                "
                v-tooltip="
                  translate(
                    entry.state === 'UNTRACKED'
                      ? 'generated.workspaceInspector.deleteUntrackedFile'
                      : 'generated.workspaceInspector.restoreToHead'
                  )
                "
                class="change-restore mar-icon-action mar-icon-action--inline"
                text
                :icon="marIcon(entry.state === 'UNTRACKED' ? 'delete' : 'undo')"
                :loading="restoringPath === changeKey(entry)"
                :disabled="restoringPath !== undefined || syncingRepositories.size > 0"
                :aria-label="
                  translate(
                    entry.state === 'UNTRACKED'
                      ? 'generated.workspaceInspector.deleteChangesTo'
                      : 'generated.workspaceInspector.restorePathToHead',
                    { path: workspaceChangePath(entry) }
                  )
                "
                @click="
                  entry.state === 'UNTRACKED'
                    ? deleteUntracked(repository, entry)
                    : restoreToHead(
                        repository,
                        entry.path,
                        headRestoreSelection([entry]),
                        'file',
                        changeKey(entry)
                      )
                "
              />
              <span
                v-else-if="entry.state !== 'UNTRACKED' && !repository.changesTruncated"
                class="change-restore-blocked"
                v-tooltip="restoreUnavailable(repository, entry)"
                :aria-label="restoreUnavailable(repository, entry)"
              >
                <MarIcon name="warning" />
              </span>
            </template>
          </li>
        </template>
        <li
          v-if="repository === renderWindow.boundary"
          ref="loadMoreElements"
          class="change-append-state"
          aria-hidden="true"
        />
      </template>
    </ul>
  </section>
</template>

<style scoped>
:global(.git-changes-confirm-files) {
  max-block-size: 10rem;
  margin-block: 0.5rem 0;
  padding-inline-start: 1.25em;
  overflow: auto;
  white-space: pre-wrap;
}

.git-fetch-notice {
  margin-block-end: 4px;
  inline-size: auto;
  flex: none;
  padding: 6px 8px;
  font-size: var(--mar-font-size-meta);
}

.change-file-heading {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 0.35rem;
}

.change-file-heading strong {
  min-width: 0;
}

.git-worktrees {
  flex: 0 0 auto;
  border-bottom: 1px solid var(--mar-workbench-divider);
  padding-block: 0.15rem 0.4rem;
}

.git-worktree-heading {
  display: flex;
  gap: 0.5rem;
  align-items: baseline;
  justify-content: space-between;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
}

.git-worktree-heading small {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 400;
}

.git-worktree-list {
  display: grid;
  gap: 0.25rem;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  max-height: min(18rem, 35vh);
  margin: 0.3rem 0 0;
  padding: 0;
  list-style: none;
}

.git-worktree-list li {
  display: grid;
  grid-template-columns: minmax(6rem, 0.8fr) minmax(7rem, 1fr) auto;
  gap: 0.45rem;
  align-items: center;
  min-width: 0;
}

.git-worktree-name,
.git-worktree-list code {
  overflow: hidden;
  min-width: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-worktree-name {
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  font-weight: 500;
}

.git-worktree-list code {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.git-worktree-statuses {
  display: flex;
  gap: 0.25rem;
  align-items: center;
  justify-content: flex-end;
}

.git-worktrees-truncated {
  margin: 0;
  border-bottom: 1px solid var(--mar-workbench-divider);
  padding: 0.25rem 2px 0.4rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.change-list {
  container-type: inline-size;
  flex: none;
  margin: 0;
  padding: 0;
  list-style: none;
}

.changes-read-state,
.changes-empty {
  padding: 0.2rem 2px;
}

.changes-read-state button {
  font: inherit;
}

.change-list > .change-append-state {
  display: block;
  height: 1px;
  border: 0;
  padding: 0;
}

.change-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto 20px;
  gap: 7px;
  align-items: center;
  border-top: 1px solid var(--mar-border-subtle);
  padding: 5px 2px;
}

.change-list .change-repository-heading {
  grid-column: 1 / -1;
  grid-template-columns: minmax(0, 1fr);
  margin-top: 0.5rem;
  border-top: 1px solid var(--mar-border-default);
  padding: 0.35rem 0 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  font-weight: 500;
}

.change-list > .change-repository-heading:first-child {
  margin-top: 0;
  border-top: 0;
  padding-top: 0.2rem;
}

.change-list .change-repository-empty {
  grid-column: 1 / -1;
  border-top: 0;
  padding: 0.2rem 2px 0.25rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.change-repository-heading strong {
  color: var(--mar-text-primary);
  font-weight: inherit;
}

.repository-heading-content {
  display: grid;
  gap: 0.2rem;
  min-width: 0;
}

.repository-title-row {
  display: flex;
  gap: 0.4rem;
  align-items: center;
  min-width: 0;
  min-height: var(--mar-workbench-control-size);
}

.repository-title-row strong {
  flex: 0 1 auto;
  overflow: hidden;
  min-width: 0;
  max-width: 60%;
  padding-block: 0.125rem;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.repository-title-row .repository-branch {
  flex: 0 1 auto;
  line-height: 1.2;
}

.repository-title-row :is(.changes-refresh-button, .changes-view-button) {
  --mar-ui-action-icon-size: 14px;
  flex: 0 0 auto;
  font-size: var(--mar-ui-action-icon-size);
}

.repository-title-row .changes-refresh-button {
  margin-inline-start: auto;
}

.repository-tags-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
}

.repository-kind,
.repository-current {
  --mar-ui-tag-border-color: var(--mar-workbench-control-border);
}

.repository-sync-tag {
  --mar-ui-tag-border-color: var(--mar-border-default);
  --mar-ui-tag-text-color: var(--mar-color-git-graph-main);
  font-variant-numeric: tabular-nums;
}

button.repository-sync-tag {
  --mar-ui-action-icon-size: 1em;
  display: inline-grid;
  place-items: center;
  min-block-size: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--mar-radius-marker);
  background: transparent;
  font: inherit;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
}
button.repository-sync-tag:disabled {
  cursor: default;
}
button.repository-sync-tag[aria-busy='true'] {
  cursor: progress;
}
button.repository-sync-tag:focus-visible:not(:where([data-mar-quiet-focus])) {
  outline: 2px solid var(--mar-control-focus);
  outline-offset: -2px;
}
button.repository-sync-tag:enabled:active > .mar-ui-tag {
  background: var(--mar-fill-row-hover);
  border-color: currentColor;
}
@media (hover: hover) {
  button.repository-sync-tag:enabled:hover > .mar-ui-tag {
    background: var(--mar-fill-row-hover);
    border-color: currentColor;
  }
}

.change-repository-heading code {
  margin-left: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 400;
}

.current-branch {
  display: block;
  width: fit-content;
  overflow: hidden;
  min-width: 0;
  max-width: min(46vw, 20rem);
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.repository-physical-path,
.repository-relative-path {
  display: block;
  overflow-wrap: anywhere;
  color: var(--mar-text-secondary);
  line-height: 1.35;
  white-space: normal;
}

.change-list .change-path {
  justify-content: flex-start;
  overflow: hidden;
  min-width: 0;
  height: auto;
  padding: 0;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.change-list .change-entry,
.change-list .change-path {
  border-radius: var(--mar-radius-selection);
}

.change-list > li > span {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.change-list small {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.current-changes {
  margin-top: 0.2rem;
  display: flex;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
  overflow: auto;
  overscroll-behavior: contain;
  padding-inline: var(--mar-inspector-content-inset);
}

@media (max-width: 767px) {
  .git-worktree-list li {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .git-worktree-list code {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .git-worktree-statuses {
    flex-wrap: wrap;
  }
}
</style>

<style scoped>
.change-list li {
  gap: 3px;
  border-top: 0;
  min-height: 18px;
  color: var(--mar-text-primary);
  padding: 0 2px;
}

.change-list .change-entry-directory {
  grid-template-columns: minmax(0, 1fr) auto;
  column-gap: 0.45rem;
  padding: 2px;
}

.change-directory-path {
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  font-weight: 500;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.change-directory-explanation {
  grid-column: 1 / -1;
}

.change-list .change-path {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 18px;
  border: 0;
  background: transparent;
  color: inherit;
  padding: 1px 2px;
  /* Match the icon box so ellipsis clipping leaves room for descenders. */
  line-height: 1rem;
  font-size: var(--mar-font-size-meta);
  text-align: left;
  cursor: pointer;
}

.change-list .change-path:disabled {
  cursor: default;
  opacity: 0.6;
}

.change-list .change-tree-path {
  display: grid;
  grid-template-columns: 0.6rem minmax(0, 1fr);
  column-gap: 0.15rem;
  /* Cap indentation against the list, not the row space left by status and action columns. */
  padding-inline-start: calc(2px + min(var(--change-indent) * 8px, 48px));
  padding-inline-start: calc(2px + min(var(--change-indent) * 8px, 25cqi));
}

.change-tree-chevron {
  font-size: 0.6rem;
  color: var(--mar-text-secondary);
}

/* Reserve the same chevron column for leaves so file and folder labels share a start. */
.change-tree-path > :is(.change-file-heading, .change-path-content) {
  grid-column: 2;
  grid-row: 1;
}

.change-tree-path .change-file-heading {
  flex: 1 1 auto;
  max-width: none;
}

.change-tree-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.change-list .change-tree-folder {
  grid-template-columns: minmax(0, 1fr) auto;
  min-height: 20px;
}

.change-folder-actions {
  display: flex;
  align-items: center;
  min-inline-size: 20px;
}

.change-path-content {
  display: flex;
  width: 100%;
  min-width: 0;
  align-items: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.change-file-heading {
  flex: 0 0 auto;
  overflow: hidden;
  max-width: 60%;
}

.change-file-heading .change-file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.change-list .change-file-name,
.change-list .change-directory {
  display: inline;
}

.change-list .change-file-name {
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  font-weight: 500;
}

.change-list .change-directory {
  flex: 1 1 auto;
  overflow: hidden;
  min-width: 0;
  margin-left: 0.45rem;
  color: var(--mar-text-secondary);
  font-family: inherit;
  font-size: var(--mar-font-size-nano);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.change-list > li > small {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1;
}

.change-list:has(.change-layer-status[data-multiple]) {
  --change-layer-width: 2.25em;
}

.change-status-group {
  display: grid;
  grid-template-columns: 1em var(--change-layer-width, 1em);
  text-align: center;
  align-items: center;
  gap: 0.4em;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1;
  white-space: nowrap;
}

.change-status-group > .mar-file-change-status {
  color: var(--mar-file-change-fg, var(--mar-text-secondary));
}

.change-status-group > * {
  text-box: trim-both cap alphabetic;
}

.change-layer-status {
  font-size: inherit;
}

.change-list .change-restore {
  --mar-ui-action-icon-size: 12px;
  display: inline-flex;
  inline-size: 20px;
  min-inline-size: 20px;
  block-size: 20px;
  align-items: center;
  justify-content: center;
  padding: 0;
  font-size: var(--mar-ui-action-icon-size);
}

:deep(.change-list .change-restore.mar-ui-button) {
  min-height: 20px;
}
.change-restore-blocked {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  width: 20px;
  font-size: 12px;
  color: var(--mar-text-secondary);
}
</style>
