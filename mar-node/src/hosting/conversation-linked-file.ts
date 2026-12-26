import type { Stats } from 'node:fs';
import { basename, join } from 'node:path';
import { conversationFileProjectionSchema, type ConversationManifest } from '@myagentroam/protocol';
import {
  conversationGeneratedImagesDisplayDirectory,
  marAgentGeneratedImagesDirectory
} from '../runner/mar-agent/generated-images.js';
import { conversationDataMounts, type ConversationTemplates } from './conversation-templates.js';
import type { ConversationStore } from './conversation-store.js';
import { hasPreservedOutput } from './conversation-file-identity.js';
import {
  inferMimeType,
  preferenceFile,
  projectionId,
  safeFileTimestamp
} from './conversation-file-projection.js';

/** Resolve a validated message reference against this conversation's data mounts.
 * Never publish temporary resources to the directory index or grant delete rights. */
export async function resolveConversationLink(
  store: ConversationStore,
  templates: ConversationTemplates,
  conversation: ConversationManifest,
  logicalPath: string
) {
  const paths = store.pathsForManifest(conversation);
  const absolute = logicalPath.startsWith('/')
    ? logicalPath
    : /^(files|output|inbox|scratch)\//u.test(logicalPath)
      ? '/workspace/' + logicalPath
      : '/workspace/files/' + logicalPath;
  const canonical = absolute.replace(/^\/workspace\/(?:inbox|output)(?=\/|$)/u, '/workspace/files');
  // The common case (also every HTML site resource) needs no scratch setup or template query.
  const persistent = '/workspace/files/';
  if (canonical.startsWith(persistent)) {
    const relative = canonical.slice(persistent.length);
    if (
      absolute.startsWith('/workspace/output/') &&
      (await hasPreservedOutput(paths.filesDirectory, relative))
    )
      throw new Error('CONVERSATION_FILE_NOT_FOUND');
    return linkedSource(conversation, logicalPath, canonical, paths.filesDirectory, relative, true);
  }
  const scratch = store.scratchPaths(conversation);
  const { sourceWorkspacePath } = templates.fileSource(
    conversation.activeVersionId,
    conversation.templateId
  );
  const mounts = conversationDataMounts(
    paths,
    scratch,
    sourceWorkspacePath,
    marAgentGeneratedImagesDirectory(paths.homeDirectory, conversation.sessionId),
    conversationGeneratedImagesDisplayDirectory(conversation.sessionId)
  );
  // The sandbox's private .mar mount shadows HOME except for current generated images.
  if (!logicalPath.startsWith('/home/mar/.mar/'))
    mounts.push({
      logicalPath: '/home/mar',
      physicalPath: paths.sandboxHomeDirectory,
      writable: true
    });
  // Mount roots are directories in the sandbox, not children to resolve on the host.
  if (
    canonical === '/workspace' ||
    canonical === sourceWorkspacePath ||
    mounts.some((m) => canonical === m.logicalPath)
  )
    throw new Error('FILE_IS_DIRECTORY');
  const mount = mounts
    .filter((m) => canonical.startsWith(m.logicalPath + '/'))
    .sort((a, b) => b.logicalPath.length - a.logicalPath.length)[0];
  if (!mount) throw new Error('CONVERSATION_FILE_NOT_FOUND');
  return linkedSource(
    conversation,
    logicalPath,
    canonical,
    mount.physicalPath,
    canonical.slice(mount.logicalPath.length + 1),
    mount.physicalPath === paths.filesDirectory
  );
}

function linkedSource(
  conversation: ConversationManifest,
  logicalPath: string,
  canonical: string,
  root: string,
  relativePath: string,
  persistent: boolean
) {
  if (persistent && relativePath.split('/')[0] === preferenceFile)
    throw new Error('CONVERSATION_FILE_NOT_FOUND');
  return {
    path: join(root, relativePath),
    file(stat: Stats) {
      return conversationFileProjectionSchema.parse({
        id: projectionId(
          conversation.nodeId,
          conversation.id,
          'FILE',
          persistent ? relativePath : canonical
        ),
        conversationId: conversation.id,
        ...(persistent ? { sitePath: relativePath } : {}),
        category: 'FILE',
        logicalPath,
        relativePath,
        displayName: basename(relativePath),
        mimeType: inferMimeType(relativePath),
        size: stat.size,
        createdAt: safeFileTimestamp(stat.birthtimeMs),
        updatedAt: safeFileTimestamp(Math.max(stat.ctimeMs, stat.mtimeMs))
      });
    }
  };
}
