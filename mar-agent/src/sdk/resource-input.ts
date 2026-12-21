import { historyMarkup } from '../session/context-gc-markup.js';
import { mapMediaBytes, type ModelMedia } from '../model/media.js';
import type { InlineMediaCost as Cost } from '../session/inline-media-contract.js';
import { planMedia, emptyCost, accumulate } from '../session/media-window.js';
import {
  mediaCost,
  mediaLimits,
  inlineMediaBytes,
  inlineMediaLimit
} from '../model/inline-media-budget.js';
import type { SessionModelMessage as ModelMessage } from '../session/model-request.js';
import type { SessionModelRequest as ModelRequest } from '../session/model-request.js';
import { isDeepStrictEqual } from 'node:util';
import { AgentError } from '../error.js';

import { isModelImageUrl, type ModelImage } from '../model/image.js';
import type { SessionStore } from '../session/store/contracts.js';
import type { SessionRecord } from '../session/record-contract.js';
import {
  observationImages,
  renderObservationResult,
  selectObservationImages
} from '../session/code-observation-projection.js';
import {
  INLINE_MEDIA_POLICY as policy,
  inlineMediaHistory,
  cursorIndex,
  inlineMediaSource,
  type InlineMediaCursor,
  type InlineMediaGcCandidate,
  type InlineMediaState
} from '../session/inline-media.js';

type Source = ReturnType<typeof inlineMediaSource>;
interface Entry {
  source: Source;
  imageIndex: number;
  image?: ModelImage;
  media?: ModelMedia;
  unavailable?: boolean;
  active: boolean;
  rollout: number;
}
interface ImageSlot {
  entry: Entry;
  evicted: boolean;
}
interface SlotContent {
  mediaIndex?: number;
  position?: number;
  image?: ModelImage;
  media?: ModelMedia;
}
// Position is the original attachment order. References and metadata have no payload slot.
function slots(message: ModelMessage) {
  const items: SlotContent[] = (message.images ?? []).map((image) => ({ image }));
  let references = 0;
  for (const [mediaIndex, media] of (message.media ?? []).entries()) {
    if (media.type === 'video_reference') references++;
    if (media.type !== 'audio' && media.type !== 'video_segment') continue;
    const position = media.position === undefined ? items.length : media.position - references;
    // A model switch may have hidden all images. Keep the durable slot even if splice
    // clamps the visible position to the end of the shorter array.
    items.splice(position, 0, { media, mediaIndex, position });
  }
  return items.map((item, index) => ({ ...item, index: item.position ?? index }));
}
// Preserve the relative order of survivors even when an earlier image or recording is gone.
function withoutImages(message: ModelMessage, removed: ReadonlySet<number>) {
  if (!message.media?.length || !removed.size) return message;
  return {
    ...message,
    media: message.media.map((part, index) => {
      if (part.position === undefined) return part;
      const imagesBefore = part.position - index;
      const skipped = [...removed].filter((i) => i < imagesBefore).length;
      return skipped ? { ...part, position: part.position - skipped } : part;
    })
  };
}
function projectMedia(
  message: ModelMessage,
  select: (m: ModelMedia, index: number) => ModelMedia | undefined
) {
  if (!message.media?.length) return message;
  const notices: string[] = [];
  const omitted = new Map<string, string>();
  const media = message.media.flatMap((m, index) => {
    const selected = select(m, index);
    if (selected)
      return [
        selected.position === undefined || !notices.length
          ? selected
          : { ...selected, position: selected.position - notices.length }
      ];
    notices.push(
      m.type === 'audio'
        ? `Audio omitted; listen again with resourceId ${m.audio.resourceId ?? 'unavailable'}.`
        : m.type === 'video_segment'
          ? `Video ${m.startSeconds}–${m.endSeconds}s omitted. Request this interval again.`
          : 'Video input unavailable.'
    );
    if (m.observationId) omitted.set(m.observationId, notices.at(-1)!);
    return [];
  });
  if (omitted.size && message.observations && !message.textBlocks) {
    const observations = message.observations.map((o) => {
      const notice = omitted.get(o.id);
      return o.type === 'tool_result' && notice
        ? { ...o, result: { ...o.result, content: o.result.content + '\n' + notice } }
        : o;
    });
    return {
      ...message,
      media,
      observations,
      content: renderObservationResult(observations, message.content)
    };
  }
  if (!notices.length) return { ...message, media };
  const suffix = '\n' + notices.join('\n');
  return {
    ...message,
    media,
    content: message.content + suffix,
    ...(message.textBlocks ? { textBlocks: [...message.textBlocks, { text: suffix }] } : {})
  };
}
interface Options {
  audio?: boolean;
  video?: boolean;
  localVideo?: boolean;
  records?: readonly SessionRecord[];
  persist?: (state: InlineMediaState) => Promise<void>;
}

