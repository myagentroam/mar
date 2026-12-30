<script setup lang="ts">
import ManagementReadFailure from '../settings/ManagementReadFailure.vue';
import ManagementScope from '../settings/ManagementScope.vue';
import { createOwnershipFilter } from '../settings/ownership-filter.js';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import './skill-management-filters.css';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarTabPane, MarTabs } from '@myagentroam/mar-ui/tabs';
import { MarCheckTag } from '@myagentroam/mar-ui/check-tag';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarSwitch } from '@myagentroam/mar-ui/switch';

import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { createCatalogUpdateService } from '../../service/catalog-update-service.js';
import { createManagementFormService } from '../../service/management-form-service.js';
import { watchManagementPageFailure } from '../../service/management-page-feedback.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { managementDateTime } from '../../util/time-presentation.js';
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import {
  createSkillCenterService,
  type SkillCandidateCard,
  type SkillSourceCard,
  type SkillSourceInput,
  type SkillFavoriteInput
} from '../../service/skill-center-service';
import { skillErrorMessage } from '../../util/skill-errors';
import SkillDetailsDialog, { type SkillDetails } from './SkillDetailsDialog.vue';
import { translate } from '../../service/locale-preference-service';

import ManagementPagination from '../settings/ManagementPagination.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';

const props = defineProps<{
  organizationScope?: boolean;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  scopeLabel?: (scope: string) => string;
  loadExtension?: () => Promise<void>;
  sourceContext?: Readonly<Record<string, unknown>>;
  catalogContext?: Readonly<Record<string, unknown>>;
  ownershipRules?: FormRules;
  submitSource?: (input: SkillSourceInput) => Promise<unknown>;
  submitFavorite?: (input: SkillFavoriteInput) => Promise<unknown>;
}>();
const { scopes: managementScopes, scope: managementScope } = createOwnershipFilter(
  () => props.organizationScope === true
);

const emit = defineEmits<{ openSource: []; openCatalog: [] }>();
const service = createSkillCenterService(props.request, {
  ...(props.submitSource === undefined ? {} : { submitSource: props.submitSource }),
  ...(props.submitFavorite === undefined ? {} : { submitFavorite: props.submitFavorite })
});
// Source definitions are a complete configuration snapshot, unlike directory entries.
// Deployment presets are shared, not owned by either selectable scope.
const displayedSources = computed(() =>
  service.sources.value.filter(
    (source) => source.scope === 'ENTERPRISE' || source.scope === managementScope.value
  )
);
const pagination = service.catalogPage;
watchManagementPageFailure(pagination);
const sourceDialog = ref(false);
const catalogDialog = ref(false);
const editDialog = ref(false);
const detailsOpen = ref(false);
const sourceSkillsState = ref<'idle' | 'loading' | 'settled' | 'failed'>('idle');
let sourceReadRevision = 0;
const catalogLoading = computed(() => pagination.loading.value && !pagination.loadingMore.value);
const upgradingSkillId = ref<string>();
const sourceForm = ref<FormInstance>();
const catalogForm = ref<FormInstance>();
const editForm = ref<FormInstance>();
const { saving, submit, confirm } = createManagementFormService(
  () => props.writable,
  () => service.loading.value
);
const pendingCandidate = ref<SkillCandidateCard>();
const pendingFavorite = ref<(typeof service.favorites.value)[number]>();
const skillDetails = ref<SkillDetails>();
const updates = createCatalogUpdateService(
  pagination.items,
  (skill) => skill.commitSha,
  async (id) => {
    const result = await service.checkUpdate(id);
    return result.updateAvailable ? result.latestCommitSha : undefined;
  }
);
const catalogQuery = pagination.keyword;
const selectedCatalogCategory = pagination.category;
const activeSkillTab = ref<'source' | 'catalog'>('source');
const sourceDraft = reactive({
  name: '',
  locator: ''
});
const catalogDraft = reactive({
  featured: false,
  tags: [] as string[]
});
const editDraft = reactive({ featured: false, tags: [] as string[] });
const rules = computed<FormRules>(() => ({
  name: [
    {
      required: true,
      message: translate('generated.skillSourceManagementPage.enterASourceName'),
      trigger: 'blur'
    }
  ],
  locator: [
    {
      required: true,
      message: translate('generated.skillSourceManagementPage.enterARepositoryURL'),
      trigger: 'blur'
    },
    {
      validator: (_rule, value: unknown, callback) => {
        const locator = typeof value === 'string' ? value.trim() : '';
        if (
          /^https:\/\//u.test(locator) ||
          /^git@[A-Za-z0-9.-]+:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+(?:\.git)?$/u.test(locator)
        )
          callback();
        else
          callback(
            new Error(
              translate('generated.skillSourceManagementPage.enterAnHTTPSOrGitSSHRepository')
            )
          );
      },
      trigger: 'blur'
    }
  ],

  tags: [
    {
      validator: (_rule, value: unknown, callback) => {
        const tags = Array.isArray(value) ? value.map((tag) => String(tag).trim()) : [];
        if (tags.some((tag) => tag.length === 0 || tag.length > 32))
          callback(
            new Error(
              translate('generated.skillSourceManagementPage.eachTagMustContain132Characters')
            )
          );
        else if (new Set(tags.map((tag) => tag.toLocaleLowerCase())).size !== tags.length)
          callback(
            new Error(translate('generated.skillSourceManagementPage.duplicateTagsAreNotAllowed'))
          );
        else callback();
      },
      trigger: 'change'
    }
  ]
}));
const selectedSource = computed(() =>
  service.sources.value.find((source) => source.id === service.selectedSourceId.value)
);
const catalogTags = pagination.tags;
const filteredFavorites = service.favorites;
onMounted(() => {
  pagination.start();
  void loadPage();
});
onUnmounted(() => {
  sourceReadRevision++;
  pagination.dispose();
});
watch(
  service.selectedSourceId,
  () => {
    sourceReadRevision++;
    service.query.value = '';
    sourceSkillsState.value = 'idle';
    catalogDialog.value = false;
    pendingCandidate.value = undefined;
  },
  { flush: 'sync' }
);

