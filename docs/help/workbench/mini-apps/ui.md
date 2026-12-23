---
title: MAR UI 控件目录
lastUpdated: 2026-12-23
---

# MAR UI 控件目录

标准表单、筛选器、表格、仪表盘和弹窗可优先使用内置 Vue 与 MAR UI，无需安装、构建或外网。专用画布、游戏和自定义布局也可用原生 HTML 和 CSS。

先选任务，再看对应的属性、事件和完整示例。不要套用其他组件库的 API。

- [表单与输入](#forms): `MarForm`, `MarFormItem`, `MarInput`, `MarInputNumber`, `MarButton`, `MarSelect`, `MarOptionGroup`, `MarOption`, `MarCascader`, `MarCheckbox`, `MarCheckboxGroup`, `MarRadioGroup`, `MarRadio`, `MarRadioButton`, `MarSwitch`, `MarCheckTag`, `MarSegmented`, `MarDatePicker`, `MarTimePicker`, `MarTimeSelect`
- [表格与数据展示](#data): `MarTable`, `MarTableColumn`, `MarPagination`, `MarDescriptions`, `MarDescriptionsItem`, `MarTag`, `MarProgress`, `MarEmpty`
- [弹窗与交互反馈](#feedback): `MarDialog`, `MarPopover`, `MarTooltip`, `MarAlert`, `MarMessage`, `MarResult`, `MarBusyIndicator`, `MarLoadingPanel`, `MarRegionStatus`, `v-mar-loading`
- [布局与导航](#layout): `MarTabs`, `MarTabPane`, `MarScrollbar`, `MarDivider`, `MarLink`, `MarIcon`, `MarDropdown`, `MarDropdownMenu`, `MarDropdownItem`, `MarPanelResizeHandle`
- [跟随主题或自定义配色](#theme)

## 写法

每段 HTML 可单独保存为 `index.html` 在小程序中预览。未注明的控件无需绑定模型。

HTML 模板使用短横线命名并写出结束标签，如 `MarInputNumber` 写为 `<mar-input-number></mar-input-number>`。用 `:` 传入数字、布尔值或对象，用 `@` 监听事件，用 `#` 指定插槽。小程序不依赖原生表单提交，用按钮的 `@click`。

纯 HTML 页面可直接调用 `mar.app`。使用 Vue 时，在模块脚本中从 `mar:ui` 导入，`createApp` 会注册控件。外部文本只作为值绑定，不要拼接成模板。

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

使用 `--mar-bg`、`--mar-text` 和 `--mar-accent`，在 `mar:themechange` 事件中重绘图表。通过 `mar.app.context.get()` 读取 `theme`、`locale` 和 `mode`。用 `mar.app.open({path:'#/reports/1'})` 定位当前应用内的记录；片段中不要带凭据或命令。启动时和收到 `hashchange` 时读取 `location.hash`。导航不代表保存成功。

## 表单与输入 {#forms}

### 填写和校验

| 控件             | 常用属性与类型                                                                                                  | 用途、绑定与限制                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarForm`        | `model: object`, `rules: Record<string, rule or rule[]>`, `disabled: boolean`, `label-position: top/left/right` | 表单容器，不用 v-model。默认槽放字段；`@validate(prop, valid, message)` 逐字段报告结果。`await form.validate()` 失败会拒绝，先处理错误再保存。 |
| `MarFormItem`    | `label: string`, `prop: string or string[]`, `for: string`, `required: boolean`                                 | 把默认槽的控件关联到字段；`#label` 自定义标签。`prop` 对应 model 中的路径，校验规则写在表单上。                                                |
| `MarInput`       | `type: text/password/email/number/textarea`, `clearable: boolean`, `rows: number`, `maxlength: number`          | 短文本或多行输入。`v-model` 输出字符串，即使 type 为 number。`@input`、`@change`、`@clear`；`#prefix`、`#suffix` 放辅助内容。                  |
| `MarInputNumber` | `min/max/step: number`, `step-strictly: boolean`, `controls: boolean`                                           | 数量输入。`v-model` 为数字，清空为 `null`。`@change(next, previous)`；`#increase-icon` 和 `#decrease-icon` 替换步进图标。                      |
| `MarButton`      | `type: default/primary/danger/warning`, `loading/disabled: boolean`, `native-type: button/submit`               | 默认槽写动作，`@click` 执行。小程序用默认 button，不依赖提交事件；等待时设 loading。                                                           |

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

### 选择列表与层级

| 控件             | 常用属性与类型                                                                                        | 用途、绑定与限制                                                                                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarSelect`      | `multiple/filterable/clearable: boolean`, `options: {value,label}[]`                                  | 下拉选择。单选 `v-model` 为字符串、数字或布尔值，清空为 `undefined`；多选用数组。默认槽放选项或传 options。`@change`、`@clear`；远程模式由调用者响应 `@search` 更新选项。 |
| `MarOptionGroup` | `label: string`                                                                                       | 在选择器中分组，默认槽只能放选项，值由父选择器管理。                                                                                                                      |
| `MarOption`      | `value: string/number/boolean`, `label: string/number`, `disabled: boolean`                           | 每项的值要唯一且与模型同类型。默认槽可自定义显示，不单独绑定。                                                                                                            |
| `MarCascader`    | `options: {value,label,children?}[]`, `props: {checkStrictly?,emitPath?:false}`, `clearable: boolean` | 层级选择。`v-model` 和 `@change` 返回单个字符串或数字，不是路径数组；清空为 `undefined`。                                                                                 |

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

### 开关与互斥选项

| 控件               | 常用属性与类型                                                     | 用途、绑定与限制                                                                              |
| ------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `MarCheckbox`      | `disabled: boolean`, `value: string/number/boolean`                | 独立勾选用布尔 `v-model` 和 `@change`；在组内只传 value。默认槽写标签。                       |
| `MarCheckboxGroup` | `disabled: boolean`                                                | 多选；`v-model` 是选中值数组，`@change` 返回新数组。默认槽放复选框。                          |
| `MarRadioGroup`    | `disabled: boolean`                                                | 互斥选择。`v-model` 绑定单个选项值，`@change` 返回新值；默认槽放单选项。                      |
| `MarRadio`         | `value: string/number/boolean`, `disabled: boolean`                | 普通单选项。放在单选组中，用默认槽命名，模型绑定在组上。                                      |
| `MarRadioButton`   | `value: string/number/boolean`, `disabled: boolean`                | 按钮式单选项，仍依赖父组，默认槽为标签。                                                      |
| `MarSwitch`        | `loading/disabled: boolean`, `id: string`                          | 立即切换布尔 `v-model`，`@change` 返回布尔值。另加可见标签；不是字符串状态。                  |
| `MarCheckTag`      | `checked/flat: boolean`                                            | 可切换的筛选标签。用 `v-model:checked` 而非普通 v-model；`@change` 返回布尔值。默认槽写标签。 |
| `MarSegmented`     | `options: {value:string,label:string}[]`, `block/compact: boolean` | 少量互斥模式。`v-model` 为字符串，`@change` 返回新值；`#prefix` 接收 value 和 selected。      |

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

### 日期与时间

| 控件            | 常用属性与类型                                            | 用途、绑定与限制                                                                                           |
| --------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `MarDatePicker` | `type: date/datetime/datetimerange`, `clearable: boolean` | 日期或时间范围。`v-model` 与 `@change` 用 `Date`、`[Date, Date]`（范围）或 `null`。不要直接传 ISO 字符串。 |
| `MarTimePicker` | `format/value-format: HH:mm`, `clearable: boolean`        | 选择时分。`v-model` 与 `@change` 使用 `HH:mm` 字符串或 `null`，不是 Date。                                 |
| `MarTimeSelect` | `start/end/step: string`, `clearable: boolean`            | 固定时间段。步长也用 `HH:mm`。`v-model` 和 `@change` 为字符串或 `undefined`。                              |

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

## 表格与数据展示 {#data}

### 表格与分页

| 控件             | 常用属性与类型                                                                     | 用途、绑定与限制                                                                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MarTable`       | `data: object[]`, `row-key: string/function`, `max-height: number/string`          | 默认槽声明列，`#empty` 显示空态，`#loading` 只在加载时提供。`@row-click(row,column,event)`；`@sort-change` 返回 `{column,prop,order}`。行键应稳定唯一。 |
| `MarTableColumn` | `prop/label: string`, `width/min-width: number/string`, `sortable: boolean/custom` | 必须放在表格中。`#default` 接收 `{ row, column, $index }`，`#header` 替换表头。自定义排序要自行更新数据。                                               |
| `MarPagination`  | `total/page-size/current-page: number`, `disabled: boolean`                        | 绑定 `v-model:current-page`，从 1 开始。`@current-change(page)`；由应用切片或查询下一页。                                                               |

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

### 详情与状态

| 控件                  | 常用属性与类型                                                        | 用途、绑定与限制                                                 |
| --------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `MarDescriptions`     | `column: number`, `border: boolean`                                   | 用默认槽组合详情项；小窗可设单列。                               |
| `MarDescriptionsItem` | `label: string`                                                       | 放入详情容器。默认槽为值，`#label` 替换标签。                    |
| `MarTag`              | `type: primary/success/info/warning/danger`, `compact: boolean`       | 默认槽写状态，不能只靠颜色。需要切换时用可勾选标签。             |
| `MarProgress`         | `percentage/stroke-width: number`, `show-text/indeterminate: boolean` | 进度用 0 到 100 的数字，不带百分号。进度未知时用 indeterminate。 |
| `MarEmpty`            | `description: string`                                                 | 没有记录时说明原因。操作按钮放在旁边，不使用插槽。               |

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

## 弹窗与交互反馈 {#feedback}

### 对话框与浮层

| 控件         | 常用属性与类型                                                 | 用途、绑定与限制                                                                                                                                             |
| ------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MarDialog`  | `title: string`, `width: string/number`, `doing: boolean`      | 用布尔 `v-model` 控制打开，默认槽为正文，`#header`、`#footer` 自定义头尾。`@opened`、`@close`、`@closed` 区分打开、关闭与退场完成；提交中用 doing 阻止误关。 |
| `MarPopover` | `trigger: click` / `['hover','focus']`, `width: number/string` | `#reference` 放触发器，默认槽为内容。可用 `v-model:visible` 控制布尔状态，`@after-leave` 在退场后触发。                                                      |
| `MarTooltip` | `anchor: HTMLElement or undefined`, `placement: string`        | 被动提示。默认槽放说明，调用者在悬停、聚焦时提供锚点，离开时清空。不要把触发器包在里面；必要说明应常显。                                                     |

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

### 操作结果

| 控件         | 常用属性与类型                                                                       | 用途、绑定与限制                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `MarAlert`   | `title/description: string`, `type: success/warning/info/error`, `closable: boolean` | 局部提醒。`#title` 和默认槽替换标题和说明，`@close` 通知关闭。                                                         |
| `MarMessage` | `message: string`, `type: success/info/warning/error`, `duration: number`            | 短暂消息组件，时长为毫秒。`@close` 后移除组件。它不是可调用的函数；简单提示也可用 `mar.app.ui.toast({message:'OK'})`。 |
| `MarResult`  | `title/sub-title: string`, `icon: success/error/info/warning`                        | 整块结果说明，`#icon` 替换图标，后续按钮放在外面。                                                                     |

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

### 等待和重试

| 控件               | 常用属性与类型                             | 用途、绑定与限制                                                       |
| ------------------ | ------------------------------------------ | ---------------------------------------------------------------------- |
| `MarBusyIndicator` | —                                          | 行内旋转标记，无属性或插槽。它对读屏隐藏，另加状态文字。               |
| `MarLoadingPanel`  | `loading: boolean`, `variant: page/region` | 默认槽为已有内容，加载时保留布局。用有尺寸的容器，不要重复加加载指令。 |
| `MarRegionStatus`  | `placement: top/center`                    | 为默认槽中的反馈定位。状态语义、重试操作与请求由应用管理。             |
| `v-mar-loading`    | `boolean`, `:page` / `:region`             | 在普通元素上显示遮罩，按读取状态切换；不负责发起请求或禁用写操作。     |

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

## 布局与导航 {#layout}

### 页签与滚动

| 控件           | 常用属性与类型                                                                   | 用途、绑定与限制                                                                                                 |
| -------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `MarTabs`      | `label: string`, `activation-mode: manual/automatic`                             | 用 `v-model` 绑定选中名称，默认槽放面板。`@tab-change` 返回名称。仅做标签栏的 strip 模式还需 tabs 和 id-prefix。 |
| `MarTabPane`   | `name: string/number`, `label: string`, `description: string`                    | 默认槽放面板内容。名称唯一，与父组件模型类型一致。                                                               |
| `MarScrollbar` | `max-height: number/string`, `always: boolean`                                   | 默认槽放滚动内容。要限制高度才能形成内部滚动区。                                                                 |
| `MarDivider`   | —                                                                                | 无属性和插槽的水平分隔线，不用于标题。                                                                           |
| `MarLink`      | `href: string`, `type: default/primary`, `underline: boolean/always/hover/never` | 默认槽写链接目的。用片段定位当前页面，操作用按钮。                                                               |
| `MarIcon`      | `name: string`, `size: number/string`, `animated: boolean`                       | 使用内置图标名，如 `calendar`、`play`。图标旁加文字，不要传入 SVG 源码。                                         |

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

### 命令菜单与面板宽度

| 控件                   | 常用属性与类型                                                                                     | 用途、绑定与限制                                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `MarDropdown`          | `trigger: click/contextmenu`, `disabled: boolean`                                                  | 默认槽放触发按钮，`#dropdown` 放菜单。`@command` 处理选项值，`@visible-change` 返回布尔值。触屏保留点击入口。 |
| `MarDropdownMenu`      | —                                                                                                  | 只在菜单插槽中使用，默认槽放菜单项，命令由外层下拉控件接收。                                                  |
| `MarDropdownItem`      | `command: string/number/object`, `disabled/divided/danger: boolean`                                | 默认槽写动作。可监听 `@click`，不要再与父级命令重复执行。                                                     |
| `MarPanelResizeHandle` | `target: HTMLElement or undefined`, `label: string`, `min/max/width: number`, `direction: 1 or -1` | 传入实际面板元素，不是选择器。用 `@resize(width)` 写回像素宽度；右边缘用 1，左边缘用 -1。                     |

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

## 跟随主题或自定义配色 {#theme}

默认跟随工作台。图表或品牌区域可只替换局部颜色；游戏、画布或独立品牌页可以完全自定。`app.json` 的 `themeColor` 和 `backgroundColor` 用于安装外观，不会替换页面 CSS。

在工作台对话中请 Agent 开发小程序时，它可以参考你发消息时的配色。需要固定配色时，直接说明想用的颜色。之后切换主题会更新跟随主题的样式，不会改变这份快照。

### 工作台提供哪些值

启用 SDK 的页面无需导入 Vue。工作台将解析后的值发给应用，SDK 在应用的 `html` 元素写入以下变量、`data-theme` 和 `color-scheme`，然后在 `window` 触发 `mar:themechange`。纯静态模式（`apiRevision: null`）请自行提供配色。

| 变量                   | 用途                                 |
| ---------------------- | ------------------------------------ |
| `--mar-bg`             | 页面背景                             |
| `--mar-surface`        | 面板背景                             |
| `--mar-text`           | 正文                                 |
| `--mar-muted`          | 次要文字                             |
| `--mar-border`         | 分隔与边框                           |
| `--mar-accent`         | 强调色                               |
| `--mar-on-accent`      | 强调色上的候选前景，使用前检查对比度 |
| `--mar-focus`          | 焦点轮廓                             |
| `--mar-danger`         | 危险操作文字                         |
| `--mar-fill-row-hover` | 悬停行                               |
| `--mar-fill-selection` | 选中背景                             |
| `--mar-font`           | 字体族                               |
| `--mar-radius`         | 面板圆角                             |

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

### 自定义 MAR UI 控件

在容器上覆盖**控件变量**，只改页面强调色不会改变主按钮。主按钮的背景、文字、边框、悬停和按下状态分别配色。表单内的输入框使用表单边框变量。下面的示例只改变订单面板。添加一行，悬停表格行并用 Tab 键切换焦点，检查各状态的对比度。

下表每个名字前都要加 `--mar-ui-`，例如 `--mar-ui-primary-button-bg`。未覆盖的颜色继续跟随工作台。`control-intent-fg` 没有固定值时，按钮按自身语义取色。挂载在 `body` 下的浮层不会继承触发按钮容器的配色，请把变量设在 `body` 或浮层自身。

| 区域             | 去掉前缀后的颜色名                                                                                                                                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 按钮与焦点       | `control-focus`, `control-intent-fg`, `control-intent-fill-base`, `control-primary-active`, `control-primary-bg`, `control-primary-fg`, `control-primary-hover`, `primary-button-active`, `primary-button-bg`, `primary-button-border`, `primary-button-fg`, `primary-button-hover`     |
| 输入框           | `form-border`, `form-border-focus`, `form-border-hover`, `input-border`, `input-border-focus`, `input-border-hover`                                                                                                                                                                     |
| 表格与选中态     | `action-hover-overlay`, `fill-row-hover`, `fill-selection`, `fill-soft`, `fill-subtle`, `scrollbar-thumb`, `table-bg`, `table-header-bg`, `table-row-hover-bg`                                                                                                                          |
| 面板、边框与文字 | `bg-panel`, `bg-subtle`, `border-default`, `border-medium`, `border-subtle`, `text-disabled`, `text-muted`, `text-primary`, `text-secondary`                                                                                                                                            |
| 链接             | `control-link-hover`, `control-link-text`, `link-hover-text-color`, `link-text-color`                                                                                                                                                                                                   |
| 反馈             | `color-danger-bg`, `color-danger-text`, `color-success-bg`, `color-success-text`, `color-warning-bg`, `color-warning-text`, `control-color-danger`, `control-color-warning`, `loading-mask`, `message-error-color`, `message-success-color`, `message-surface`, `message-warning-color` |
| 浮层             | `dialog-scrim`, `dialog-surface`, `overlay-border`, `overlay-row-hover`, `overlay-surface`                                                                                                                                                                                              |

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

### 读取当前颜色

`(await mar.app.context.get()).theme` 只返回 `light` 或 `dark`，相同模式也可能换色。CSS 会自动更新；画布、图表和调试工具要在应用自己的文档中读取，首次执行一次，再监听变化。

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

### 局部品牌色或完全独立

给自己的容器设置变量。普通区域跟随工作台，`.brand` 只改强调色，`.studio` 固定整套深色。不要改写根元素上的工作台变量；下次主题同步可能重设它们。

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

例如在 `body` 使用 `class="app studio"`，普通按钮使用 `class="action"`。`color-scheme` 影响原生控件，不会自动重绘 MAR UI。若整个界面需要独立配色，也要覆盖上表中的控件颜色，并检查弹窗、悬停、焦点、禁用和错误状态。检查深浅两种模式，正文与背景的对比度至少 4.5:1。
