---
title: MAR UI catalog
lastUpdated: 2026-12-23
---

# MAR UI catalog

For forms, filters, tables, dashboards and dialogs, start with built-in Vue and MAR UI. No install, build or network access is required. Native HTML and CSS work well for specialized layouts, games and canvases.

Choose a task below for props, events and runnable examples. Do not assume other libraries’ APIs.

- [Forms and inputs](#forms): `MarForm`, `MarFormItem`, `MarInput`, `MarInputNumber`, `MarButton`, `MarSelect`, `MarOptionGroup`, `MarOption`, `MarCascader`, `MarCheckbox`, `MarCheckboxGroup`, `MarRadioGroup`, `MarRadio`, `MarRadioButton`, `MarSwitch`, `MarCheckTag`, `MarSegmented`, `MarDatePicker`, `MarTimePicker`, `MarTimeSelect`
- [Tables and data](#data): `MarTable`, `MarTableColumn`, `MarPagination`, `MarDescriptions`, `MarDescriptionsItem`, `MarTag`, `MarProgress`, `MarEmpty`
- [Dialogs and feedback](#feedback): `MarDialog`, `MarPopover`, `MarTooltip`, `MarAlert`, `MarMessage`, `MarResult`, `MarBusyIndicator`, `MarLoadingPanel`, `MarRegionStatus`, `v-mar-loading`
- [Layout and navigation](#layout): `MarTabs`, `MarTabPane`, `MarScrollbar`, `MarDivider`, `MarLink`, `MarIcon`, `MarDropdown`, `MarDropdownMenu`, `MarDropdownItem`, `MarPanelResizeHandle`
- [Theme and custom colors](#theme)

## Template syntax

Save any HTML example as `index.html` and preview it as a Mini App. No model binding is needed unless noted.

Use kebab-case and explicit closing tags in HTML: `MarInputNumber` becomes `<mar-input-number></mar-input-number>`. Use `:` for numbers, booleans or objects, `@` for events, and `#` for named slots. Use button `@click` instead of native form submission.

A plain HTML page can use `mar.app` directly. For Vue, import from `mar:ui` in a module script. Its `createApp` registers the controls. Treat external text as values, never as template source.

```html
<div id="app">
  <label for="title">Title</label>
  <mar-input id="title" v-model="title"></mar-input>
  <mar-button @click="show">Show</mar-button>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      const title = ref('Brief');
      const show = () => mar.app.ui.toast({ message: title.value || 'Brief' });
      return { title, show };
    }
  }).mount('#app');
</script>
```

Use `--mar-bg`, `--mar-text`, and `--mar-accent`. Redraw charts on `mar:themechange`. Read `theme`, `locale`, and `mode` with `mar.app.context.get()`. Use `mar.app.open({path:'#/reports/1'})` to locate a record in this app; do not include credentials or commands. Read `location.hash` at startup and on `hashchange`. Navigation does not confirm a save.

## Forms and inputs {#forms}

### Input and validation

| Control          | Common props and types                                                                                          | Use, binding and constraints                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarForm`        | `model: object`, `rules: Record<string, rule or rule[]>`, `disabled: boolean`, `label-position: top/left/right` | Form container, no v-model. Put fields in the default slot. `@validate(prop, valid, message)` reports each field. Catch a rejected `await form.validate()` before saving. |
| `MarFormItem`    | `label: string`, `prop: string or string[]`, `for: string`, `required: boolean`                                 | Wrap a field in the default slot; use `#label` for a custom label. Match `prop` to the model path and set rules on the form.                                              |
| `MarInput`       | `type: text/password/email/number/textarea`, `clearable: boolean`, `rows: number`, `maxlength: number`          | Short or multiline text. `v-model` emits strings even for number. Listen to `@input`, `@change`, `@clear`; use `#prefix` and `#suffix` for context.                       |
| `MarInputNumber` | `min/max/step: number`, `step-strictly: boolean`, `controls: boolean`                                           | Numeric quantity. `v-model` is a number or `null` when cleared. `@change(next, previous)`; `#increase-icon` and `#decrease-icon` replace the step icons.                  |
| `MarButton`      | `type: default/primary/danger/warning`, `loading/disabled: boolean`, `native-type: button/submit`               | Name the action in the default slot. Use `@click` with the default button, not form submission. Set loading while pending.                                                |

```html
<div id="app">
  <mar-form
    ref="form"
    :model="order"
    :rules="{name:{required:true,message:'Enter a name'}}"
    label-position="top"
  >
    <mar-form-item label="Name" prop="name"
      ><mar-input v-model="order.name" clearable></mar-input
    ></mar-form-item>
    <mar-form-item label="Units" prop="units"
      ><mar-input-number v-model="order.units" :min="1"></mar-input-number
    ></mar-form-item>
    <mar-button type="primary" @click="check">Check</mar-button>
    <output>{{ result }}</output>
  </mar-form>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      const form = ref(),
        order = ref({ name: '', units: 1 }),
        result = ref('');
      async function check() {
        try {
          await form.value.validate();
          result.value = 'Ready';
        } catch {
          result.value = 'Check your input';
        }
      }
      return { form, order, result, check };
    }
  }).mount('#app');
</script>
```

### Lists and hierarchies

| Control          | Common props and types                                                                                | Use, binding and constraints                                                                                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarSelect`      | `multiple/filterable/clearable: boolean`, `options: {value,label}[]`                                  | Pick one string, number or boolean with `v-model` (clears to `undefined`) or an array for multiple. Use the default slot or options. Listen to `@change` and `@clear`; in remote mode supply results for `@search`. |
| `MarOptionGroup` | `label: string`                                                                                       | Group options in the default slot inside a select. The select owns the value.                                                                                                                                       |
| `MarOption`      | `value: string/number/boolean`, `label: string/number`, `disabled: boolean`                           | Give each choice a unique value of the model’s type. Customize display in the default slot; do not bind the option separately.                                                                                      |
| `MarCascader`    | `options: {value,label,children?}[]`, `props: {checkStrictly?,emitPath?:false}`, `clearable: boolean` | Choose a node. `v-model` and `@change` use a single string or number, not a path array. Clearing yields `undefined`.                                                                                                |

```html
<div id="app">
  <label for="city">City</label>
  <mar-select id="city" v-model="city" clearable>
    <mar-option-group label="North"
      ><mar-option value="oslo" label="Oslo"></mar-option
    ></mar-option-group>
  </mar-select>
  <label for="area">Area</label>
  <mar-cascader id="area" v-model="area" :options="areas"></mar-cascader>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return {
        city: ref('oslo'),
        area: ref(),
        areas: [{ label: 'West', value: 1, children: [{ label: 'Bay', value: 2 }] }]
      };
    }
  }).mount('#app');
</script>
```

### Toggles and choices

| Control            | Common props and types                                             | Use, binding and constraints                                                                                          |
| ------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `MarCheckbox`      | `disabled: boolean`, `value: string/number/boolean`                | Use boolean `v-model` and `@change` alone; inside a group pass only the value. Put the label in the default slot.     |
| `MarCheckboxGroup` | `disabled: boolean`                                                | Multi-select: `v-model` is the selected array; `@change` returns its replacement. Put checkboxes in the default slot. |
| `MarRadioGroup`    | `disabled: boolean`                                                | Choose one option with `v-model`. `@change` returns the new value. Use radio children in the default slot.            |
| `MarRadio`         | `value: string/number/boolean`, `disabled: boolean`                | Standard choice in a radio group; label it in the default slot and bind the group.                                    |
| `MarRadioButton`   | `value: string/number/boolean`, `disabled: boolean`                | Button-style choice. It still requires the parent group; use the default slot for its label.                          |
| `MarSwitch`        | `loading/disabled: boolean`, `id: string`                          | Toggle a boolean `v-model` immediately. `@change` emits a boolean, not a string. Provide a visible label.             |
| `MarCheckTag`      | `checked/flat: boolean`                                            | Toggle a filter with `v-model:checked`, not plain v-model. `@change` emits a boolean. Label in the default slot.      |
| `MarSegmented`     | `options: {value:string,label:string}[]`, `block/compact: boolean` | Switch between a few modes. String `v-model`; `@change` returns the value. `#prefix` receives value and selected.     |

```html
<div id="app">
  <mar-checkbox v-model="all">All</mar-checkbox>
  <mar-checkbox-group v-model="days" aria-label="Days"
    ><mar-checkbox value="mon">Monday</mar-checkbox></mar-checkbox-group
  >
  <mar-radio-group v-model="size" aria-label="Size"
    ><mar-radio value="s">Small</mar-radio><mar-radio value="l">Large</mar-radio></mar-radio-group
  >
  <mar-radio-group v-model="unit" aria-label="Unit"
    ><mar-radio-button value="mm">mm</mar-radio-button
    ><mar-radio-button value="cm">cm</mar-radio-button></mar-radio-group
  >
  <label for="sync">Sync</label><mar-switch id="sync" v-model="sync"></mar-switch>
  <mar-check-tag v-model:checked="mine">Mine</mar-check-tag>
  <mar-segmented
    v-model="view"
    label="View"
    :options="[{value:'week',label:'Week'},{value:'day',label:'Day'}]"
  ></mar-segmented>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return {
        all: ref(false),
        days: ref([]),
        size: ref('s'),
        unit: ref('cm'),
        sync: ref(false),
        mine: ref(true),
        view: ref('day')
      };
    }
  }).mount('#app');
</script>
```

### Dates and times

| Control         | Common props and types                                    | Use, binding and constraints                                                                                                    |
| --------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `MarDatePicker` | `type: date/datetime/datetimerange`, `clearable: boolean` | Pick a date or interval. `v-model` and `@change` take `Date`, `[Date, Date]` for a range, or `null`. Convert ISO strings first. |
| `MarTimePicker` | `format/value-format: HH:mm`, `clearable: boolean`        | Pick a time. `v-model` and `@change` use an `HH:mm` string or `null`, not Date.                                                 |
| `MarTimeSelect` | `start/end/step: string`, `clearable: boolean`            | Fixed time slots. Express the step in `HH:mm` too. `v-model` and `@change` use strings or `undefined`.                          |

```html
<div id="app">
  <label for="date">Date</label
  ><mar-date-picker id="date" type="date" v-model="date"></mar-date-picker>
  <label for="time">Time</label><mar-time-picker id="time" v-model="time"></mar-time-picker>
  <span id="slot-label">Slot</span
  ><mar-time-select
    aria-labelledby="slot-label"
    v-model="slotTime"
    start="08:00"
    end="12:00"
    step="00:15"
  ></mar-time-select>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return { date: ref(null), time: ref('10:30'), slotTime: ref('09:15') };
    }
  }).mount('#app');
</script>
```

## Tables and data {#data}

### Tables and paging

| Control          | Common props and types                                                             | Use, binding and constraints                                                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarTable`       | `data: object[]`, `row-key: string/function`, `max-height: number/string`          | Declare columns in the default slot. Use `#empty` for no rows; provide `#loading` only while loading. `@row-click(row,column,event)`; `@sort-change` receives `{column,prop,order}`. Keep row keys stable and unique. |
| `MarTableColumn` | `prop/label: string`, `width/min-width: number/string`, `sortable: boolean/custom` | Declare inside the table. `#default` receives `{ row, column, $index }`; `#header` replaces the heading. Handle custom sorting in the parent.                                                                         |
| `MarPagination`  | `total/page-size/current-page: number`, `disabled: boolean`                        | Bind `v-model:current-page` starting at 1. `@current-change(page)` signals navigation. Slice or fetch rows yourself.                                                                                                  |

```html
<div id="app">
  <mar-table :data="rows.slice(page-1,page)" row-key="id">
    <mar-table-column prop="name" label="Name"></mar-table-column>
    <mar-table-column label="Units"
      ><template #default="{ row }">{{ row.units }}</template></mar-table-column
    >
  </mar-table>
  <mar-pagination v-model:current-page="page" :total="rows.length" :page-size="1"></mar-pagination>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return {
        page: ref(1),
        rows: [
          { id: 1, name: 'Tea', units: 2 },
          { id: 2, name: 'Coffee', units: 4 }
        ]
      };
    }
  }).mount('#app');
</script>
```

### Details and status

| Control               | Common props and types                                                | Use, binding and constraints                                                                      |
| --------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `MarDescriptions`     | `column: number`, `border: boolean`                                   | Group detail items in the default slot. Use one column for narrow widgets.                        |
| `MarDescriptionsItem` | `label: string`                                                       | Nest inside descriptions. Supply the value in the default slot and optionally override `#label`.  |
| `MarTag`              | `type: primary/success/info/warning/danger`, `compact: boolean`       | State text goes in the default slot. Do not rely on color. For selection use a check tag instead. |
| `MarProgress`         | `percentage/stroke-width: number`, `show-text/indeterminate: boolean` | Use a number from 0 to 100 without a percent sign. Use indeterminate when progress is unknown.    |
| `MarEmpty`            | `description: string`                                                 | Describe an empty collection. Put actions beside it, not in a slot.                               |

```html
<div id="app">
  <mar-descriptions :column="1" border>
    <mar-descriptions-item label="State"
      ><mar-tag type="success">Active</mar-tag></mar-descriptions-item
    >
    <mar-descriptions-item label="Progress"
      ><mar-progress :percentage="65"></mar-progress
    ></mar-descriptions-item>
  </mar-descriptions>
  <mar-empty description="No comments yet"></mar-empty>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return {};
    }
  }).mount('#app');
</script>
```

## Dialogs and feedback {#feedback}

### Dialogs and popups

| Control      | Common props and types                                         | Use, binding and constraints                                                                                                                                                                  |
| ------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarDialog`  | `title: string`, `width: string/number`, `doing: boolean`      | Boolean `v-model` controls visibility. Default body with `#header` and `#footer`. Distinguish `@opened`, `@close` and `@closed` after exit. Use doing during submission to prevent dismissal. |
| `MarPopover` | `trigger: click` / `['hover','focus']`, `width: number/string` | Put a trigger in `#reference` and the content in the default slot. Optionally control with boolean `v-model:visible`; `@after-leave` fires after exit.                                        |
| `MarTooltip` | `anchor: HTMLElement or undefined`, `placement: string`        | Passive hint. Supply text in the default slot and set the anchor on hover or focus. Clear it on exit. Do not wrap the trigger. Keep essential instructions visible.                           |

```html
<div id="app">
  <mar-button @click="open=true">Edit</mar-button>
  <mar-dialog v-model="open" title="Details"
    >Preview only
    <template #footer><mar-button @click="open=false">Close</mar-button></template>
  </mar-dialog>
  <mar-popover trigger="click"
    ><template #reference><mar-button>Help</mar-button></template
    >Choose a row.</mar-popover
  >
  <button
    @focus="anchor=$event.currentTarget"
    @blur="anchor=undefined"
    @mouseenter="anchor=$event.currentTarget"
    @mouseleave="anchor=undefined"
    @keydown.esc="anchor=undefined"
  >
    Hint
  </button>
  <mar-tooltip :anchor="anchor">Keyboard shortcut: E</mar-tooltip>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return { open: ref(false), anchor: ref() };
    }
  }).mount('#app');
</script>
```

### Action results

| Control      | Common props and types                                                               | Use, binding and constraints                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarAlert`   | `title/description: string`, `type: success/warning/info/error`, `closable: boolean` | Inline notice. Override title with `#title` and description with the default slot. `@close` signals dismissal.                                       |
| `MarMessage` | `message: string`, `type: success/info/warning/error`, `duration: number`            | Transient component; duration in milliseconds. Remove on `@close`. It is not a function. For a simple notice use `mar.app.ui.toast({message:'OK'})`. |
| `MarResult`  | `title/sub-title: string`, `icon: success/error/info/warning`                        | Show an outcome for the whole region. Replace the symbol via `#icon` and put actions outside.                                                        |

```html
<div id="app">
  <mar-alert type="info" title="Draft" description="Only you can see this example."></mar-alert>
  <mar-button @click="notice=true">Check</mar-button>
  <mar-message
    v-if="notice"
    type="success"
    message="Checked"
    :duration="2500"
    @close="notice=false"
  ></mar-message>
  <mar-result icon="success" title="Ready" sub-title="Review before publishing"></mar-result>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return { notice: ref(false) };
    }
  }).mount('#app');
</script>
```

### Waiting and retrying

| Control            | Common props and types                     | Use, binding and constraints                                                                              |
| ------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `MarBusyIndicator` | —                                          | Inline spinner with no props or slots. It is hidden from screen readers; include status text.             |
| `MarLoadingPanel`  | `loading: boolean`, `variant: page/region` | Keep existing content in the default slot. Give the panel space; do not also apply the loading directive. |
| `MarRegionStatus`  | `placement: top/center`                    | Position feedback in the default slot. Supply the status role, retry action and request state yourself.   |
| `v-mar-loading`    | `boolean`, `:page` / `:region`             | Toggle a mask on a native element while reading. It does not start a request or disable writes.           |

```html
<div id="app">
  <mar-button @click="busy=!busy">Toggle loading</mar-button>
  <mar-region-status placement="top"
    ><span role="status"
      ><mar-busy-indicator v-if="busy"></mar-busy-indicator>{{ busy ? 'Reading' : 'Ready' }}</span
    ></mar-region-status
  >
  <mar-loading-panel variant="region" :loading="busy"><p>Orders</p></mar-loading-panel>
  <section v-mar-loading:region="busy" style="min-height:5rem">Summary</section>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return { busy: ref(false) };
    }
  }).mount('#app');
</script>
```

## Layout and navigation {#layout}

### Tabs and scrolling

| Control        | Common props and types                                                           | Use, binding and constraints                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarTabs`      | `label: string`, `activation-mode: manual/automatic`                             | Bind the active name with `v-model` and put panels in the default slot. `@tab-change` emits the name. Strip mode also requires tabs and id-prefix. |
| `MarTabPane`   | `name: string/number`, `label: string`, `description: string`                    | Panel content goes in the default slot. Use a unique name matching the model type.                                                                 |
| `MarScrollbar` | `max-height: number/string`, `always: boolean`                                   | Constrain height so content in the default slot can scroll independently.                                                                          |
| `MarDivider`   | —                                                                                | Horizontal separator with no props or slots. Use a heading for titles.                                                                             |
| `MarLink`      | `href: string`, `type: default/primary`, `underline: boolean/always/hover/never` | Describe the destination in the default slot. Use fragments within the page; use buttons for actions.                                              |
| `MarIcon`      | `name: string`, `size: number/string`, `animated: boolean`                       | Use a built-in name such as `calendar` or `play`. Include text and never pass SVG markup.                                                          |

```html
<div id="app">
  <mar-tabs v-model="tab" label="Report">
    <mar-tab-pane name="day" label="Day"><mar-icon name="calendar"></mar-icon> Today</mar-tab-pane>
    <mar-tab-pane name="log" label="Log"
      ><mar-scrollbar :max-height="100"
        ><p v-for="n in 12" :key="n">Row {{ n }}</p></mar-scrollbar
      ></mar-tab-pane
    >
  </mar-tabs>
  <mar-divider></mar-divider>
  <mar-link href="#notes">Jump to notes</mar-link>
  <p id="notes">Notes</p>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return { tab: ref('day') };
    }
  }).mount('#app');
