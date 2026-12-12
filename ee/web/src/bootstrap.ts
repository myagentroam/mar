import { defineAsyncComponent } from 'vue';
import { bootstrapConsole } from '@myagentroam/web-core/bootstrap';
import './service/locale-preference-service';
import { createEnterpriseManagementComposition } from './composition/enterprise-management';

bootstrapConsole({
  webBuild: { version: __MAR_WEB_VERSION__, buildId: __MAR_WEB_BUILD_HASH__ },
  documentationAvailable: true,
  workbench: defineAsyncComponent(async () => {
    // The production import synchronously prepares its preload links. Keep that work
    // out of the entry module's evaluation and first Vue mount task.
    const scheduler = (window as Window & { scheduler?: { yield?: () => Promise<void> } })
      .scheduler;
    if (scheduler?.yield) await scheduler.yield();
    else await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return import('./view/workbench/WorkbenchPage.vue');
  }),
  filePreview: defineAsyncComponent(
    () => import('@myagentroam/web-core/StandaloneFilePreviewPage.vue')
  ),
  management: createEnterpriseManagementComposition()
});
