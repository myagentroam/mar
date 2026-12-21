import type { ModelMedia, MediaAudio } from '../model/media.js';

export interface SessionMediaResources {
  persistMedia?(sessionId: string, item: ModelMedia): Promise<ModelMedia>;
  readMedia?(
    sessionId: string,
    resourceId: string,
    kind: 'segment' | 'audio'
  ): Promise<MediaAudio | undefined>;
}
