import type { UserLocale } from './auth-contracts.js';
import { modelNameLabels } from './i18n/model-names.js';

type Candidate = { id: string; name: string; modelId: string; organization?: number };

export function normalizeMarAgentModelName(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase('en-US');
}

// Compare distinct owners, not configurations: two models from the same team
// need an upstream identifier, not a longer organization path.
function shortestSource(path: readonly string[], sources: readonly (readonly string[])[]) {
  for (let depth = 1; depth < path.length; depth++) {
    const last = (parts: readonly string[]) => parts.slice(-depth).join(' / ');
    const key = normalizeMarAgentModelName(last(path));
    if (!sources.some((other) => other !== path && normalizeMarAgentModelName(last(other)) === key))
      return last(path);
  }
  return path.join(' / ');
}

function clip(value: string, limit: number) {
  return value.length <= limit
    ? value
    : value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
}

// Reserve space for the source before clipping a long configured name. If the
// detail itself must be clipped, keep the short ID as a reliable discriminator.
function uniqueLabel(model: Candidate, detail: string, needId: boolean, reserved: Set<string>) {
  const limit = 128;
  // If both parts are long, leave at least half of the available space for the name.
  const detailBudget = (room: number) => room - Math.min(model.name.length, Math.floor(room / 2));
  if (!needId && detail.length <= detailBudget(limit)) {
    const label = clip(model.name, limit - detail.length) + detail;
    if (!reserved.has(normalizeMarAgentModelName(label))) return label;
  }
  const short = model.id.slice(-6);
  for (let n = 0; ; n++) {
    const suffix = ` #${short}` + (n ? `-${n}` : '');
    const room = limit - suffix.length;
    const hint =
      detail.length <= detailBudget(room)
        ? detail
        : clip(detail, detailBudget(room) - 1) + detail.slice(-1);
    const candidate = clip(model.name, room - hint.length) + hint + suffix;
    if (!reserved.has(normalizeMarAgentModelName(candidate))) return candidate;
  }
}

/** Project only colliding names from a user's authorized conversation catalog. */
export async function userModelNames(
  models: readonly Candidate[],
  locale: () => Promise<UserLocale>,
  organizationPaths: (ids: number[]) => Promise<ReadonlyMap<number, readonly string[]>>
) {
  const groups = Map.groupBy(models, (m) => normalizeMarAgentModelName(m.name));
  const names = new Map<string, string>();
  const collisions = [...groups.values()].filter((group) => group.length > 1);
  if (!collisions.length) return names;
  const ids = new Set<number>();
  for (const group of collisions)
    for (const m of group) if (m.organization !== undefined) ids.add(m.organization);
  const [language, paths] = await Promise.all([locale(), organizationPaths([...ids])]);
  const text = modelNameLabels[language];
  const reserved = new Set(groups.keys());
  // Assign ties in immutable ID order without changing the user-facing list order.
  const byId = (a: Candidate, b: Candidate) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const group of collisions) group.sort(byId);
  collisions.sort((a, b) => byId(a[0]!, b[0]!));
  for (const group of collisions) {
    const owners = Map.groupBy(group, (m) => m.organization);
    const sources = new Map(
      [...owners.keys()].map(
        (id) =>
          [id, id === undefined ? [text.personal] : (paths.get(id) ?? [text.organization])] as const
      )
    );
    const all = [...sources.values()];
    for (const [owner, entries] of owners) {
      const source = shortestSource(sources.get(owner)!, all);
      const upstream = Map.groupBy(entries, (m) => normalizeMarAgentModelName(m.modelId));
      for (const model of entries) {
        const detail =
          text.open + source + (entries.length > 1 ? ` · ${model.modelId}` : '') + text.close;
        const needId = upstream.get(normalizeMarAgentModelName(model.modelId))!.length > 1;
        const name = uniqueLabel(model, detail, needId, reserved);
        reserved.add(normalizeMarAgentModelName(name));
        names.set(model.id, name);
      }
    }
  }
  return names;
}