async function loadPage(): Promise<void> {
  await Promise.all([
    readSources(),
    run(service.loadCatalog),
    run(async () => props.loadExtension?.())
  ]);
}

async function run(operation: () => Promise<void>, success?: string): Promise<void> {
  try {
    await operation();
    if (success !== undefined) showMessage(success, 'success');
  } catch (error) {
    if (error === pagination.error.value) return;
    showMessage(
      skillErrorMessage(
        error,
        translate('generated.skillSourceManagementPage.theSkillSourceOperationDidNotComplete')
      ),
      'error',
      error
    );
  }
}

function openSourceDialog(): void {
  Object.assign(sourceDraft, {
    name: '',
    locator: ''
  });
  emit('openSource');
  sourceDialog.value = true;
}

async function addSource(): Promise<void> {
  await submit(sourceForm, sourceDialog, async (close) => {
    await run(async () => {
      await service.addSource(
        {
          name: sourceDraft.name.trim(),
          locator: sourceDraft.locator.trim()
        },
        undefined,
        () => {
          managementScope.value =
            props.sourceContext?.['scope'] === 'ORGANIZATION' ? 'ORGANIZATION' : 'PERSONAL';
          close();
          void readSources(true);
        }
      );
    }, translate('generated.skillSourceManagementPage.skillSourceAdded'));
  });
}

function openCatalogDialog(candidate: SkillCandidateCard): void {
  pendingCandidate.value = candidate;
  Object.assign(catalogDraft, {
    featured: false,
    tags: []
  });
  emit('openCatalog');
  catalogDialog.value = true;
}

function showCandidateDetails(candidate: SkillCandidateCard): void {
  skillDetails.value = {
    name: candidate.name,
    description: candidate.description,
    source: candidate.source,
    ...(candidate.skillPath === null ? {} : { path: candidate.skillPath }),
    ...(candidate.installs === null ? {} : { installs: candidate.installs })
  };
  detailsOpen.value = true;
}

function showSourceDetails(source: SkillSourceCard): void {
  skillDetails.value = {
    name: source.name,
    description: '',
    source: source.locator,
    scope: scopeLabel(source.scope),
    status: source.enabled
      ? translate('generated.skillSourceManagementPage.enabled')
      : translate('generated.skillSourceManagementPage.disabled')
  };
  detailsOpen.value = true;
}

function showFavoriteDetails(skill: (typeof service.favorites.value)[number]): void {
  skillDetails.value = {
    name: skill.normalizedName,
    description: skill.description,
    source: skill.repositoryIdentity,
    scope: scopeLabel(skill.scope),
    path: skill.skillPath,
    version: skill.commitSha.slice(0, 8),
    updatedAt: formatUpdatedAt(skill.updatedAt),
    featured: skill.featured,
    tags: skill.tags
  };
  detailsOpen.value = true;
}

