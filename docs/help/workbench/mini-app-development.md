---
title: 开发小程序
lastUpdated: 2026-12-23
---

# 开发小程序

## 从 HTML 开始 {#start}

编辑器需要类型提示时，从当前站点下载 `/mini-app-sdk.d.ts` 并加入项目。声明只供编辑器使用，不需要在页面中加载。

把 `index.html` 放在 ZIP 根目录，使用相对路径，无需构建或下载外部 SDK。页面在隔离环境中运行，不要依赖账号 Cookie、上层页面 DOM 或浏览器原生存储。只[导入和预览](mini-apps.md)可信代码，预览能改动真实数据并调用关联对话。

在入口旁放置 `app.json` 声明名称、参数和可选小窗。把引用的文件一起打包，`icon` 可指向 SVG 或 PNG。建议使用直角正方形原图，不要预先裁圆角。工作台会按展示位置应用圆角。两种形态共用页面时，把小窗入口设为 `index.html`，读取 `(await mar.app.context.get()).surface` 区分 `widget` 和 `standalone`。

双语应用把英文 `name`、`shortName` 和 `description` 写在顶层，在 `locales` 中填写翻译。工作台按当前语言显示，缺少的字段逐项回退到 `en-US`，再使用顶层值。

```json
{
  "name": "Brief",
  "locales": { "zh-CN": { "name": "简报" } },
  "apiRevision": 1,
  "widget": { "entry": "index.html", "width": 464, "height": 320 },
  "settings": { "region": { "type": "string", "default": "North" } }
}
```

## 控件和主题 {#ui}

纯 HTML 页面可直接调用 `mar.app`。使用 Vue 时，在模块脚本中从 `mar:ui` 导入，`createApp` 会注册控件。外部文本只作为值绑定，不要拼接成模板。

```html
<div id="app">
  <mar-input v-model="title"></mar-input>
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

## 记录与草稿 {#store}

每条可独立编辑的记录使用单独的键。写入前先读，键不存在也要使用读到的修订号。冲突时重新读取并合并，不要用新修订号强行覆盖别人的编辑。响应丢失时先读回确认结果。

```js
const { store, local } = mar.app;
const current = await store.get('reports/1');
if (!current.exists) {
  await store.set('reports/1', { title: 'Brief' }, { ifRevision: current.revision });
}
const page = await store.list('reports/', { limit: 20, includeValues: true });
```

使用 `cursor: page.nextCursor` 和相同查询条件继续翻页，直到游标为空。`store.watch('reports/', refresh)` 返回取消订阅函数，收到 `resync` 后重新读取。每次输入都用 `local.set('draft/editor', value)` 暂存，在同一标签页通过 `local.get` 恢复。仅清除与已确认保存版本一致的草稿。本机暂存不等于同步，暂存失败时保留页面并复制未保存内容。

## 参数和对话 {#chat}

需要向对话发送请求或读取回执时，在 `app.json` 顶层声明 `"chat": true`，再到「配置」中关联对话。已有应用也需要补充声明并重新发布。省略该字段或设为 `false` 时不能使用对话。纯静态页面（`"apiRevision": null`）不能启用此功能。

用 `await mar.app.config.get('region')` 读取参数。密钥字段声明为 `type: 'secret'`，不要把实值放进源码、ZIP、网址或日志。分享访客可读取应用能读取的密钥。调用对话可能产生费用或触发外部操作，应在用户明确操作后发送。

用 `crypto.randomUUID()` 生成唯一的 `requestId`，结果确认前保留该标识。先用 `mar.app.agent.subscribe(receive)` 订阅，再调用 `mar.app.agent.send({requestId, text, callback:true})`，按标识匹配回执。接纳不等于完成。重连、收到 `resync` 或响应丢失时，用 `mar.app.agent.get(requestId)` 补查。暂时查不到记录或查询中断时，SDK 会短暂重试。仍不确定时保留原 ID，稍后再查，不要为取回回执重复执行。任务结束或关闭页面时取消订阅。