</script>
```

### Menus and panel width

| Control                | Common props and types                                                                             | Use, binding and constraints                                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarDropdown`          | `trigger: click/contextmenu`, `disabled: boolean`                                                  | Use a button in the default slot and a menu in `#dropdown`. `@command` receives the choice; `@visible-change` receives a boolean. Keep a tap target on touch devices. |
| `MarDropdownMenu`      | —                                                                                                  | Place in the dropdown slot, with items in the default slot. The parent dropdown receives commands.                                                                    |
| `MarDropdownItem`      | `command: string/number/object`, `disabled/divided/danger: boolean`                                | Name the action in the default slot. Optional `@click` must not duplicate a parent command.                                                                           |
| `MarPanelResizeHandle` | `target: HTMLElement or undefined`, `label: string`, `min/max/width: number`, `direction: 1 or -1` | Pass the panel element, not a selector. Apply pixels from `@resize(width)` to the panel. Use 1 for the right edge or -1 for the left.                                 |

```html
<div id="app">
  <mar-dropdown trigger="click" @command="choice=$event">
    <mar-button>Actions</mar-button>
    <template #dropdown
      ><mar-dropdown-menu
        ><mar-dropdown-item command="copy">Copy</mar-dropdown-item></mar-dropdown-menu
      ></template
    > </mar-dropdown
  ><output>{{ choice }}</output>
  <div style="display:flex;height:6rem">
    <aside ref="panel" :style="{width:width+'px'}">{{ width }} px</aside>
    <mar-panel-resize-handle
      :target="panel"
      label="Panel width"
      :min="80"
      :max="240"
      :direction="1"
      :width="width"
      @resize="width=$event"
    ></mar-panel-resize-handle>
  </div>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      return { choice: ref(''), panel: ref(), width: ref(140) };
    }
  }).mount('#app');
</script>
```