function openEditDialog(skill: (typeof service.favorites.value)[number]): void {
  pendingFavorite.value = skill;
  editDraft.featured = skill.featured;
  editDraft.tags = [...skill.tags];
  editDialog.value = true;
}

async function savePresentation(): Promise<void> {
  const entry = pendingFavorite.value;
  if (!entry?.manageable) return;
  await submit(editForm, editDialog, async (close) => {
    if (entry !== pendingFavorite.value) return;
    await run(async () => {
      await service.updatePresentation(
        entry.id,
        {
          featured: editDraft.featured,
          tags: editDraft.tags.map((tag) => tag.trim())
        },
        () => {
          close();
          syncCatalog();
        }
      );
    }, translate('generated.skillSourceManagementPage.skillInformationUpdated'));
  });
}

async function selectSource(sourceId: string): Promise<void> {
  service.selectedSourceId.value = sourceId;
  await run(loadSourceSkills);
}

async function loadSourceSkills(): Promise<void> {
  await readSourceSkills(service.loadCandidates, selectedSource.value?.kind === 'REPOSITORY');
}

async function searchSourceSkills(): Promise<void> {
  if (!selectedSource.value?.enabled || service.loading.value) return;
  await readSourceSkills(
    service.search,
    selectedSource.value.kind !== 'SKILLS_SH' || service.query.value.trim() !== ''
  );
}

async function readSourceSkills(read: () => Promise<void>, shouldRead: boolean): Promise<void> {
  const revision = ++sourceReadRevision;
  sourceSkillsState.value = shouldRead ? 'loading' : 'idle';
  service.candidates.value = [];
  try {
    await read();
    if (shouldRead && revision === sourceReadRevision) sourceSkillsState.value = 'settled';
  } catch {
    if (shouldRead && revision === sourceReadRevision) sourceSkillsState.value = 'failed';
  }
}

async function readSources(afterWrite = false): Promise<void> {
  const previous = service.selectedSourceId.value;
  try {
    if (!(await service.loadSources(afterWrite))) return;
  } catch {
    // The source table owns its read failure; discovery has a separate lifecycle.
    return;
  }
  if (!afterWrite || service.selectedSourceId.value !== previous) await run(loadSourceSkills);
}
function syncCatalog() {
  catalogReferencesFailed.value = false;
  void service.loadCatalog(true).catch(() => {
    // The page service exposes a failed list read; any separate reference failure needs a local retry.
    catalogReferencesFailed.value = !pagination.failure.value;
  });
}
const catalogReferencesFailed = ref(false);

async function confirmSourceStatusChange(source: SkillSourceCard): Promise<void> {
  try {
    if (
      !(await confirm(
        source.enabled
          ? translate('generated.skillSourceManagementPage.confirmDisableSkillSource', {
              value0: source.name
            })
          : translate('generated.skillSourceManagementPage.confirmEnableSkillSource', {
              value0: source.name
            }),
        translate('generated.skillSourceManagementPage.updateSkillSourceStatus'),
        {
          submit: () => service.setSourceEnabled(source.id, !source.enabled, false),
          confirmButtonText: source.enabled
            ? translate('generated.skillSourceManagementPage.disable')
            : translate('generated.skillSourceManagementPage.enable'),
          cancelButtonText: translate('generated.skillSourceManagementPage.cancel2')
        }
      ))
    )
      return;
  } catch (error) {
    if (isDialogCancellation(error)) return;
    showMessage(
      skillErrorMessage(
        error,
        translate('generated.skillSourceManagementPage.unableToConfirmSourceStatusChange')
      ),
      'error',
      error
    );
    return;
  }
  showMessage(translate('generated.skillSourceManagementPage.skillSourceStatusUpdated'), 'success');
  void readSources(true);
}

async function addToCatalog(): Promise<void> {
  const candidate = pendingCandidate.value;
  const revision = sourceReadRevision;
  if (!candidate || !service.candidates.value.includes(candidate)) return;
  await submit(catalogForm, catalogDialog, async (close) => {
    if (revision !== sourceReadRevision || candidate !== pendingCandidate.value) return;
    const tags = catalogDraft.tags.map((tag) => tag.trim());
    await run(async () => {
      await service.favorite(
        candidate,
        { featured: catalogDraft.featured, tags },
        undefined,
        () => {
          close();
          syncCatalog();
          void readSources(true);
        }
      );
    }, translate('generated.skillSourceManagementPage.skillAddedToTheCatalog'));
  });
}

