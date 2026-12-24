import { relative, resolve, sep } from 'node:path';
import { fileDeliverySchema, type FileDelivery } from '@myagentroam/protocol';
import { describeFileContent } from '../workspace/files.js';

/** Return a workspace-relative reference. Do not read content or grant future access. */
export async function deliverWorkspaceFile(
  root: string,
  input: FileDelivery
): Promise<FileDelivery> {
  const path = relative(root, resolve(root, input.path)).split(sep).join('/');
  const ref = fileDeliverySchema.safeParse({ ...input, path });
  if (!ref.success || path.startsWith('/'))
    throw new Error('DELIVERY_PATH_INVALID: Use a file in the current workspace.');
  await describeFileContent(path, root).catch(() => {
    throw new Error('DELIVERY_FILE_UNAVAILABLE: Check the file path and access.');
  });
  return ref.data;
}