## Theme and custom colors {#theme}

Follow the workbench by default. A chart or brand panel can override a few colors; games, canvases and branded pages can use an independent palette. `themeColor` and `backgroundColor` in `app.json` affect installation appearance, not page CSS.

When you ask the Agent to build an app in a workbench chat, it can use the colors at the time you sent the message. For a fixed palette, specify the colors you want. A later theme change updates theme-aware CSS, not that snapshot.

### What the workbench supplies

No Vue import is needed on SDK-enabled pages. The workbench sends resolved values. The SDK sets these properties, `data-theme` and `color-scheme` on the app’s `html` element before dispatching `mar:themechange` on `window`. Supply your own styles in static mode (`apiRevision: null`).

| Property               | Use                                             |
| ---------------------- | ----------------------------------------------- |
| `--mar-bg`             | Page background                                 |
| `--mar-surface`        | Panel surface                                   |
| `--mar-text`           | Body text                                       |
| `--mar-muted`          | Secondary text                                  |
| `--mar-border`         | Borders                                         |
| `--mar-accent`         | Accent                                          |
| `--mar-on-accent`      | Candidate foreground on accent; verify contrast |
| `--mar-focus`          | Focus ring                                      |
| `--mar-danger`         | Destructive action text                         |
| `--mar-fill-row-hover` | Hovered row                                     |
| `--mar-fill-selection` | Selection fill                                  |
| `--mar-font`           | Font family                                     |
| `--mar-radius`         | Surface radius                                  |

