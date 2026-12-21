import { AgentError } from '../error.js';

// Keep the native dependency lazy and its platform-specific loader diagnostics local.
export async function loadSharp(): Promise<typeof import('sharp').default> {
  try {
    return (await import('sharp')).default;
  } catch {
    throw new AgentError(
      'MAR_AGENT_IMAGE_PROCESSING_UNAVAILABLE',
      'Native image processing is unavailable because the sharp dependency could not be loaded.'
    );
  }
}
