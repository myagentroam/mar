import type { ComposerReference } from '@myagentroam/protocol';
import { translate } from '../service/locale-preference-service.js';

// Presentation limits never change the saved reference or its serialized snapshot.
const TAG_CHARACTERS = 32;
const PREVIEW_CHARACTERS = 500;

function limitedText(text: string, limit: number): string {
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : text;
}

export function composerReferenceLabel(reference: ComposerReference): string {
  if (reference.type === 'secret') return reference.name;
  const text =
    reference.type === 'quote'
      ? reference.source === 'browser'
        ? `${translate('composer.quoteBrowser')} · ${reference.label}`
        : (reference.text
            .split('\n')
            .find((line) => line.trim())
            ?.trim() ?? reference.label)
      : reference.label;
  return limitedText(text, TAG_CHARACTERS);
}

export function composerReferencePreview(text: string): string {
  return limitedText(text, PREVIEW_CHARACTERS);
}

export function composerReferenceKey(reference: ComposerReference): string {
  if (reference.type === 'secret') return 'secret:' + reference.name;
  return reference.type === 'quote'
    ? `quote:${reference.id}`
    : reference.type === 'session'
      ? `session:${reference.sessionId}`
      : `file:${reference.path}`;
}

export function composerReferenceDescription(reference: ComposerReference): string {
  if (reference.type === 'secret') return reference.name;
  if (reference.type !== 'quote')
    return composerReferencePreview(
      reference.type === 'session' ? reference.label : reference.path
    );
  if (reference.source === 'browser') {
    return composerReferencePreview(
      [
        translate('composer.quoteBrowser'),
        reference.pageTitle,
        reference.origin,
        reference.locatorHint
      ]
        .filter(Boolean)
        .join(' · ')
    );
  }
  if (reference.source === 'assistant') {
    return composerReferencePreview(
      [
        translate('composer.quoteAssistant'),
        reference.streaming ? translate('composer.quoteStreaming') : undefined
      ]
        .filter(Boolean)
        .join(' · ')
    );
  }
  const revision = reference.origin === 'HISTORY' ? reference.revision : undefined;
  return composerReferencePreview(
    [
      reference.path,
      reference.origin === 'HISTORY'
        ? translate('composer.quoteHistory')
        : reference.origin === 'TOOL_CHANGE'
          ? translate('composer.quoteToolChange')
          : undefined,
      revision && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(revision)
        ? revision.slice(0, 8)
        : revision,
      reference.source === 'file' && reference.unsaved
        ? translate('composer.quoteUnsaved')
        : undefined
    ]
      .filter(Boolean)
      .join(' · ')
  );
}
