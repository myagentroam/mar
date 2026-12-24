import { z } from 'zod';
import {
  deliverableFilePattern,
  agentNotificationLabelSchema,
  notificationMessageMaxLength,
  notificationTitleMaxLength,
  notificationTitlePattern,
  type scheduleToolInputs
} from '@myagentroam/protocol';
import { scheduleTimeGuidance } from '../schedule-guidance.js';

// Shared by the Workspace MCP endpoints and execution-local tools in a Hosted Run.
export const deliveryFallback = 'For other formats, use a Markdown link instead.';
export const deliveryToolDescription =
  'Deliver only requested final files (HTML, PDF, DOCX, XLSX, PPTX, images, audio or video), not project edits or intermediate files. ' +
  'Delivered files appear in a card below your final reply. ' +
  deliveryFallback;
export const deliveryToolInput = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine((path) => deliverableFilePattern.test(path), deliveryFallback)
    .describe('Workspace file path.'),
  title: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[^\p{Cc}]+$/u)
    .optional()
});
export const notificationToolDescription =
  'Submit a workbench notification to the initiating account. ' +
  'Send a notification only when the user explicitly requests one or when their timely attention or action is needed. ' +
  'On Servers that support labels, optionally label it review_requested or urgent. The Server applies that account’s offline notification preferences. The response only confirms in-app submission, not external delivery. Do not include secrets or retry after an uncertain submission.';
export const notificationToolInput = z.strictObject({
  title: z.string().max(notificationTitleMaxLength).regex(notificationTitlePattern).optional(),
  message: z.string().min(1).max(notificationMessageMaxLength),
  label: z.enum(agentNotificationLabelSchema.options).optional()
});
export const scheduleToolDescriptions: Record<keyof typeof scheduleToolInputs, string> = {
  list: 'List automations for this conversation, including their time triggers.',
  get: 'Read one automation in this conversation, including its instructions and time triggers.',
  create:
    'Create a separate timed automation in the current conversation. The objective is what to do at each trigger, not how to schedule it. After creation, tell the user the next trigger and time zone from the receipt. If the outcome is uncertain, list tasks before trying again. ' +
    scheduleTimeGuidance,
  update:
    'Change only the selected automation. Read its current revision and time zone first. The objective is what to do at each trigger. Omit triggers when only the name or objective changes; if supplied, triggers replaces the full schedule. A once trigger requires an explicit date. A proposal is not applied until approved. On a revision conflict, read again before editing.',
  runs: 'List execution records for this automation in this conversation, newest first.'
};
