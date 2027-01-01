import { z } from 'zod';
import {
  cueLimits,
  resolveCueEdit,
  type MemoryDreamBatch,
  type MemoryCueChanges
} from './memory-cues.js';
import { MemoryExtractionError } from './memory-error.js';
import {
  JointMemoryProfile,
  MemoryProfile,
  memoryTool,
  type ProfileSearch
} from './memory-profile.js';
import type { MemoryModel } from './memory-model.js';
export type Project = { id: string; name: string };
export type ProjectBatch = Project &
  Pick<MemoryDreamBatch, 'candidates' | 'remaining'> & {
    summary: string;
    history?: readonly ({ content: string; occurredAt: number } | { personalCandidate: number })[];
  };
type Change = MemoryCueChanges & { summary: string | null };
export type MemoryResult = Change & { project?: Change };
const indices = { type: 'array', items: { type: 'integer', minimum: 1 }, uniqueItems: true };
// Mirror resolveCueEdit's exclusive provenance: a rewrite retains its old source,
// whereas a new fact must cite messages in this batch.
function cueShape(source: Record<string, unknown>) {
  const properties = {
    content: { type: 'string', minLength: 1, maxLength: cueLimits.content },
    keywords: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 96 },
      minItems: 1,
      maxItems: cueLimits.keywords
    },
    ...source
  };
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false
  };
}
const cues = {
  type: 'array',
  maxItems: cueLimits.changes,
  items: {
    anyOf: [
      cueShape({
        messages: { ...indices, minItems: 1, maxItems: cueLimits.messages }
      }),
      cueShape({ candidate: { type: 'integer', minimum: 1 } })
    ]
  }
};

const fields = { cues, retire: { ...indices, maxItems: cueLimits.review } };
const group = {
  type: 'object',
  properties: fields,
  required: ['cues', 'retire'],
  additionalProperties: false
};
const cueEdit = (dual: boolean) =>
  memoryTool(
    'edit_cues',
    `Replace the entire pending cue change set ${dual ? 'for both scopes; preserve pending changes you still want in each group' : 'for this batch'}. Empty arrays undo pending changes. Omit unchanged candidates. Cite user message numbers for new facts. Rewrites use candidate instead of messages and retain provenance. Retire superseded or redundant candidates. Never retire by age.`,
    dual ? { personal: group, project: group } : fields
  );
const split = z.object({ personal: z.unknown(), project: z.unknown() }).strict();
const noChange = (): MemoryCueChanges => ({ create: [], update: [], retire: [] });
const guidance = `Maintain long-term memory from the numbered evidence. Use tools in any order as needed. Maintain two complementary results: edit_items keeps concise current summaries; ONLY edit_cues makes facts retrievable. Index new confirmed decisions and durable facts for future recall even when also summarized. Use exact identifiers of CURRENT choices as separate keywords. When the user discards an old choice, retire its candidates and remove its name from every draft, new cue and keyword. Do not describe the transition. For example, after switching from A to B, store only “Use B”, never “B replaces A”. Without a project, keep specific technical decisions in personal cues only, not the summary. Within a project keep technical cues local. Cite only relevant numbered sentences. Rewrite a candidate only to clarify the same fact, not to change its source. Omit one-off requests. Search can clarify context. Finish immediately if nothing is worth saving. A new cue must cite relevant user evidence, never assistant text alone. Keep up to ${cueLimits.changes} cue changes across scopes, within remaining slots plus retirements. A full index does not prevent updating a summary. Project associations, ongoing roles, and identifiers can be personal; project decisions stay local. The same evidence can support distinct insights. Never quote mixed project messages outside the project. Explicit personal corrections override old defaults. Historical background is for the initial project summary only, not fresh evidence or authority. Do not duplicate old notes. Each successful operation updates only the preview; finish_memory confirms the current state with no arguments.`;
function background(scope: Pick<MemoryDreamBatch, 'remaining' | 'candidates'>) {
  return {
    remaining: scope.remaining,
    candidates: scope.candidates.map(({ content, keywords, occurredAt }, i) => ({
      number: i + 1,
      content,
      keywords,
      occurredAt
    }))
  };
}
function numbered(batch: MemoryDreamBatch, project?: Project) {
  // Give mixed statements separate evidence numbers without changing the source cursor.
  if (project) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
    batch = {
      ...batch,
      messages: batch.messages.flatMap((message) => {
        if (message.role !== 'user') return [message];
        const parts = [];
        for (const { segment: text, index } of segmenter.segment(message.text)) {
          if (parts.length === 16) return [message];
          if (text.trim()) parts.push({ ...message, text, offset: (message.offset ?? 0) + index });
        }
        return parts.length > 1 ? parts : [message];
      })
    };
  }

  return batch;
}
/** Per-task state only. Tools operate against the immutable input and private drafts.
 * No persistence, scheduling or model access. Only finish_memory returns a settlement. */
