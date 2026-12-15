// Node CLI: load checkout sources without requiring a potentially stale dist/ build.
import { require as load } from 'tsx/cjs/api';
export const { recordedCodeInput, readCodeSource, CODE_STATE_LIMITS, HISTORY_INPUT_LIMITS } = load(
  './session-code-sdk.ts',
  import.meta.url
);
