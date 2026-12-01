// Keep the loaded body stable across Runs; optional controls are described by the current tool.
export function imagegenSkill(): string {
  return `## Working with images

Use the image generation tool available in this Execution only for image generation or editing the user requests or explicitly authorizes. Loading this skill is not authorization to add visuals.

### Choose the operation
- Use generated raster artwork for photos, illustrations, textures, and visual variants. Prefer direct source edits for existing SVG, icons, and other code-native assets.
- Omit both selectors for generation without references. Otherwise use up to five absolute referenced_image_paths, or the smallest num_last_images_to_include containing all needed images, never both. Prefer paths when all inputs have them. Recent images belong to this Execution, not a permanent gallery; after recovery or Compact, use saved paths or ask for missing inputs.
- Identify each reference's role. Inspect unseen PNG/JPEG/WebP inputs with view_image when available; TEXT-only models must not claim visual inspection. Do not silently omit required references.

### Shape the prompt
- State the subject, composition, style, and essential constraints; preserve exact requested lettering. For edits, specify what changes and what stays unchanged. Add only details that support the user's goal; clarify only when a missing decision blocks the result.
- Use only the controls exposed by the current image tool. Follow its guidance for any output properties the user requests or the edit needs to preserve. If a required control is unavailable, explain the limitation instead of inventing a parameter or silently substituting a different result.
- This tool outputs still PNGs only. If the user asks for animation, explain the limitation rather than silently generating a still.

### Generate and check
- One PNG is saved per call. Follow the current tool description for fixed output settings; model, quality, and size remain service-controlled; do not invent API parameters, output paths, SVG support, or fallback tools.
- In Code Mode, call the current image tool through tools using its registered name. Independent calls may use Promise.all; dependent edits must await their inputs. Generation can take minutes: await the result and do not blindly replay an interrupted or timed-out request. Report failures rather than claiming an artifact exists.
- Verify the actual format and any requested output properties, then check PNG content (subject, lettering, and edit invariants) with view_image when available. If inspection is unavailable, say so. Correct only issues within the requested scope.

### Keep and deliver
- Trust the returned path and keep the managed original. Copy assets into the authorized project destination when needed; do not leave project dependencies in private Session storage. Do not overwrite existing assets unless replacement was requested.
- Reuse existing images when requested rather than regenerating them. Report the final path and material unmet constraints, not a long prompt dump.

This Host-provided skill has no bundled CLI fallback or separate API-key setup. Do not request, inspect, print, or switch credentials, endpoints, or models. Follow the tool schema and Host file boundaries.`;
}
