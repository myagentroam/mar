import type { AgentExtension, ExtensionSource } from '@myagentroam/agent/extensions';
import { intelligentUiReplyGuidance } from '../intelligent-ui.js';
import { marAgentCompactExtensionSource, type MarAgentCompactState } from './compact-extensions.js';

function replyPresentation(enabled: (sessionId: string) => boolean): AgentExtension {
  const id = 'mar.node.intelligent-ui';
  return {
    id,
    apiVersion: '1.0',
    attachSession(context) {
      // The Run owner updates the setting between Runs. Keep the hook installed so switching
      // it does not wait for unrelated extension resources in the warm session to retire.
      context.hooks.intercept('prompt.sections', (input, _call, next) =>
        enabled(context.sessionId) && input.facts?.mode !== 'compact'
          ? next({
              ...input,
              sections: [...input.sections, { id, text: intelligentUiReplyGuidance }]
            })
          : next(input)
      );
    }
  };
}

/** Composes Node's MAR Agent extensions for workspace and hosted runtimes. */
export function marAgentRuntimeExtensionSource(
  state: MarAgentCompactState,
  intelligentUi: (sessionId: string) => boolean = () => false
): ExtensionSource {
  const compactSource = marAgentCompactExtensionSource(state);
  const presentation = replyPresentation(intelligentUi);
  return {
    async resolve(request) {
      const snapshot = await compactSource.resolve(request);
      return {
        ...snapshot,
        extensions: [
          ...snapshot.extensions,
          {
            id: 'mar.node.file-links',
            apiVersion: '1.0',
            attachSession(context) {
              context.hooks.intercept('prompt.sections', (input, _call, next) =>
                next({
                  ...input,
                  sections: [
                    ...input.sections,
                    {
                      id: 'mar.node.file-links',
                      text:
                        input.facts?.mode === 'compact'
                          ? null
                          : 'When delivering images, show them inline in your final reply using `![short description](/absolute/path/to/image.png)`. ' +
                            'Use the actual absolute path to an image the user can preview in this conversation. If the user asks for links only, use plain links instead. ' +
                            'For other files, you can use `[description](/absolute/path/to/file)` when a link makes the file easier to open or preview.'
                    }
                  ]
                })
              );
            }
          },
          presentation
        ]
      };
    }
  };
}