async function checkSkillUpdate(skill: (typeof service.favorites.value)[number]): Promise<void> {
  await run(async () => {
    const available = await updates.check(skill);
    if (available === undefined) return;
    showMessage(
      available
        ? translate('generated.skillSourceManagementPage.updateAvailable')
        : translate('generated.skillSourceManagementPage.alreadyUpToDate'),
      'info'
    );
  });
}

async function upgradeSkill(skill: (typeof service.favorites.value)[number]): Promise<void> {
  upgradingSkillId.value = skill.id;
  try {
    await run(async () => {
      await service.upgrade(skill.id, false);
      syncCatalog();
      updates.clear(skill.id);
    }, translate('generated.skillSourceManagementPage.catalogSkillUpdated'));
  } finally {
    upgradingSkillId.value = undefined;
  }
}

function formatUpdatedAt(timestamp: number): string {
  return managementDateTime(timestamp);
}

async function removeSource(source: SkillSourceCard): Promise<void> {
  try {
    if (
      !(await confirm(
        translate('generated.skillSourceManagementPage.deleteSkillSource', { value0: source.name }),
        translate('generated.skillSourceManagementPage.deleteSkillSource2'),
        {
          type: 'danger',
          submit: () => service.removeSource(source.id, false),
          confirmButtonText: translate('generated.skillSourceManagementPage.delete'),
          cancelButtonText: translate('generated.skillSourceManagementPage.cancel')
        }
      ))
    )
      return;
  } catch (error) {
    if (isDialogCancellation(error)) return;
    showMessage(
      skillErrorMessage(
        error,
        translate('generated.skillSourceManagementPage.unableToConfirmDeletionTryAgainLater')
      ),
      'error',
      error
    );
    return;
  }
  showMessage(translate('generated.skillSourceManagementPage.skillSourceDeleted'), 'success');
  void readSources(true);
}

async function removeSkill(id: string, name: string): Promise<void> {
  try {
    if (
      !(await confirm(
        translate('generated.skillSourceManagementPage.removeFromTheSkillCatalogInstalledCopies', {
          value0: name
        }),
        translate('generated.skillSourceManagementPage.removeSkill'),
        {
          type: 'danger',
          submit: () => service.remove(id, false),
          confirmButtonText: translate('generated.skillSourceManagementPage.remove'),
          cancelButtonText: translate('generated.skillSourceManagementPage.cancel2')
        }
      ))
    )
      return;
  } catch (error) {
    if (isDialogCancellation(error)) return;
    showMessage(
      skillErrorMessage(
        error,
        translate('generated.skillSourceManagementPage.unableToConfirmRemovalTryAgainLater')
      ),
      'error',
      error
    );
    return;
  }
  showMessage(translate('generated.skillSourceManagementPage.skillRemoved'), 'success');
  syncCatalog();
}

function isDialogCancellation(error: unknown): boolean {
  return error === 'cancel' || error === 'close';
}

function scopeLabel(scope: string): string {
  return props.scopeLabel?.(scope) ?? translate('generated.skillSourceManagementPage.personal');
}
</script>