```css
body {
  margin: 0;
  font-family: var(--mar-font, sans-serif);
  background: var(--mar-bg, Canvas);
  color: var(--mar-text, CanvasText);
}
.card {
  background: var(--mar-surface);
  border: 1px solid var(--mar-border);
  border-radius: var(--mar-radius);
}
:focus-visible {
  outline: 2px solid var(--mar-focus, Highlight);
  outline-offset: 3px;
}
```

### Customize MAR UI controls

Use the **component** variables on a wrapper, not just the page accent. For example, the primary button uses separate background, foreground, border, hover and active colors. Fields inside a form use the form border tokens. The example below changes only the order panel. Add an item, hover over a row and tab through the controls to check contrast.

Prefix each name with `--mar-ui-`, for example `--mar-ui-primary-button-bg`. Omitted colors continue to follow the workbench. If `control-intent-fg` has no fixed value, the button uses its own tone. For popups mounted under `body`, apply variables to `body` or to the popup itself, not just its trigger.

| Area                     | Color names after the prefix                                                                                                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Buttons and focus        | `control-focus`, `control-intent-fg`, `control-intent-fill-base`, `control-primary-active`, `control-primary-bg`, `control-primary-fg`, `control-primary-hover`, `primary-button-active`, `primary-button-bg`, `primary-button-border`, `primary-button-fg`, `primary-button-hover`     |
| Fields                   | `form-border`, `form-border-focus`, `form-border-hover`, `input-border`, `input-border-focus`, `input-border-hover`                                                                                                                                                                     |
| Tables and selection     | `action-hover-overlay`, `fill-row-hover`, `fill-selection`, `fill-soft`, `fill-subtle`, `scrollbar-thumb`, `table-bg`, `table-header-bg`, `table-row-hover-bg`                                                                                                                          |
| Panels, borders and text | `bg-panel`, `bg-subtle`, `border-default`, `border-medium`, `border-subtle`, `text-disabled`, `text-muted`, `text-primary`, `text-secondary`                                                                                                                                            |
| Links                    | `control-link-hover`, `control-link-text`, `link-hover-text-color`, `link-text-color`                                                                                                                                                                                                   |
| Feedback                 | `color-danger-bg`, `color-danger-text`, `color-success-bg`, `color-success-text`, `color-warning-bg`, `color-warning-text`, `control-color-danger`, `control-color-warning`, `loading-mask`, `message-error-color`, `message-success-color`, `message-surface`, `message-warning-color` |
| Popups                   | `dialog-scrim`, `dialog-surface`, `overlay-border`, `overlay-row-hover`, `overlay-surface`                                                                                                                                                                                              |

