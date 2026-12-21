import { randomBytes, randomUUID } from 'node:crypto';
import { parseComposerTags } from '@myagentroam/protocol';
import { secretEnvironment, assertNameAndValue } from './secret-environment.js';

const LIFETIME_MS = 24 * 60 * 60 * 1000;
export type SecretTarget =
  | { workspaceId: string; nodeId: string }
  | { conversationId: string; nodeId: string }
  | { draftId: string };
type Entry = {
  temporaryId: string;
  userId: number;
  target: SecretTarget;
  name: string;
  value: string;
  expiresAt: number;
};
function sameTarget(a: SecretTarget, b: SecretTarget) {
  if ('draftId' in a) return 'draftId' in b && a.draftId === b.draftId;
  if ('draftId' in b || a.nodeId !== b.nodeId) return false;
  return 'workspaceId' in a
    ? 'workspaceId' in b && a.workspaceId === b.workspaceId
    : 'conversationId' in b && a.conversationId === b.conversationId;
}
/** Server-local leases. Only metadata leaves the store except at authorized execution admission. */
export class ComposerSecrets {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now) {}
  private prune() {
    const now = this.now();
    for (const [id, item] of this.entries) if (item.expiresAt <= now) this.entries.delete(id);
  }
  list(userId: number, target: SecretTarget, base: Readonly<Record<string, string>>) {
    this.prune();
    const temporary = Array.from(this.entries.values()).flatMap((item) =>
      item.userId === userId && sameTarget(item.target, target) && !Object.hasOwn(base, item.name)
        ? [{ name: item.name, temporaryId: item.temporaryId, expiresAt: item.expiresAt }]
        : []
    );
    return [
      ...temporary.reverse(),
      ...Object.keys(base)
        .sort()
        .map((name) => ({ name }))
    ];
  }
  create(
    userId: number,
    target: SecretTarget,
    base: Readonly<Record<string, string>>,
    input: { name?: string | undefined; value: string }
  ) {
    const name = input.name || `TMPKEY_${randomBytes(8).toString('hex')}`;
    assertNameAndValue(name, input.value);
    if (/^(?:MAR_|LD_|DYLD_|PATH$|NODE_OPTIONS$|BASH_ENV$|ENV$|__PROTO__$)/iu.test(name))
      throw new Error('SECRET_NAME_INVALID');
    if (this.list(userId, target, base).some((item) => item.name === name))
      throw new Error('SECRET_ALREADY_EXISTS');
    if (
      this.entries.size >= 4096 ||
      Array.from(this.entries.values()).filter((item) => item.userId === userId).length >= 128
    )
      throw new Error('SECRET_SCOPE_LIMIT_EXCEEDED');
    const temporaryId = randomUUID(),
      expiresAt = this.now() + LIFETIME_MS;
    this.entries.set(temporaryId, {
      temporaryId,
      name,
      value: input.value,
      userId,
      target,
      expiresAt
    });
    setTimeout(() => this.entries.delete(temporaryId), LIFETIME_MS).unref();
    return { name, temporaryId, expiresAt };
  }
  resolve(
    userId: number,
    target: SecretTarget,
    base: Readonly<Record<string, string>>,
    content: string
  ) {
    if (!content.includes('<mar_references')) return undefined;
    const selected = new Map<string, Entry>();
    for (const part of parseComposerTags(content)) {
      if (part.kind !== 'mar_references') continue;
      for (const ref of part.payload.references) {
        if (ref.type !== 'secret') continue;
        if (!ref.temporaryId) {
          if (!Object.hasOwn(base, ref.name)) throw new Error('SECRET_NOT_FOUND');
          continue;
        }
        const item = this.entries.get(ref.temporaryId);
        if (
          !item ||
          item.userId !== userId ||
          item.name !== ref.name ||
          item.expiresAt <= this.now() ||
          (!sameTarget(item.target, target) &&
            !('draftId' in item.target && 'conversationId' in target))
        )
          throw new Error('SECRET_NOT_FOUND');
        if (
          Object.hasOwn(base, item.name) ||
          (selected.has(item.name) && selected.get(item.name) !== item)
        )
          throw new Error('SECRET_ALREADY_EXISTS');
        selected.set(item.name, item);
      }
    }
    if (!selected.size) return undefined;
    secretEnvironment([
      ...Object.entries(base),
      ...Array.from(selected, ([name, item]) => [name, item.value] as const)
    ]);
    // Claim new-chat leases only after every reference passed admission.
    for (const item of selected.values()) if ('draftId' in item.target) item.target = target;
    return Array.from(selected.values(), ({ temporaryId, name, value, expiresAt }) => ({
      temporaryId,
      name,
      value,
      expiresAt
    }));
  }
}
