import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../service/mobile-dialog-return-service.js';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarCascader } from '@myagentroam/mar-ui/cascader';
import { MarCheckbox, MarCheckboxGroup } from '@myagentroam/mar-ui/checkbox';
import { MarCheckTag } from '@myagentroam/mar-ui/check-tag';
import { MarDatePicker } from '@myagentroam/mar-ui/date-picker';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarDivider } from '@myagentroam/mar-ui/divider';
import { MarEmpty } from '@myagentroam/mar-ui/empty';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import { MarLink } from '@myagentroam/mar-ui/link';
import { MarSelect, MarOption, MarOptionGroup } from '@myagentroam/mar-ui/select';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarMessage } from '@myagentroam/mar-ui/message';
import { MarPagination } from '@myagentroam/mar-ui/pagination';
import { MarPanelResizeHandle } from '@myagentroam/mar-ui/panel-resize-handle';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import { MarProgress } from '@myagentroam/mar-ui/progress';
import { MarRadio, MarRadioButton, MarRadioGroup } from '@myagentroam/mar-ui/radio';
import { MarResult } from '@myagentroam/mar-ui/result';
import { MarScrollbar } from '@myagentroam/mar-ui/scrollbar';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarTabs, MarTabPane } from '@myagentroam/mar-ui/tabs';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarTimePicker } from '@myagentroam/mar-ui/time-picker';
import { MarTimeSelect } from '@myagentroam/mar-ui/time-select';
import { MarTooltip } from '@myagentroam/mar-ui/tooltip';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarBusyIndicator, vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { createApp as createVueApp, shallowRef } from 'vue';
import { marUiLocaleKey } from '@myagentroam/mar-ui/locale';
import zh from '@myagentroam/mar-ui/locale/zh-cn';
import en from '@myagentroam/mar-ui/locale/en';
import '../styles/theme.css';
import '../styles/mar-ui-theme.css';
import '@myagentroam/mar-ui/icon.css';
export * from 'vue';
export {
  MarAlert,
  MarButton,
  MarCascader,
  MarCheckbox,
  MarCheckboxGroup,
  MarCheckTag,
  MarDatePicker,
  MarDescriptions,
  MarDescriptionsItem,
  MarDialog,
  MarDivider,
  MarEmpty,
  MarInput,
  MarInputNumber,
  MarLoadingPanel,
  MarLink,
  MarSelect,
  MarOption,
  MarOptionGroup,
  MarDropdown,
  MarDropdownMenu,
  MarDropdownItem,
  MarForm,
  MarFormItem,
  MarMessage,
  MarPagination,
  MarPanelResizeHandle,
  MarPopover,
  MarProgress,
  MarRadio,
  MarRadioButton,
  MarRadioGroup,
  MarResult,
  MarScrollbar,
  MarSegmented,
  MarSwitch,
  MarTable,
  MarTableColumn,
  MarTabs,
  MarTabPane,
  MarTag,
  MarTimePicker,
  MarTimeSelect,
  MarTooltip,
  MarIcon,
  MarBusyIndicator,
  MarRegionStatus
};
const components = {
  MarAlert,
  MarButton,
  MarCascader,
  MarCheckbox,
  MarCheckboxGroup,
  MarCheckTag,
  MarDatePicker,
  MarDescriptions,
  MarDescriptionsItem,
  MarDialog,
  MarDivider,
  MarEmpty,
  MarInput,
  MarInputNumber,
  MarLoadingPanel,
  MarLink,
  MarSelect,
  MarOption,
  MarOptionGroup,
  MarDropdown,
  MarDropdownMenu,
  MarDropdownItem,
  MarForm,
  MarFormItem,
  MarMessage,
  MarPagination,
  MarPanelResizeHandle,
  MarPopover,
  MarProgress,
  MarRadio,
  MarRadioButton,
  MarRadioGroup,
  MarResult,
  MarScrollbar,
  MarSegmented,
  MarSwitch,
  MarTable,
  MarTableColumn,
  MarTabs,
  MarTabPane,
  MarTag,
  MarTimePicker,
  MarTimeSelect,
  MarTooltip,
  MarIcon,
  MarBusyIndicator,
  MarRegionStatus
};
export const createApp: typeof createVueApp = (...params) => {
  const app = createVueApp(...params);
  // Declarative app templates have no Console compiler to attach dialog
  // return hooks. Bind only the shared Dialog, inside this document's history.
  app.mixin({
    mounted() {
      if (this.$.type === MarDialog) mountMobileDialogReturn(this.$.vnode);
    },
    beforeUnmount() {
      if (this.$.type === MarDialog) unmountMobileDialogReturn(this.$.vnode);
    }
  });
  app.directive('mar-loading', vMarLoading);
  for (const [name, component] of Object.entries(components))
    app.component(name, component as import('vue').Component);
  app.provide(marUiLocaleKey, shallowRef(document.documentElement.lang.startsWith('zh') ? zh : en));
  return app;
};

export { presentMiniAppFeedback } from './mini-app-feedback.js';
