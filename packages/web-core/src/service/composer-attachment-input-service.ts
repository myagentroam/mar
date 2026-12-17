import { createComposerAttachmentDragTracker } from './composer-attachment-drag-tracker.js';
import { createLongTextAttachment, isLongComposerPaste } from './composer-paste-service.js';

export function createComposerAttachmentInputService(options: {
  readonly canAcceptFiles: () => boolean;
  readonly targetKey?: () => string;
  readonly addFiles: (files: Iterable<File>) => void;
  readonly confirmDrop?: (files: readonly File[]) => boolean | Promise<boolean>;
  readonly rejectDirectory: () => void;
  readonly setDragging: (dragging: boolean) => void;
}) {
  const drag = createComposerAttachmentDragTracker(options.setDragging);

  // Capture before opening a picker, reading the clipboard or awaiting confirmation.
  // Reopening another writable target must not transfer the original files to it.
  function target() {
    return options.canAcceptFiles() ? (options.targetKey?.() ?? '') : undefined;
  }
  function isCurrent(owner: string | undefined) {
    return owner !== undefined && owner === target();
  }
  function accept(owner: string | undefined, files: Iterable<File>) {
    if (isCurrent(owner)) options.addFiles(files);
  }

  function onPaste(event: ClipboardEvent): void {
    const owner = target();
    if (owner === undefined) return;
    const clipboardItems = [...(event.clipboardData?.items ?? [])];
    const itemFiles = clipboardItems
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    const files = itemFiles.length > 0 ? itemFiles : [...(event.clipboardData?.files ?? [])];
    // File metadata alone must not cancel the browser's native text edit and undo.
    if (files.length > 0) {
      event.preventDefault();
      accept(owner, files);
      return;
    }
    const text = event.clipboardData?.getData('text/plain');
    if (text !== undefined && isLongComposerPaste(text)) {
      event.preventDefault();
      accept(owner, [createLongTextAttachment(text)]);
    }
  }

  function onDragEnter(event: DragEvent): void {
    if (!options.canAcceptFiles() || !hasDraggedFiles(event.dataTransfer)) return;
    drag.enter();
  }

  function onDragLeave(): void {
    drag.leave();
  }

  async function onDrop(event: DragEvent): Promise<void> {
    drag.reset();
    const owner = target();
    if (owner === undefined) return;
    if (hasDraggedDirectory(event.dataTransfer)) {
      options.rejectDirectory();
      return;
    }
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    if (options.confirmDrop && !(await options.confirmDrop(files))) return;
    accept(owner, files);
  }

  function bindings() {
    const owner = target();
    return {
      attachmentTarget: owner,
      onAttachText: (files: Iterable<File>) => accept(owner, files),
      onPaste,
      onDragenter: onDragEnter,
      onDragleave: onDragLeave,
      onDrop
    };
  }
  return { onPaste, onDragEnter, onDragLeave, onDrop, bindings, target, isCurrent };
}

function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  if (dataTransfer === null) return false;
  if ([...dataTransfer.types].some((type) => type.toLocaleLowerCase() === 'files')) return true;
  return [...dataTransfer.items].some((item) => item.kind === 'file');
}

function hasDraggedDirectory(dataTransfer: DataTransfer | null): boolean {
  return [...(dataTransfer?.items ?? [])].some((item) => {
    const entry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }
    ).webkitGetAsEntry?.();
    return entry?.isDirectory === true;
  });
}