async function mapInOrder<T, R>(
  items: readonly T[],
  project: (value: T, index: number) => Promise<R>
) {
  const result: R[] = [];
  for (const [index, item] of items.entries()) result.push(await project(item, index));
  return result;
}

function releasedImageNotice(
  message: ModelMessage,
  indices: readonly number[],
  unavailable?: ReadonlySet<number>
): string {
  return indices
    .map((index) => {
      if (unavailable?.has(index))
        return historyMarkup('image', {
          status: 'unavailable',
          note: 'Image unavailable; omitted from context.'
        });
      const resourceId = message.images?.[index]?.resourceId;
      const hint = resourceId
        ? ` Reopen with view_image(${JSON.stringify({ resourceId })}) if needed.`
        : '';
      return historyMarkup('image', { status: 'omitted', note: 'Earlier image omitted.' + hint });
    })
    .join('\n');
}

function projectRetainedImages(
  message: ModelMessage,
  images: ModelImage[],
  removed: ReadonlySet<number>,
  unavailable?: ReadonlySet<number>
): ModelMessage {
  if (!removed.size) return { ...message, images };
  message = withoutImages(message, removed);
  if (message.observations && !message.textBlocks) {
    const observations = message.observations.map((observation) => {
      const removedIndices = observationImages(observation).filter((index) => removed.has(index));
      if (!removedIndices.length) return observation;
      const notice = releasedImageNotice(message, removedIndices, unavailable);
      return observation.type === 'tool_result'
        ? {
            ...observation,
            result: { ...observation.result, content: `${observation.result.content}\n${notice}` }
          }
        : { ...observation, value: `${observation.value}\n${notice}` };
    });
    const selected = selectObservationImages(observations, images);
    return {
      ...message,
      ...selected,
      content: renderObservationResult(selected.observations, message.content)
    };
  }
  const notice = '\n' + releasedImageNotice(message, [...removed], unavailable);
  return {
    ...message,
    images: images.filter(Boolean),
    content: message.content + notice,
    ...(message.textBlocks ? { textBlocks: [...message.textBlocks, { text: notice }] } : {})
  };
}

/** SDK-owned ordered visual window; durable image references are never rewritten. */
export class ResourceInputProjection {
  readonly #entries: Entry[] = [];
  readonly #sources = new Map<Source, number[]>();
  readonly #candidates = new WeakMap<readonly ModelMessage[], number>();
  readonly #resourceReads = new Map<string, ReturnType<SessionStore['readResource']>>();
  #cachedBytes = 0;
  #mixed = false;
  #considered = -1;
  #rollout = 0;
  #evicted = -1;

