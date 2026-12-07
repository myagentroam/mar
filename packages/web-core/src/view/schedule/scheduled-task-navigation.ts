import type {
  ScheduleSessionScope,
  ScheduleTaskLink
} from '../../service/scheduled-task-client.js';

export const scheduleSections = ['mine', 'history'] as const;
export type ScheduleSection = (typeof scheduleSections)[number];
export type ScheduleOwnership = 'owned' | 'all';

export interface ScheduleSessionContext {
  readonly scope: ScheduleSessionScope;
  readonly title: string;
}

/** Workbench navigation state; ownership filters the global list, not the section or session. */
export interface ScheduledTasksLocation {
  readonly section: ScheduleSection;
  readonly ownership?: ScheduleOwnership;
  readonly session?: ScheduleSessionContext;
  readonly link?: ScheduleTaskLink;
}
