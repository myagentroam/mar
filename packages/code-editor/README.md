# Code Editor

Internal Vue workspace package for source editing and unified diffs. It does not read or save files, resolve navigation destinations, or register application shortcuts.

- `@myagentroam/code-editor/editor`: `CodeFileEditor` accepts a path, `v-model`, `read-only`, and an accessible label. It owns the CodeMirror instance and emits edits, viewed lines, symbols, and navigation intents. `locale` selects its search panel language and defaults to `en-US`.
- `@myagentroam/code-editor/diff`: `CodeDiffView` renders the model returned by `projectCodeDiff` from `@myagentroam/code-editor/diff-model`. Pass `text` for a unified patch and optionally `afterText` for the full new file. Hosts provide labels and may supply active change and search state. The view exposes text selection and scroll controls without assuming a toolbar, Git provider, or file window.

Import the component subpaths separately to keep CodeMirror lazy in consumers that only display diffs. Both views expect MAR theme tokens and a height-constrained container for independent scrolling.

The Diff minimap and source snippets share filename-based highlighting and preserve syntax across line breaks. Unknown file types use plain text. Diff body lines and deleted minimap rows remain literal text. Grammar registration is shared with Markdown through the opt-in `@myagentroam/mar-ui/code-highlighter` subpath, separate from general controls and base styles.