  constructor(
    private readonly useResourceUrl: boolean,
    private readonly store: Pick<SessionStore, 'readResource' | 'readMedia'>,
    private readonly sessionId: string,
    history: readonly ModelMessage[],
    private readonly options: Options = {}
  ) {
    const restored = inlineMediaHistory(options.records ?? []);
    this.#mixed = restored.state?.version === 2;
    this.#rollout = restored.rollouts;
    for (const cursor of restored.cursors)
      this.#entries[this.#entry(cursor.sourceId, cursor.imageIndex)]!.rollout = cursor.rollout;
    this.observe(history);
    if (restored.state) {
      this.#considered = this.#position(restored.state.consideredThrough);
      this.#evicted = this.#position(restored.state.evictedThrough);
    } else if (options.records === undefined) this.#considered = this.#entries.length - 1;
  }

  #entry(source: Source, imageIndex: number): number {
    let positions = this.#sources.get(source);
    if (!positions) this.#sources.set(source, (positions = []));
    let position = positions[imageIndex];
    if (position === undefined) {
      position = this.#entries.length;
      positions[imageIndex] = position;
      this.#entries.push({ source, imageIndex, active: false, rollout: this.#rollout });
    }
    return position;
  }

  #position(cursor: InlineMediaCursor | undefined): number {
    if (!cursor) return -1;
    const position = this.#sources.get(cursor.sourceId)?.[cursorIndex(cursor)];
    if (position === undefined)
      throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Inline media boundary is missing.');
    return position;
  }

  observe(messages: readonly ModelMessage[]): void {
    for (const message of messages)
      for (const { index, image, media } of slots(message)) {
        const entry = this.#entries[this.#entry(inlineMediaSource(message), index)]!;
        if (entry.image && !isDeepStrictEqual(entry.image, image)) delete entry.unavailable;
        if (media) {
          entry.media = media;
          this.#mixed = true;
        }
        if (image) entry.image = image;
        entry.active = true;
      }
  }

  /** Called only at an explicit context replacement, never as a history diff detector. */
  replace(messages: readonly ModelMessage[]): void {
    this.releaseBytes();
    for (const entry of this.#entries) {
      entry.active = false;
      delete entry.image;
      delete entry.media;
    }
    this.observe(messages);
  }

  hasPendingImages(messages: readonly ModelMessage[]): boolean {
    return messages.some((message) =>
      slots(message).some(({ index }) => {
        const position = this.#sources.get(inlineMediaSource(message))?.[index];
        return position === undefined || position > this.#considered;
      })
    );
  }

  /** Reference-only view shared by GC; no byte loading or new eviction decisions. */
  historyView(messages: readonly ModelMessage[]): ModelMessage[] {
    return this.#historyView(messages, this.#evicted);
  }

  #historyView(
    messages: readonly ModelMessage[],
    evicted: number,
    fromEvicted = -1
  ): ModelMessage[] {
    return messages.map((message) => {
      const all = this.#sources
        .get(inlineMediaSource(message))
        ?.filter((position) => position > fromEvicted);
      const positions = all?.filter((i) => !this.#entries[i]!.media);
      const mediaPositions = all?.filter((i) => !!this.#entries[i]!.media) ?? [];
      message = projectMedia(message, (m) => {
        if (m.type !== 'audio' && m.type !== 'video_segment') return m;
        const pos = mediaPositions.shift();
        return pos === undefined || (pos > evicted && !this.#entries[pos]!.unavailable)
          ? m
          : undefined;
      });
      const images =
        message.images ??
        positions?.flatMap((position) => {
          const entry = this.#entries[position]!;
          return entry.active && entry.image ? [entry.image] : [];
        });
      if (!images?.length) return message;
      const removed = new Set<number>();
      const unavailable = new Set<number>();
      const retained: ModelImage[] = [];
      images.forEach((image, index) => {
        const position = positions?.[index];
        const entry = position === undefined ? undefined : this.#entries[position];
        if (entry?.unavailable && isDeepStrictEqual(entry.image, image)) {
          removed.add(index);
          unavailable.add(index);
        } else if (
          !this.useResourceUrl &&
          positions?.[index] !== undefined &&
          positions[index]! <= evicted
        )
          removed.add(index);
        else retained[index] = image;
      });
      return projectRetainedImages({ ...message, images }, retained, removed, unavailable);
    });
  }

  checkpoint(messages?: readonly ModelMessage[]): InlineMediaState {
    const retained = messages && new Set(messages.map(inlineMediaSource));
    const cursor = (through: number): InlineMediaCursor | undefined => {
      for (let index = through; index >= 0; index--) {
        const entry = this.#entries[index]!;
        if (typeof entry.source === 'string' && (!retained || retained.has(entry.source)))
          return {
            sourceId: entry.source,
            ...(this.#mixed ? { mediaIndex: entry.imageIndex } : { imageIndex: entry.imageIndex })
          };
      }
      return undefined;
    };
    const consideredThrough = cursor(this.#considered);
    const evictedThrough = cursor(this.#evicted);
    return {
      version: this.#mixed ? 2 : 1,
      ...(consideredThrough ? { consideredThrough } : {}),
      ...(evictedThrough ? { evictedThrough } : {})
    };
  }

  async prepare(
    request: ModelRequest,
    mirroredImages: readonly ModelImage[] = [],
    canonicalMessages: readonly ModelMessage[] = request.messages
  ): Promise<ModelRequest> {
    this.observe(canonicalMessages);
    const through = this.#entries.length - 1;
    const result = await this.#prepare(request, mirroredImages, (message, index) =>
      this.#slot(message, index)
    );
    this.#candidates.set(result.messages, through);
    return result;
  }

  #slot(message: ModelMessage, index: number): ImageSlot | undefined {
    const position = this.#sources.get(inlineMediaSource(message))?.[index];
    if (position !== undefined)
      return { entry: this.#entries[position]!, evicted: position <= this.#evicted };
  }

  /** Native Compact must replay the same visual prefix without observing or accepting a round. */
  captureReplay(messages: readonly ModelMessage[]) {
    const references = structuredClone(messages);
    const evicted = this.#evicted;
    const sources = new Map<Source, Map<number, ImageSlot | undefined>>();
    let hasOmissions = false;
    const visibleMessages = references.map((message, index) => {
      const original = messages[index]!;
      if (!original.images?.length && !original.media?.length) return message;
      sources.set(
        inlineMediaSource(message),
        new Map(
          slots(original).map(({ index }) => {
            const slot = this.#slot(original, index);
            return [index, slot && { ...slot, entry: { ...slot.entry } }] as const;
          })
        )
      );
      // For the preflight only. Materialization must resolve the original image indices,
      // not the renumbered observations and images produced by the reference-only view.
      const visible = this.#historyView([original], evicted)[0]!;
      if (
        visible.images?.length === original.images?.length &&
        visible.media?.length === original.media?.length
      )
        return message;
      hasOmissions = true;
      return structuredClone(visible);
    });
    const assertWindow = () => {
      if (sources.size && this.#evicted !== evicted)
        throw new AgentError(
          'MAR_AGENT_COMPACT_STALE',
          'The compaction visual window has changed.'
        );
    };
    return {
      messages: references,
      ...(hasOmissions ? { visibleMessages } : {}),
      assertCurrent: assertWindow,
      prepare: async (request: ModelRequest, signal?: AbortSignal) => {
        // Do not rewrite the captured prefix or reopen evicted images if GC wins the race.
        signal?.throwIfAborted();
        assertWindow();
        const reads = new Map<string, ReturnType<SessionStore['readResource']>>();
        let loadedBytes = 0;
        const prepared = await this.#prepare(
          request,
          [],
          (message, index) => sources.get(inlineMediaSource(message))?.get(index),
          (id, kind) => {
            signal?.throwIfAborted();
            assertWindow();
            const key = kind ? `${kind}:${id}` : id;
            let pending = reads.get(key);
            if (!pending) {
              pending = (
                kind
                  ? this.#readBytes(id, kind)
                  : (this.#resourceReads.get(id) ?? this.store.readResource(this.sessionId, id))
              ).then((resource) => {
                // A URL history may never have been constrained by the inline window. Bound
                // distinct backing bytes here; adapters still check the exact encoded request.
                if (resource?.dataBase64) loadedBytes += inlineMediaBytes(resource);
                if (
                  loadedBytes >
                  (request.messages.some((m) => m.media?.length)
                    ? mediaLimits.hard
                    : policy.requestInlineMediaHardLimit)
                )
                  inlineMediaLimit();
                return resource;
              });
              reads.set(key, pending);
            }
            return pending;
          }
        );
        assertWindow();
        return prepared;
      }
    };
  }

  #allowed(m: ModelMedia, tools: boolean, local: boolean) {
    if (m.type === 'audio') return this.options.audio === false ? undefined : m;
    if ((local || m.observationId) && m.type === 'video_segment') {
      if (!this.options.localVideo || !tools) return undefined;
      if (this.options.audio === false && m.audio) {
        const { audio: _audio, ...visual } = m;
        return visual.frames.length || visual.spectrogram ? visual : undefined;
      }
      return m;
    }
    if (this.options.video === false || !tools) return undefined;
    if (m.type === 'video_segment' && this.options.audio === false && m.audio) return undefined;
    return m;
  }
  async #prepare(
    request: ModelRequest,
    mirroredImages: readonly ModelImage[],
    slotFor: (message: ModelMessage, index: number) => ImageSlot | undefined,
    replayRead?: (
      id: string,
      kind?: 'segment' | 'audio'
    ) => ReturnType<SessionStore['readResource']>
  ): Promise<ModelRequest> {
    // Unlike ordinary requests, replay has not gone through dispatch-time media GC.
    const map: typeof mapInOrder = replayRead
      ? mapInOrder
      : (items, project) => Promise.all(items.map(project));
    const cached = new Map<Entry | ModelImage, Promise<ModelImage | undefined>>();
    const project = (image: ModelImage, entry?: Entry) => {
      const key = entry && isDeepStrictEqual(entry.image, image) ? entry : image;
      let value = cached.get(key);
      if (!value) cached.set(key, (value = this.#project(image, entry, replayRead)));
      return value;
    };
    const top = (request.images ?? []).filter(
      (image) => !mirroredImages.some((mirror) => isDeepStrictEqual(image, mirror))
    );
    const readMedia = replayRead ?? this.#readBytes.bind(this);
    const messages = await map(request.messages, async (message) => {
      const items = slots(message);
      const imageSlots = items.filter((item) => item.image);
      if (message.media?.length) {
        // Key by occurrence, not object identity. References and metadata have no payload slot.
        const payloads: number[] = [];
        for (const item of items)
          if (item.mediaIndex !== undefined) payloads[item.mediaIndex] = item.index;
        const kept: ModelMedia[] = [];
        for (const [index, m] of message.media.entries()) {
          const payload = payloads[index];
          const part = this.#allowed(
            m,
            request.allowTools !== false,
            message.name === 'view_video'
          );
          if (!part) continue;
          if (payload === undefined) {
            kept[index] = part;
            continue;
          }
          const slot = slotFor(message, payload);
          if (slot && (slot.evicted || slot.entry.unavailable)) continue;
          try {
            kept[index] = await mapMediaBytes(part, async (b, internal) => {
              if (b.dataBase64) return b;
              const bytes =
                b.resourceId && (await readMedia(b.resourceId, internal ? 'segment' : 'audio'));
              if (!bytes || !bytes.dataBase64)
                throw new AgentError('MAR_AGENT_IMAGE_UNAVAILABLE', 'Media resource unavailable.');
              return { ...b, dataBase64: bytes.dataBase64 };
            });
          } catch (error) {
            if (!(error instanceof AgentError) || error.code !== 'MAR_AGENT_IMAGE_UNAVAILABLE')
              throw error;
            if (slot) slot.entry.unavailable = true;
          }
        }
        message = projectMedia(message, (_, index) => kept[index]);
      }
      if (!message.images?.length) return message;
      const removed = new Set<number>();
      const unavailable = new Set<number>();
      const images: ModelImage[] = [];
      await map(message.images, async (image, index) => {
        const slot = slotFor(message, imageSlots[index]!.index);
        if (!this.useResourceUrl && slot?.evicted && isDeepStrictEqual(slot.entry.image, image))
          removed.add(index);
        else {
          const projected = await project(image, slot?.entry);
          if (projected) images[index] = projected;
          else {
            removed.add(index);
            unavailable.add(index);
          }
        }
      });
      return projectRetainedImages(message, images, removed, unavailable);
    });
    const { images: _topImages, ...retained } = request;
    const images = (await map(top, (image) => project(image))).filter(
      (image): image is ModelImage => image !== undefined
    );
    return { ...retained, messages, ...(images.length ? { images } : {}) };
  }

  async complete(request: ModelRequest): Promise<void> {
    const candidate = this.#candidates.get(request.messages);
    if (candidate === undefined) return;
    this.#candidates.delete(request.messages);
    this.#rollout++;
    const considered = Math.max(this.#considered, candidate);
    if (considered === this.#considered) return;
    const before = this.#considered;
    this.#considered = considered;
    try {
      await this.options.persist?.(this.checkpoint());
    } catch (error) {
      this.#considered = before;
      this.#rollout--;
      throw error;
    }
  }

  /** Propose a cursor; only the unified GC checkpoint may adopt it. */
  async gcCandidate(
    request?: ModelRequest,
    mirroredImages: readonly ModelImage[] = [],
    hardOnly = false
  ): Promise<InlineMediaGcCandidate | undefined> {
    const history = new Map<number, Cost>(),
      fresh = emptyCost();
    const add = (cost: Cost, position?: number) => {
      if (position === undefined || position > this.#considered) accumulate(fresh, cost);
      else if (position > this.#evicted)
        history.set(position, accumulate(history.get(position) ?? emptyCost(), cost));
    };
    const imageCost = async (image: ModelImage, entry?: Entry) => {
      const actual = await this.#project(image, entry);
      return { ...emptyCost(), encoded: actual ? inlineMediaBytes(actual) : 0 };
    };
    for (const m of request?.messages ?? []) {
      for (const part of slots(m)) {
        const pos = this.#sources.get(inlineMediaSource(m))?.[part.index];
        const entry = pos === undefined ? undefined : this.#entries[pos];
        const original =
          entry && isDeepStrictEqual(part.image ?? part.media, entry.image ?? entry.media);
        if (original && (pos! <= this.#evicted || entry.unavailable)) continue;
        if (part.media) {
          const media = this.#allowed(
            part.media,
            request?.allowTools !== false,
            m.name === 'view_video'
          );
          if (media) add({ ...mediaCost(media), mixed: 1 }, original ? pos : undefined);
        } else if (!this.useResourceUrl && part.image)
          add(await imageCost(part.image, entry), original ? pos : undefined);
      }
    }
    if (!this.useResourceUrl)
      for (const image of request?.images ?? []) {
        if (!mirroredImages.some((mirror) => isDeepStrictEqual(image, mirror)))
          add(await imageCost(image));
      }
    if (!request)
      for (const [i, e] of this.#entries.entries()) {
        if (!e.active || e.unavailable || i <= this.#evicted || i > this.#considered) continue;
        if (e.image && !this.useResourceUrl)
          add(
            e.image.byteSize !== undefined || e.image.dataBase64 !== undefined
              ? { ...emptyCost(), encoded: inlineMediaBytes(e.image) }
              : await imageCost(e.image, e),
            i
          );
        if (e.media) add({ ...mediaCost(e.media), mixed: 1 }, i);
      }
    const plan = planMedia(this.#entries, this.#rollout, history, fresh, hardOnly, this.#mixed);
    if (!plan) return;
    const { index: evicted, ...receipt } = plan;
    const entry = this.#entries[evicted]!;
    if (typeof entry.source !== 'string') return;
    return {
      ...receipt,
      state: {
        ...this.checkpoint(),
        evictedThrough: {
          sourceId: entry.source,
          ...(this.#mixed ? { mediaIndex: entry.imageIndex } : { imageIndex: entry.imageIndex })
        }
      },

      project: (messages: readonly ModelMessage[]) =>
        this.#historyView(messages, evicted, this.#evicted)
    };
  }

  adoptGc(state: InlineMediaState | undefined): void {
    if (state) {
      this.#evicted = this.#position(state.evictedThrough);
      this.releaseBytes();
    }
  }

  releaseBytes(): void {
    this.#resourceReads.clear();
    this.#cachedBytes = 0;
  }

  #readBytes(
    resourceId: string,
    kind?: 'segment' | 'audio'
  ): ReturnType<SessionStore['readResource']> {
    const key = kind ? `${kind}:${resourceId}` : resourceId;
    const cached = this.#resourceReads.get(key);
    if (cached) return cached;
    const pending = (
      kind
        ? (this.store.readMedia?.(this.sessionId, resourceId, kind) ?? Promise.resolve(undefined))
        : this.store.readResource(this.sessionId, resourceId)
    ).then(
      (resource) => {
        if (this.#resourceReads.get(key) === pending) {
          const bytes = resource?.dataBase64 ? inlineMediaBytes(resource) : 0;
          if (
            !bytes ||
            this.#cachedBytes + bytes >
              (this.#mixed ? mediaLimits.hard : policy.requestInlineMediaHardLimit)
          )
            this.#resourceReads.delete(key);
          else this.#cachedBytes += bytes;
        }
        return resource?.dataBase64
          ? { mimeType: resource.mimeType, dataBase64: resource.dataBase64 }
          : undefined;
      },
      (error: unknown) => {
        if (this.#resourceReads.get(key) === pending) this.#resourceReads.delete(key);
        throw error;
      }
    );
    this.#resourceReads.set(key, pending);
    return pending;
  }

  async #project(
    image: ModelImage,
    entry?: Entry,
    readBytes = (id: string) => this.#readBytes(id)
  ): Promise<ModelImage | undefined> {
    const original = entry && isDeepStrictEqual(entry.image, image);
    if (original && entry.unavailable) return undefined;
    const { mimeType, resourceInputVersion, resourceId, byteSize, url, urlExpiresAt, dataBase64 } =
      image;
    // The hot input may carry a display filename that is not part of the model prefix.
    const reference = {
      mimeType,
      ...(resourceInputVersion === undefined ? {} : { resourceInputVersion }),
      ...(resourceId === undefined ? {} : { resourceId }),
      ...(byteSize === undefined ? {} : { byteSize })
    };
    if (this.useResourceUrl) {
      if (!isModelImageUrl(url))
        throw new AgentError('MAR_AGENT_RESOURCE_URL_UNAVAILABLE', 'Resource URL is unavailable.');
      return { ...reference, url, ...(urlExpiresAt === undefined ? {} : { urlExpiresAt }) };
    }
    let pixels = dataBase64;
    try {
      if (pixels === undefined && resourceId !== undefined)
        pixels = (await readBytes(resourceId))?.dataBase64;
    } catch (error) {
      if (!(error instanceof AgentError) || error.code !== 'MAR_AGENT_IMAGE_UNAVAILABLE')
        throw error;
    }
    if (!pixels) {
      if (original) entry.unavailable = true;
      return undefined;
    }
    return { ...reference, dataBase64: pixels };
  }
}
