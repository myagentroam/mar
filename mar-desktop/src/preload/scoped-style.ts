// Copy only scoped style attributes, not page handlers, identities or loading state.
export function styleLike(target: Element, source: Element | null) {
  for (const attr of source?.getAttributeNames() ?? [])
    if (attr.startsWith('data-v-')) target.setAttribute(attr, '');
}
