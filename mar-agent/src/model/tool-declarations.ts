import type { AgentModelConfiguration } from './configuration.js';
import type { ModelToolDefinition } from './contracts.js';

/** Native Responses discovery carries deferred definitions in history, not the top-level catalog. */
export function projectModelRequestTools(
  model: Pick<AgentModelConfiguration, 'protocol'>,
  tools: readonly ModelToolDefinition[],
  residentNames: ReadonlySet<string>
): readonly ModelToolDefinition[] {
  return model.protocol === 'OPENAI_RESPONSES'
    ? tools.filter((tool) => residentNames.has(tool.name))
    : tools;
}

export type MediaToolName = 'audio_read' | 'video_read' | 'view_video';
type MediaModel = Pick<
  AgentModelConfiguration,
  'protocol' | 'inputCapabilities' | 'responsesNativeVideo'
>;

// Older Responses catalogs could enable VIDEO without IMAGE, before a local mode existed.
export function videoMode(model: MediaModel) {
  if (!model.inputCapabilities.includes('VIDEO')) return 'disabled';
  const images = model.inputCapabilities.includes('IMAGE');
  if (model.protocol === 'OPENAI_RESPONSES' && (model.responsesNativeVideo ?? !images))
    return 'native';
  return images ? 'local' : 'disabled';
}
export function isMediaTool(name: string): name is MediaToolName {
  return name === 'audio_read' || name === 'video_read' || name === 'view_video';
}
export function mediaEnabled(model: MediaModel, name: MediaToolName) {
  if (name === 'audio_read')
    return model.protocol === 'OPENAI_RESPONSES' && model.inputCapabilities.includes('AUDIO');
  return videoMode(model) === (name === 'video_read' ? 'native' : 'local');
}