<template>
  <section class="mar-management-page">
    <ManagementScope v-model="managementScope" resource="skill" :scopes="managementScopes" />
    <div class="mar-table-actions">
      <MarButton
        type="primary"
        :icon="marIcon('plus')"
        :disabled="!writable || saving"
        @click="openSourceDialog"
        >{{ translate('generated.skillSourceManagementPage.addSkillSource') }}</MarButton
      >
    </div>
    <ManagementReadFailure
      v-if="service.sourceReadFailed.value && displayedSources.length"
      :message="translate('common.listStale')"
      @retry="readSources()"
    />
    <MarTable
      class="clickable-rows skill-source-table"
      :data="displayedSources"
      :aria-busy="service.sourcesLoading.value"
      row-key="id"
      @row-click="showSourceDetails"
    >
      <template v-if="service.sourceReadFailed.value" #empty
        ><ManagementReadFailure @retry="readSources()"
      /></template>
      <template v-if="service.sourcesLoading.value" #loading>
        <span role="progressbar" :aria-label="translate('common.loading')">
          <MarBusyIndicator class="mar-read-loading-indicator" />
        </span>
      </template>
      <MarTableColumn
        prop="name"
        :label="translate('generated.skillSourceManagementPage.name')"
        sortable
        min-width="180"
      />
      <MarTableColumn
        :label="translate('generated.skillSourceManagementPage.scope')"
        width="144"
        show-overflow-tooltip
        ><template #default="{ row }">{{ scopeLabel(row.scope) }}</template></MarTableColumn
      >
      <MarTableColumn
        prop="locator"
        :label="translate('generated.skillSourceManagementPage.uRL')"
        min-width="280"
        show-overflow-tooltip
      />
      <MarTableColumn :label="translate('generated.skillSourceManagementPage.status')" width="110"
        ><template #default="{ row }"
          ><MarTag :type="row.enabled ? 'success' : 'info'" effect="plain">{{
            row.enabled
              ? translate('generated.skillSourceManagementPage.enabled')
              : translate('generated.skillSourceManagementPage.disabled')
          }}</MarTag></template
        ></MarTableColumn
      >
      <MarTableColumn :label="translate('generated.skillSourceManagementPage.actions')" :width="180"
        ><template #default="{ row }">
          <div class="mar-row-actions" @click.stop>
            <MarButton
              link
              :icon="marIcon('power')"
              :disabled="!writable || !row.manageable || service.loading.value"
              @click="confirmSourceStatusChange(row)"
              >{{
                row.enabled
                  ? translate('generated.skillSourceManagementPage.disable')
                  : translate('generated.skillSourceManagementPage.enable')
              }}</MarButton
            >
            <MarButton
              v-if="!row.builtIn"
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="!writable || !row.manageable || service.loading.value"
              @click="removeSource(row)"
              >{{ translate('generated.skillSourceManagementPage.delete2') }}</MarButton
            >
          </div>
        </template></MarTableColumn
      >
    </MarTable>

    <MarTabs v-model="activeSkillTab" class="skill-management-tabs">
      <MarTabPane
        :label="translate('generated.skillSourceManagementPage.sourceSkills')"
        name="source"
      >
        <div class="mar-management-filter">
          <MarSelect
            :model-value="service.selectedSourceId.value"
            class="mar-management-filter__source"
            :aria-label="translate('generated.skillSourceManagementPage.selectASkillSource')"
            :placeholder="
              translate('generated.skillSourceManagementPage.selectAnEnabledSkillSource')
            "
            :disabled="service.loading.value"
            @change="selectSource"
          >
            <MarOption
              v-for="source in service.sources.value.filter((item) => item.enabled)"
              :key="source.id"
              :label="source.name"
              :value="source.id"
            />
          </MarSelect>
          <MarInput
            v-model="service.query.value"
            class="mar-management-filter__query"
            clearable
            :placeholder="
              translate('generated.skillSourceManagementPage.enterASkillNameOrDescription')
            "
            @keyup.enter="run(searchSourceSkills)"
            :clear-icon="marIcon('clear-input')"
          >
            <template #append>
              <MarButton
                :icon="marIcon('search')"
                :disabled="!selectedSource?.enabled || service.loading.value"
                @click="run(searchSourceSkills)"
                >{{ translate('generated.skillSourceManagementPage.search') }}</MarButton
              >
            </template>
          </MarInput>
        </div>
        <!-- Keep discovery results in query order rather than sorting the returned subset. -->
        <div class="skill-table-section">
          <MarTable
            v-if="sourceSkillsState !== 'idle'"
            class="clickable-rows source-skill-table"
            :data="service.candidates.value"
            :aria-busy="sourceSkillsState === 'loading'"
            row-key="id"
            @row-click="showCandidateDetails"
          >
            <template v-if="sourceSkillsState === 'failed'" #empty
              ><ManagementReadFailure @retry="searchSourceSkills"
            /></template>
            <template v-if="sourceSkillsState === 'loading'" #loading>
              <span role="progressbar" :aria-label="translate('common.loading')">
                <MarBusyIndicator class="mar-read-loading-indicator" />
              </span>
            </template>
            <MarTableColumn
              prop="name"
              :label="translate('generated.skillSourceManagementPage.name')"
              min-width="180"
            />
            <MarTableColumn
              prop="source"
              :label="translate('generated.skillDetailsDialog.source')"
              min-width="180"
              show-overflow-tooltip
            />
            <MarTableColumn
              prop="description"
              :label="translate('conversationTemplates.description')"
              min-width="280"
              show-overflow-tooltip
            >
              <template #default="{ row }">
                {{
                  row.description ||
                  translate(
                    'generated.skillSourceManagementPage.noDescriptionWasProvidedByThisSource'
                  )
                }}
              </template>
            </MarTableColumn>
            <MarTableColumn
              :label="translate('generated.skillSourceManagementPage.actions')"
              :width="180"
            >
              <template #default="{ row }">
                <div class="mar-row-actions" @click.stop>
                  <MarButton
                    link
                    :icon="marIcon('plus')"
                    :disabled="!writable || service.loading.value"
                    @click="openCatalogDialog(row)"
                    >{{ translate('generated.skillSourceManagementPage.addToCatalog') }}</MarButton
                  >
                </div>
              </template>
            </MarTableColumn>
          </MarTable>
          <MarRegionStatus v-else-if="!service.loading.value" class="mar-region-status--list">
            {{
              selectedSource
                ? translate('generated.skillSourceManagementPage.noPopularSkillsAreAvailableEnterA')
                : translate('generated.skillSourceManagementPage.selectAnEnabledSkillSource2')
            }}
          </MarRegionStatus>
        </div>
      </MarTabPane>

      <MarTabPane
        :label="translate('generated.skillSourceManagementPage.catalogSkills')"
        name="catalog"
      >
        <div class="mar-management-filter mar-management-filter--stacked">
          <MarInput
            v-model="catalogQuery"
            class="mar-management-filter__query"
            clearable
            :placeholder="
              translate('generated.skillSourceManagementPage.searchSkillNamesOrDescriptions')
            "
            :clear-icon="marIcon('clear-input')"
          />
          <div
            class="mar-management-category-strip"
            role="group"
            :aria-label="translate('generated.skillSourceManagementPage.catalogSkillCategories')"
          >
            <MarCheckTag
              :checked="selectedCatalogCategory === ''"
              @click="selectedCatalogCategory = ''"
            >
              {{ translate('generated.skillSourceManagementPage.all') }}
            </MarCheckTag>
            <MarCheckTag
              v-for="tag in catalogTags"
              :key="tag"
              :checked="selectedCatalogCategory === tag"
              @click="selectedCatalogCategory = tag"
            >
              {{ tag }}
            </MarCheckTag>
          </div>
        </div>
        <div class="skill-table-section">
          <ManagementReadFailure
            v-if="pagination.failure.value?.background || catalogReferencesFailed"
            :message="translate('common.listStale')"
            @retry="syncCatalog"
          />
          <MarTable
            class="clickable-rows catalog-skill-table"
            @sort-change="pagination.sort"
            :data="filteredFavorites"
            :aria-busy="catalogLoading"
            row-key="id"
            @row-click="showFavoriteDetails"
          >
            <template v-if="pagination.initialFailure.value" #empty
              ><ManagementReadFailure @retry="pagination.retry"
            /></template>
            <template v-if="catalogLoading" #loading>
              <span role="progressbar" :aria-label="translate('common.loading')">
                <MarBusyIndicator class="mar-read-loading-indicator" />
              </span>
            </template>
            <MarTableColumn
              prop="normalizedName"
              :label="translate('generated.skillSourceManagementPage.name')"
              sortable="custom"
              min-width="170"
            />
            <MarTableColumn
              prop="repositoryIdentity"
              :label="translate('generated.skillDetailsDialog.source')"
              min-width="180"
              show-overflow-tooltip
            />
            <MarTableColumn
              :label="translate('generated.skillSourceManagementPage.scope')"
              width="144"
              show-overflow-tooltip
            >
              <template #default="{ row }">{{ scopeLabel(row.scope) }}</template>
            </MarTableColumn>
            <MarTableColumn
              prop="description"
              :label="translate('conversationTemplates.description')"
              min-width="260"
              show-overflow-tooltip
            >
              <template #default="{ row }">
                {{
                  row.description ||
                  translate(
                    'generated.skillSourceManagementPage.noDescriptionIsAvailableForThisSkill'
                  )
                }}
              </template>
            </MarTableColumn>
            <MarTableColumn
              :label="translate('generated.skillDetailsDialog.version')"
              min-width="170"
            >
              <template #default="{ row }">
                <span>{{ row.commitSha.slice(0, 8) }}</span>
                <span class="table-meta">
                  {{ translate('generated.skillSourceManagementPage.updated') }}
                  {{ formatUpdatedAt(row.updatedAt) }}
                </span>
              </template>
            </MarTableColumn>
            <MarTableColumn :label="translate('generated.skillDetailsDialog.tags')" min-width="150">
              <template #default="{ row }">
                <div v-if="row.featured || row.tags.length > 0" class="skill-tags">
                  <MarTag v-if="row.featured" type="warning" effect="plain"
                    >★ {{ translate('generated.skillSourceManagementPage.featured') }}</MarTag
                  >
                  <MarTag v-for="tag in row.tags" :key="tag" type="info" effect="plain">{{
                    tag
                  }}</MarTag>
                </div>
              </template>
            </MarTableColumn>
            <MarTableColumn
              :label="translate('generated.skillSourceManagementPage.actions')"
              min-width="360"
            >
              <template #default="{ row }">
                <div class="mar-row-actions" @click.stop>
                  <MarButton
                    link
                    :icon="marIcon('edit')"
                    :disabled="!writable || !row.manageable || service.loading.value"
                    @click="openEditDialog(row)"
                    >{{ translate('generated.skillSourceManagementPage.edit') }}</MarButton
                  >
                  <MarButton
                    v-if="!updates.latest(row)"
                    link
                    :icon="marIcon('refresh')"
                    :loading="updates.checking(row)"
                    :disabled="!writable || !row.manageable || service.loading.value"
                    @click="checkSkillUpdate(row)"
                    >{{
                      translate('generated.skillSourceManagementPage.checkForUpdates')
                    }}</MarButton
                  >
                  <MarButton
                    v-else
                    link
                    :icon="marIcon('retry')"
                    :loading="upgradingSkillId === row.id"
                    :disabled="!writable || !row.manageable || service.loading.value"
                    @click="upgradeSkill(row)"
                    >{{ translate('generated.skillSourceManagementPage.updateTo') }}
                    {{ updates.latest(row)?.slice(0, 8) }}</MarButton
                  >
                  <MarButton
                    link
                    type="danger"
                    :icon="marIcon('delete')"
                    :disabled="!writable || !row.manageable || service.loading.value"
                    @click="removeSkill(row.id, row.normalizedName)"
                    >{{ translate('generated.skillSourceManagementPage.remove2') }}</MarButton
                  >
                </div>
              </template>
            </MarTableColumn>
          </MarTable>

          <ManagementPagination
            :total="pagination.total.value"
            :page="pagination.page.value"
            :mobile="pagination.mobileViewport.value"
            :mobile-visible-count="pagination.mobileVisibleCount.value"
            :loading="pagination.loading.value"
            :loading-more="pagination.loadingMore.value"
            :has-more="pagination.hasMore.value"
            @page="pagination.setPage"
            :failed="pagination.failure.value !== undefined"
            :incremental-failed="pagination.failure.value?.incremental === true"
            :error="pagination.failure.value?.error"
            :context-key="pagination.contextKey.value"
            @retry="pagination.retry"
            @load-more="pagination.loadMore"
          />
        </div>
      </MarTabPane>
    </MarTabs>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="sourceDialog"
      v-model="sourceDialog"
      :doing="saving"
      :title="translate('generated.skillSourceManagementPage.addSkillSource2')"
      width="min(520px, calc(100vw - 32px))"
    >
      <MarForm
        ref="sourceForm"
        :disabled="saving || !writable"
        scroll-to-error
        :model="{ ...sourceContext, ...sourceDraft }"
        :rules="{ ...ownershipRules, ...rules }"
        label-position="top"
      >
        <MarFormItem :label="translate('generated.skillSourceManagementPage.name2')" prop="name"
          ><MarInput v-model="sourceDraft.name" maxlength="128"
        /></MarFormItem>
        <MarFormItem
          :label="translate('generated.skillSourceManagementPage.repositoryURL')"
          prop="locator"
          ><MarInput
            v-model="sourceDraft.locator"
            :placeholder="
              translate('generated.skillSourceManagementPage.httpsGithubComOrgRepoOrGit')
            "
        /></MarFormItem>
        <p class="form-hint">
          {{
            translate('generated.skillSourceManagementPage.gitRepositoriesUseTheServerProcessUser')
          }}
        </p>
        <slot name="source-ownership">
          <MarFormItem :label="translate('generated.skillSourceManagementPage.scope2')">
            <MarSelect
              model-value="PERSONAL"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
              ><MarOption
                value="PERSONAL"
                :label="translate('generated.skillSourceManagementPage.personal2')"
            /></MarSelect>
          </MarFormItem>
        </slot>
      </MarForm>
      <template #footer
        ><MarButton :disabled="saving" @click="sourceDialog = false">{{
          translate('generated.skillSourceManagementPage.cancel3')
        }}</MarButton
        ><MarButton
          type="primary"
          :loading="saving"
          :disabled="!writable || service.loading.value"
          @click="addSource"
          >{{ translate('generated.skillSourceManagementPage.add') }}</MarButton
        ></template
      >
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="catalogDialog"
      v-model="catalogDialog"
      :doing="saving"
      :title="translate('generated.skillSourceManagementPage.addToCatalog2')"
      width="min(460px, calc(100vw - 32px))"
    >
      <MarForm
        ref="catalogForm"
        :disabled="saving || !writable"
        scroll-to-error
        :model="{ ...catalogContext, ...catalogDraft }"
        :rules="{ ...ownershipRules, ...rules }"
        label-position="top"
      >
        <slot name="catalog-ownership">
          <MarFormItem :label="translate('generated.skillSourceManagementPage.availability')">
            <MarSelect
              model-value="PERSONAL"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
              ><MarOption
                value="PERSONAL"
                :label="translate('generated.skillSourceManagementPage.personal3')"
            /></MarSelect>
          </MarFormItem>
        </slot>
        <MarFormItem :label="translate('generated.skillSourceManagementPage.featured2')">
          <MarSwitch v-model="catalogDraft.featured" />
        </MarFormItem>
        <MarFormItem :label="translate('generated.skillSourceManagementPage.tags')" prop="tags">
          <MarSelect
            v-model="catalogDraft.tags"
            multiple
            filterable
            allow-create
            default-first-option
            :multiple-limit="10"
            :placeholder="translate('generated.skillSourceManagementPage.enterATagAndPressEnterUp')"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption v-for="tag in catalogTags" :key="tag" :label="tag" :value="tag" />
          </MarSelect>
        </MarFormItem>
      </MarForm>
      <template #footer
        ><MarButton :disabled="saving" @click="catalogDialog = false">{{
          translate('generated.skillSourceManagementPage.cancel4')
        }}</MarButton
        ><MarButton
          type="primary"
          :loading="saving"
          :disabled="!writable || service.loading.value"
          @click="addToCatalog"
          >{{ translate('generated.skillSourceManagementPage.add2') }}</MarButton
        ></template
      >
    </MarDialog>

    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="editDialog"
      v-model="editDialog"
      :doing="saving"
      :title="translate('generated.skillSourceManagementPage.editSkillInformation')"
      width="min(460px, calc(100vw - 32px))"
      destroy-on-close
    >
      <MarForm
        ref="editForm"
        :disabled="saving || !writable"
        scroll-to-error
        :model="editDraft"
        :rules="rules"
        label-position="top"
      >
        <MarFormItem :label="translate('generated.skillSourceManagementPage.featured3')">
          <MarSwitch v-model="editDraft.featured" />
        </MarFormItem>
        <MarFormItem :label="translate('generated.skillSourceManagementPage.tags2')" prop="tags">
          <MarSelect
            v-model="editDraft.tags"
            multiple
            filterable
            allow-create
            default-first-option
            :multiple-limit="10"
            :placeholder="
              translate('generated.skillSourceManagementPage.enterATagAndPressEnterUp2')
            "
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption v-for="tag in catalogTags" :key="tag" :label="tag" :value="tag" />
          </MarSelect>
        </MarFormItem>
      </MarForm>
      <template #footer>
        <MarButton :disabled="saving" @click="editDialog = false">{{
          translate('generated.skillSourceManagementPage.cancel5')
        }}</MarButton>
        <MarButton
          type="primary"
          :loading="saving"
          :disabled="!writable || service.loading.value"
          @click="savePresentation"
          >{{ translate('generated.skillSourceManagementPage.save') }}</MarButton
        >
      </template>
    </MarDialog>
    <SkillDetailsDialog v-model="detailsOpen" :details="skillDetails" />
  </section>
</template>

<style scoped>
.mar-management-page > * {
  flex-shrink: 0;
  min-width: 0;
}
.skill-management-tabs {
  min-height: 260px;
  min-width: 0;
}
.skill-management-tabs :deep(.mar-ui-tabs__content) {
  min-width: 0;
}
.skill-management-tabs :deep(.mar-ui-tab-pane) {
  display: grid;
  gap: 14px;
  min-width: 0;
}
.section-heading h3 {
  margin: 0;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
}
.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-top: 1px solid var(--mar-border-subtle);
  padding-top: 14px;
}
.section-heading p {
  margin: 2px 0 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.form-hint {
  margin: -8px 0 14px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
}
.skill-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.skill-table-section {
  min-height: 180px;
  min-width: 0;
}
.mar-row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.table-meta {
  display: block;
  margin-top: 2px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
</style>
