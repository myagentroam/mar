/** Inspect the actual model-facing API reference, not a second projection of source tools. */
export function directoryBlock(description: string) {
  const marker = '\nProgrammatic tools:\n';
  const start = description.indexOf(marker);
  if (start < 0) throw new Error('Missing programmatic tool directory');
  return description.slice(start + marker.length);
}

export function directoryText(description: string) {
  const block = directoryBlock(description);
  const fence = block.split('\n', 1)[0]!;
  if (!/^`{3,}$/.test(fence) || !block.endsWith('\n' + fence)) throw new Error('Missing API fence');
  return block.slice(fence.length + 1, -fence.length - 1);
}

export function toolDirectory(description: string) {
  const text = directoryText(description);
  if (!text) return [];
  return text.split(/\n(?=tools(?:\.|\[))/).map((block) => {
    const match =
      /^tools(?:\.(\w+)|\[("(?:[^"\\]|\\.)*")\])\(([\s\S]*?)\)\n {2}(?! )([\s\S]*)$/.exec(block);
    if (!match) throw new Error(`Invalid tool declaration: ${block.slice(0, 80)}`);
    return {
      name: match[1] ?? (JSON.parse(match[2]!) as string),
      signature: match[3]!.replaceAll('\n    ', '\n'),
      description: match[4]!.replaceAll('\n  ', '\n')
    };
  });
}
