// Fast Refresh is configured with emitFullSignatures; the Node-only hashing branch is not used.
export function createHash(): never {
  throw new Error('Node crypto is not available in the preview');
}
