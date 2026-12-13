import { modelImageKey } from './image.js';
import type { ModelRequest } from './contracts.js';

export function isRealUserMessage(message: ModelRequest['messages'][number]): boolean {
  return (
    message.role === 'user' &&
    message.contextKind === undefined &&
    message.contextualBlock === undefined
  );
}

/** A mixed input uses attachment positions. Equal images there are separate observations;
 * only the request-level mirror may be folded into the message. */
export function userInputImages(
  message: ModelRequest['messages'][number],
  mirror?: ModelRequest['images']
) {
  if (!message.media?.length) return uniqueModelImages(message.images, mirror);
  const images = message.images ?? [];
  if (!mirror?.length) return images;
  const attached = new Set(images.map(modelImageKey));
  return [
    ...images,
    ...uniqueModelImages(mirror).filter((image) => !attached.has(modelImageKey(image)))
  ];
}

export function uniqueModelImages(
  ...groups: Array<ModelRequest['images'] | undefined>
): Array<NonNullable<ModelRequest['images']>[number]> {
  const seen = new Set<string>();
  return groups.flatMap((group) =>
    (group ?? []).flatMap((image) => {
      const key = modelImageKey(image);
      if (seen.has(key)) return [];
      seen.add(key);
      return [image];
    })
  );
}