```html
<style>
  .orders {
    --mar-ui-primary-button-bg: #135e53;
    --mar-ui-primary-button-fg: #fff;
    --mar-ui-primary-button-border: #124e46;
    --mar-ui-primary-button-hover: #104e45;
    --mar-ui-primary-button-active: #093c35;
    --mar-ui-input-border-focus: #147064;
    --mar-ui-form-border-focus: #147064;
    --mar-ui-table-bg: #fff;
    --mar-ui-table-header-bg: #d9f4ec;
    --mar-ui-table-row-hover-bg: #edfaf6;
    --mar-ui-text-primary: #142f29;
    --mar-ui-text-secondary: #32594e;
    --mar-ui-bg-panel: #fff;
    background: var(--mar-ui-bg-panel);
    color: var(--mar-ui-text-primary);
    padding: 1rem;
  }
</style>
<div id="app" class="orders">
  <mar-form :model="item">
    <mar-form-item label="Item" prop="name"
      ><mar-input v-model="item.name"></mar-input
    ></mar-form-item>
    <mar-button type="primary" @click="add">Add</mar-button>
  </mar-form>
  <mar-table :data="rows"><mar-table-column prop="name" label="Item"></mar-table-column></mar-table>
</div>
<script type="module">
  import { createApp, ref } from 'mar:ui';
  createApp({
    setup() {
      const item = ref({ name: '' }),
        rows = ref([{ name: 'Tea' }]);
      function add() {
        const name = item.value.name.trim();
        if (name) {
          rows.value.push({ name });
          item.value.name = '';
        }
      }
      return { item, rows, add };
    }
  }).mount('#app');
</script>
```

