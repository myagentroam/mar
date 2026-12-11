import type { AutomationSessionScope, AutomationLink } from '../../service/automation-client.js';

export const automationSections = ['mine', 'history'] as const;
export type AutomationSection = (typeof automationSections)[number];
export type AutomationOwnership = 'owned' | 'all';

export interface AutomationSessionContext {
  readonly scope: AutomationSessionScope;
  readonly title: string;
}

/** Workbench navigation state; ownership filters the global list, not the section or session. */
export interface AutomationsLocation {
  readonly section: AutomationSection;
  readonly ownership?: AutomationOwnership;
  readonly session?: AutomationSessionContext;
  readonly link?: AutomationLink;
}
