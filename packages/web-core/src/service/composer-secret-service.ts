import type { ComposerReference } from '@myagentroam/protocol';
export type SecretOption = {
  name: string;
  scope?: 'PERSONAL' | 'WORKSPACE' | 'NODE' | 'ORGANIZATION';
  temporaryId?: string;
  shadowedTemporaryId?: string;
  expiresAt?: number;
};
export type SecretReference = Extract<ComposerReference, { type: 'secret' }>;
export type SecretRequest = <T>(path: string, init?: RequestInit) => Promise<T>;
export type SecretTarget =
  | { nodeId: string; workspaceId: string }
  | { nodeId: string; conversationId: string }
  | { draftId: string };
export function composerSecretClient(request: SecretRequest, target: SecretTarget) {
  function call<T>(signal: AbortSignal, create?: { name: string; value: string }, remove?: string) {
    return request<T>('/api/composer-secrets', {
      method: 'POST',
      body: JSON.stringify({ target, create, remove }),
      signal
    });
  }
  return {
    key: JSON.stringify(target),
    remove: (id: string, signal: AbortSignal) => call<{ removed: true }>(signal, undefined, id),
    list: (signal: AbortSignal) => call<SecretOption[]>(signal),
    create: (draft: { name: string; value: string }, signal: AbortSignal) =>
      call<SecretOption>(signal, draft)
  };
}
export type SecretClient = ReturnType<typeof composerSecretClient>;
export function secretAtCursor(editor: HTMLTextAreaElement) {
  const end = editor.selectionStart;
  if (end !== editor.selectionEnd) return;
  const match = /(?:^|\s)\$([A-Za-z_][A-Za-z0-9_]*|)$/u.exec(editor.value.slice(0, end));
  if (!match) return;
  const query = match[1]!;
  return { query, start: end - query.length - 1, end, body: editor.value };
}

export function withSecret(references: readonly ComposerReference[], secret: SecretReference) {
  return [
    ...references.filter((item) => item.type !== 'secret' || item.name !== secret.name),
    secret
  ];
}