### Read the current palette

`(await mar.app.context.get()).theme` returns only `light` or `dark`. Colors can change within a mode. CSS updates automatically. For a canvas, chart or inspection, read the app document initially and on changes.

```js
function refresh() {
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue('--mar-accent').trim();
  if (accent)
    document.querySelectorAll('canvas').forEach((canvas) => {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = accent;
        ctx.fillRect(0, 0, 40, 12);
      }
    });
}
window.addEventListener('mar:themechange', refresh);
refresh();
```

### Brand accents or independent colors

Define your own properties on a container. Normal sections follow the workbench, `.brand` changes only the accent, and `.studio` stays dark. Do not overwrite the root properties: the next theme update can reset them.

```css
.app {
  --ink: var(--mar-text, CanvasText);
  --paper: var(--mar-bg, Canvas);
  --action: var(--mar-accent, Highlight);
  --label: var(--mar-on-accent, HighlightText);
  background: var(--paper);
  color: var(--ink);
  min-height: 100dvh;
}
.app.brand {
  --action: #6630ac;
  --label: white;
}
.app.studio {
  color-scheme: only dark;
  --ink: #f8fafc;
  --paper: #14141d;
  --action: #f9bb74;
  --label: #21160b;
}
.app .action {
  background: var(--action);
  color: var(--label);
}
.app.studio :focus-visible {
  outline: 2px solid #f9bb74;
}
```

For example, set `class="app studio"` on `body` and `class="action"` on a native button. `color-scheme` affects native controls, not all MAR UI styles. For a fully independent palette, override the documented component colors as well. Check dialogs, hover, focus, disabled and error states. Check both modes and aim for at least 4.5:1 contrast for body text.
