import {
  createWorkbenchNavigationService as createSharedNavigation,
  type WorkbenchNavigationService as SharedNavigation
} from '@myagentroam/web-core/navigation';
import type { ManagementSection, SettingsSection, WorkbenchView } from '../model/workbench.js';
import { parseWorkbenchRoute } from '../util/workbench-route.js';

export type WorkbenchNavigationService = SharedNavigation<
  WorkbenchView,
  SettingsSection,
  ManagementSection
>;

export function createWorkbenchNavigationService(): WorkbenchNavigationService {
  const route = parseWorkbenchRoute(window.location);
  return createSharedNavigation<WorkbenchView, SettingsSection, ManagementSection>({
    initialView: route.view ?? 'nodes',
    // Preserve the explicit account target returned by the OAuth binding flow.
    initialSettingsSection:
      route.view === 'settings' &&
      new URLSearchParams(window.location.search).get('settings') === 'account'
        ? 'account'
        : 'appearance',
    initialManagementSection: route.managementSection ?? 'resource-nodes',
    opensMobileSidebar: (view) => view !== 'conversations'
  });
}
