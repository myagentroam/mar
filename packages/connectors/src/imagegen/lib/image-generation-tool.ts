import { isAbsolute } from 'node:path';
import type { ClientToolDefinition } from '@myagentroam/agent/host';
import { ConnectorError as AgentError } from './connector-error.js';

export const IMAGEGEN_SKILL_NAME = 'imagegen';
const MAX_EDIT_IMAGES = 5;
const MAX_REFERENCE_PATH_LENGTH = 4096;

// Define MAR parameters and their guidance here, before mapping them to any upstream API.
const optionalControls = {
  transparent_background: {
    schema: {
      type: 'boolean',
      description:
        'True requests a transparent background; false requests an opaque background. Omit to keep the configured backend default.'
    },
    guidance:
      'When the user requests transparency or the edit must preserve it, set transparent_background: true and verify real alpha, not a drawn checkerboard. Actual support depends on the configured image model.'
  }
} as const;

export function imageGenerationTool(input: {
  readonly name: string;
  readonly promptLimit: number;
  readonly controls: readonly (keyof typeof optionalControls)[];
  readonly outputNote?: string;
}) {
  const properties = {
    prompt: { type: 'string', minLength: 1, maxLength: input.promptLimit },
    referenced_image_paths: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_EDIT_IMAGES,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_REFERENCE_PATH_LENGTH,
        description: 'Absolute local path of an image to edit.'
      }
    },
    num_last_images_to_include: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_EDIT_IMAGES,
      description: 'Number of most recent in-memory conversation images to edit.'
    },
    ...Object.fromEntries(input.controls.map((name) => [name, optionalControls[name].schema]))
  };
  const tool: ClientToolDefinition = {
    name: input.name,
    agentScope: 'ROOT_ONLY',
    allowedCallers: ['direct', 'programmatic'],
    parallelSafety: 'safe',
    description: [
      `Generate or edit one still PNG only when requested or explicitly authorized. First call skill_load({name:"${IMAGEGEN_SKILL_NAME}"}); reuse it while in context.`,
      'Omit both selectors for generation without references; otherwise use absolute referenced_image_paths OR the smallest sufficient num_last_images_to_include from this Execution. Returns a managed file path, not inspected pixels.',
      'Follow the current schema and output limits, even if older image guidance in the conversation differs.',
      input.outputNote,
      ...Object.entries(optionalControls)
        .filter(([name]) => Object.hasOwn(properties, name))
        .map(([, control]) => control.guidance)
    ]
      .filter(Boolean)
      .join(' '),
    inputSchema: { type: 'object', properties, required: ['prompt'], additionalProperties: false }
  };
  return {
    tool,
    parseInput(value: unknown): ImageGenerationInput {
      return parseInput(value, properties);
    }
  };
}

export interface ImageGenerationInput {
  readonly prompt: string;
  readonly referencedImagePaths?: readonly string[];
  readonly numLastImagesToInclude?: number;
  readonly transparentBackground?: boolean;
}

function parseInput(
  value: unknown,
  properties: { readonly prompt: { readonly maxLength: number } }
): ImageGenerationInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalidInput();
  const input = value as Record<string, unknown>;
  const paths = input.referenced_image_paths ?? undefined;
  const recentCount = input.num_last_images_to_include ?? undefined;
  const transparentBackground = input.transparent_background ?? undefined;
  if (
    Object.keys(input).some((key) => !Object.hasOwn(properties, key)) ||
    typeof input.prompt !== 'string' ||
    input.prompt.trim().length === 0 ||
    input.prompt.length > properties.prompt.maxLength ||
    (transparentBackground !== undefined && typeof transparentBackground !== 'boolean') ||
    (paths !== undefined &&
      (!Array.isArray(paths) ||
        paths.length === 0 ||
        paths.length > MAX_EDIT_IMAGES ||
        paths.some(
          (path) =>
            typeof path !== 'string' ||
            path.length === 0 ||
            path.length > MAX_REFERENCE_PATH_LENGTH ||
            !isAbsolute(path)
        ))) ||
    (recentCount !== undefined &&
      (typeof recentCount !== 'number' ||
        !Number.isInteger(recentCount) ||
        recentCount < 1 ||
        recentCount > MAX_EDIT_IMAGES))
  )
    return invalidInput();
  if (paths !== undefined && recentCount !== undefined) return invalidInput();
  return {
    prompt: input.prompt,
    ...(transparentBackground === undefined ? {} : { transparentBackground }),
    ...(paths === undefined ? {} : { referencedImagePaths: [...paths] }),
    ...(recentCount === undefined ? {} : { numLastImagesToInclude: recentCount })
  };
}

function invalidInput(): never {
  throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Image generation input is invalid.');
}