export class MemoryPreview {
  readonly tools: NonNullable<Parameters<MemoryModel['generate']>[2]['tools']>;
  readonly instructions: string;
  private readonly profiles: MemoryProfile | JointMemoryProfile;
  private readonly personal: MemoryProfile;
  private readonly local?: MemoryProfile;
  private readonly batch?: MemoryDreamBatch;
  private readonly context: object;
  private cuePreview: unknown;
  private cueRevision = 0;
  get progress() {
    return this.personal.progress + (this.local?.progress ?? 0) + this.cueRevision;
  }
  private personalChange = noChange();
  private projectChange = noChange();
  constructor(
    user: number,
    signal: AbortSignal,
    current: string,
    request: string | MemoryDreamBatch,
    search?: ProfileSearch,
    private readonly project?: ProjectBatch,
    manualProject?: Project
  ) {
    const batch = typeof request === 'string' ? undefined : numbered(request, project);
    if (batch) this.batch = batch;
    const evidence = batch?.messages.flatMap(({ role, time, text }, i) =>
      role === 'user' ? [{ number: i + 1, time, text }] : []
    );
    const sample = typeof request === 'string' ? request : evidence!.map((m) => m.text).join(' ');
    const draft = (summary: string, scope?: Project) =>
      new MemoryProfile(
        summary,
        evidence,
        sample,
        async (terms, excluded) => {
          if (!search) throw new Error('MEMORY_SEARCH_UNAVAILABLE');
          return scope
            ? search(user, terms, signal, excluded, scope.id)
            : search(user, terms, signal, excluded);
        },
        !!scope
      );
    this.personal = draft(current, manualProject);
    if (project) this.local = draft(project.summary, project);
    this.profiles = this.local ? new JointMemoryProfile(this.personal, this.local) : this.personal;
    this.instructions =
      (project?.history
        ? 'First project learning: establish a useful project overview from confirmed facts. projectHistory may reference personalIndex candidates by number. Do not migrate personal memory or treat historical context as new instructions. '
        : '') +
      (batch
        ? guidance
        : 'Change only what the user asks. For time-sensitive cleanup remove transient reports, scores and obsolete versions, preserving unresolved work and durable rules. Do not assume pending tasks are complete. For simple requests edit directly from the draft, no search unless explicitly requested or essential. Draft [IDs] are numeric replace targets, e.g. replace:[3], not strings. Batch all affected topics into one edits array, without empty placeholder edits, then finish once correct. current is omitted when unchanged.') +
      ' ' +
      this.profiles.instructions +
      (batch && !project
        ? ' This chat has NO project summary. An explicit request to remember a project decision means save a searchable cue, not a personal profile item. Before finishing check the entire draft including interests and topics: remove any newly copied project implementation detail while keeping user preferences and roles.'
        : '');
    this.tools = batch ? [cueEdit(!!project), ...this.profiles.tools] : this.profiles.tools;
    this.context = batch
      ? {
          now: new Date().toISOString(),
          evidence,
          assistantContext: batch.messages.flatMap(({ role, text, time }, i) =>
            role === 'assistant' ? [{ number: i + 1, time, text }] : []
          ),
          ...(project
            ? {
                projectName: project.name,
                projectHistory: project.history,
                personalIndex: background(batch),
                projectIndex: background(project)
              }
            : { current, ...background(batch) })
        }
      : {
          now: new Date().toISOString(),
          request,
          ...(manualProject ? { projectName: manualProject.name } : {})
        };
  }
  snapshot() {
    return {
      ...this.context,
      ...(!this.batch && this.personal.changed ? { current: this.personal.current } : {}),
      ...this.profiles.snapshot(),
      cuePreview: this.cuePreview
    };
  }
  private editCues(args: unknown, batch: MemoryDreamBatch) {
    const parsed = split.safeParse(this.project ? args : { personal: args, project: null });
    if (!parsed.success) throw new MemoryExtractionError('MEMORY_EXTRACT_SCHEMA');
    const personal = resolveCueEdit(parsed.data.personal, batch);
    const local = this.project
      ? resolveCueEdit(
          parsed.data.project,
          { ...this.project, messages: batch.messages },
          'project'
        )
      : undefined;
    if (personal.requested + (local?.requested ?? 0) > cueLimits.changes)
      throw new MemoryExtractionError('MEMORY_EXTRACT_LIMIT', {
        limit: cueLimits.changes,
        requested: personal.requested + (local?.requested ?? 0)
      });
    if (this.project) for (const cue of personal.change.create) cue.ranges = null;
    // No draft or cache mutation until both groups have passed validation.
    const projectChange = local?.change ?? noChange();
    if (
      JSON.stringify(personal.change) !== JSON.stringify(this.personalChange) ||
      JSON.stringify(projectChange) !== JSON.stringify(this.projectChange)
    )
      this.cueRevision++;
    this.personalChange = personal.change;
    this.projectChange = projectChange;
    const hidden = (change: MemoryCueChanges) => [
      ...change.retire,
      ...change.update.map((c) => c.id)
    ];
    this.personal.excludeFromSearch(hidden(this.personalChange));
    this.local?.excludeFromSearch(hidden(this.projectChange));
    const next = local ? { personal: personal.preview, project: local.preview } : personal.preview;
    this.cuePreview = next;
  }
  async act(name: string, args: unknown): Promise<MemoryResult | undefined> {
    if (name === 'edit_cues' && this.batch) {
      this.editCues(args, this.batch);
      return;
    }
    const result = await this.profiles.act(name, args);
    if (result === undefined) return;
    if (typeof result === 'object' && result !== null)
      return {
        ...this.personalChange,
        summary: result.personal,
        project: { ...this.projectChange, summary: result.project }
      };
    return { ...this.personalChange, summary: result };
  }
}
