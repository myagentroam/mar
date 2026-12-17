import type { ConversationFileProjection } from '@myagentroam/protocol';

export type ConversationFileTreeNode =
  | {
      readonly kind: 'DIRECTORY';
      readonly name: string;
      readonly path: string;
      readonly children: readonly ConversationFileTreeNode[];
    }
  | {
      readonly kind: 'FILE';
      readonly name: string;
      readonly path: string;
      readonly file: ConversationFileProjection;
    };

/** Capture only the published descendants, including collapsed branches. */
export function filesInBranch(node: ConversationFileTreeNode): ConversationFileProjection[] {
  return node.kind === 'FILE' ? [node.file] : node.children.flatMap(filesInBranch);
}

export function matchesFileRevision(
  file: ConversationFileProjection,
  latest: ConversationFileProjection | undefined
): boolean {
  return (
    latest?.id === file.id &&
    latest.conversationId === file.conversationId &&
    latest.relativePath === file.relativePath &&
    latest.deleteRevision === file.deleteRevision &&
    latest.updatedAt === file.updatedAt &&
    latest.size === file.size
  );
}

interface MutableDirectory {
  readonly name: string;
  readonly path: string;
  readonly directories: Map<string, MutableDirectory>;
  readonly files: ConversationFileProjection[];
}

export function buildConversationFileTree(
  files: readonly ConversationFileProjection[]
): readonly ConversationFileTreeNode[] {
  const root = mutableDirectory('', '');
  for (const file of files) {
    const segments = file.relativePath.split('/');
    let directory = root;
    let path = '';
    for (const name of segments.slice(0, -1)) {
      path = path === '' ? name : `${path}/${name}`;
      const existing = directory.directories.get(name);
      if (existing !== undefined) {
        directory = existing;
        continue;
      }
      const created = mutableDirectory(name, path);
      directory.directories.set(name, created);
      directory = created;
    }
    directory.files.push(file);
  }
  return finalizedChildren(root);
}

function mutableDirectory(name: string, path: string): MutableDirectory {
  return { name, path, directories: new Map(), files: [] };
}

function finalizedChildren(directory: MutableDirectory): readonly ConversationFileTreeNode[] {
  const directories = [...directory.directories.values()]
    .sort((left, right) => compareName(left.name, right.name))
    .map((child): ConversationFileTreeNode => ({
      kind: 'DIRECTORY',
      name: child.name,
      path: child.path,
      children: finalizedChildren(child)
    }));
  const files = [...directory.files]
    .sort((left, right) => compareName(left.relativePath, right.relativePath))
    .map((file): ConversationFileTreeNode => ({
      kind: 'FILE',
      name: file.displayName,
      path: file.relativePath,
      file
    }));
  return [...directories, ...files];
}

function compareName(left: string, right: string): number {
  return left.localeCompare(right, 'en-US');
}
