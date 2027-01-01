---
title: 开发 MAR 应用
lastUpdated: 2027-01-01
---

# 开发 MAR 应用

在 `app.json` 里选择独立页 `app`、小窗 `widget` 或直接运行在工作台的[扩展](mini-apps/extension.md)，可任意组合。只有独立页能分享和安装。只声明小窗就没有独立页。未声明这三项的旧 HTML 包仍按独立页打开。另见[主题](mini-apps/theme.md)、[调试](mini-apps/workbench.md)和[运行接口](mini-apps/api.md)。

在 `app.json` 顶层填写语义版本号，例如 `"version": "1.2.0"`。包内所有入口共用同一版本。发布新代码时请更新版本号，方便用户区分。未填写版本号的旧包仍可用。版本号与接口修订号 `apiRevision` 相互独立。

## 从 HTML 开始 {#start}

编辑器需要类型提示时，从当前站点下载 `/mini-app-sdk.d.ts` 并加入项目。声明只供编辑器使用，不需要在页面中加载。

把 `index.html` 放在 ZIP 根目录，使用相对路径，无需构建或下载外部 SDK。页面在隔离环境中运行，不要依赖账号 Cookie、上层页面 DOM 或浏览器原生存储。只[导入和预览](mini-apps.md)可信代码，预览能改动真实数据并调用关联对话。

平台会为每个入口页面注入 `mar.app`。纯 HTML 页面可以不调用 SDK，也不必使用 Vue 或 MAR UI。`app.json` 无需填写 `apiRevision`：新应用由平台记录当前 API 修订号，编辑时沿用原修订号。如果旧包里有 `"apiRevision": null`，请先删除该字段再导入。

在入口旁放置 `app.json` 声明名称、参数和可选小窗。把引用的文件一起打包，`icon` 可指向 SVG 或 PNG。建议使用直角正方形原图，不要预先裁圆角。工作台会按展示位置应用圆角。两种形态共用页面时，把小窗入口设为 `index.html`，读取 `(await mar.app.context.get()).surface` 区分 `widget` 和 `standalone`。

导入时会忽略 `app.json` 中不识别的字段，重新导出的 ZIP 不保留这些字段。如需保留，请保存原始包。已支持的字段取值无效时，仍会拒绝导入。

双语应用把英文 `name`、`shortName` 和 `description` 写在顶层，在 `locales` 中填写翻译。工作台按当前语言显示，缺少的字段逐项回退到 `en-US`，再使用顶层值。

```json
{
  "name": "Brief",
  "locales": { "zh-CN": { "name": "简报" } },
  "app": { "entry": "index.html" },
  "widget": { "entry": "index.html", "width": 464, "height": 320 },
  "settings": {
    "region": {
      "type": "select",
      "label": "Region",
      "options": ["north", "south"],
      "default": "north",
      "optionLabels": { "north": "North", "south": "South" },
      "locales": {
        "zh-CN": { "label": "地区", "optionLabels": { "north": "北方", "south": "南方" } }
      }
    }
  }
}
```

在每个配置字段自己的 `locales` 中翻译 `label` 和 `description`。下拉框用 `optionLabels` 为 `options` 中的值指定显示名。缺失的翻译逐项回退到 `en-US`，再用字段原文。选项没有显示名时显示原值。请确保每种语言回退后，同一字段的选项不会重名，否则无法导入。不要翻译 `options` 和 `default`：选择「北方」或「North」保存的都是 `north`。

## 界面与配色 {#ui}

- **小窗（Widget）**：优先使用 MAR UI 标准控件，默认跟随工作台主题配色。
- **独立页（Standalone）**：以用户意图为先，按需使用 MAR UI 标准控件。

开始使用 MAR UI 控件前，先查[控件目录和对应示例](mini-apps/ui.md)。主题变量与自定义配色见[主题参考](mini-apps/ui.md#theme)。

## 记录与本地草稿 {#store}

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

列表较大时，在 `store.batch` 的 `set` 操作里加上 `fields: ['title']`，再用 `store.list('reports/', { projection: true })` 读取摘要。每条摘要最多 2 KiB，写入时省略 `fields` 会清除摘要。缺少摘要或需要正文时，用 `store.getMany(keys)` 按顺序读取最多 100 个键。若 `remaining` 大于零，继续请求数组末尾尚未返回的键。

`store.batch` 每次最多处理 50 个不同键，整个请求不超过 1 MiB。每项提供 `op`（`check`、`set`、`delete` 或下文的 `expire`）、`key` 和 `ifRevision`，写入还需 `value`。任一修订冲突则整批不写，先重读再重试。只有允许过期的数据才设置 `ttlSeconds`，到期后无法读取。下次写入省略该字段会取消期限。

用 `store.usage()` 查看配额和当前修订。从已保存的修订补读时调用 `store.changes({ since })`，用返回的 `revision` 作为下一页的 `since`，保持 `until` 不变，直至两者相等。只需摘要时传入 `projection: true`，缺少摘要或需要完整内容时重新读取发生变化的键；若返回 `reset: true`，重新加载列表。

### 按顺序查询记录 {#collections}

HTML 页面先检查 `await mar.app.context.get()` 返回的 `apiRevision: 1` 和 `storeRevision >= 2`。不支持时先升级工作台和服务端，不写新格式。只有当前正式页面、小窗或正式扩展可声明索引；预览和分享只可查询已就绪的索引。扩展使用注入的 `store` 替代 `mar.app.store`。

```js
const reports = mar.app.store.collection('reports');
const spec = {
  prefix: 'reports/',
  version: 1,
  fields: { team: 'string', rank: 'integer' },
  summary: ['title'],
  indexes: { byRank: ['team', 'rank'] }
};
const result = await reports.define(spec);
if (result.ready) {
  const page = await reports.query({
    index: 'byRank',
    equals: ['A'],
    range: { gte: 0, lt: 10 },
    limit: 50
  });
}
```

`ready` 为 false 时重复相同声明继续构建。前缀不能重叠，变更定义要提高 `version`。每条记录须为对象。索引支持顶层字符串、布尔值和安全整数，升序依次为缺失、null、实际值，字符串按 UTF-8 字节排序。每个集合最多 8 个索引，每个最多 4 个字段，摘要不超过 2 KiB。等值条件按索引顺序提供，下一字段可指定左闭右开范围。保持查询条件不变，将 `nextCursor` 作为 `cursor` 续查；遇到 `APP_CURSOR_INVALID` 从头查询。用 `get` 读取正文。

启用 `protectedWrites: true` 前先备份并更新所有写入端。该前缀下的变更要使用 `batch`，每项携带与声明一致的 `collectionVersion`；旧页面或单键命令会收到 `APP_FORMAT_REQUIRED`。声明 `retentionSeconds` 后，可用 `expire` 操作并传入相同的 `ttlSeconds`，不改变 JSON 即开始计时。到期后不可读取。恢复前检查毫秒时间戳 `expiresAt`，按原修订执行不带期限的 `set`。

## 配置与调用 Agent {#chat}

需要向对话发送请求或读取回执时，在 `app.json` 顶层声明 `"chat": true`，再到「配置」中关联对话。已有应用也需要补充声明并重新发布。省略该字段或设为 `false` 时不能使用对话。

用 `await mar.app.config.get('region')` 读取参数。密钥字段声明为 `type: 'secret'`，不要把实值放进源码、ZIP、网址或日志。分享访客可读取应用能读取的密钥。调用对话可能产生费用或触发外部操作，应在用户明确操作后发送。

用 `crypto.randomUUID()` 生成唯一的 `requestId`，结果确认前保留该标识。先用 `mar.app.agent.subscribe(receive)` 订阅，再调用 `mar.app.agent.send({requestId, text, callback:true})`，按标识匹配回执。接纳不等于完成。重连、收到 `resync` 或响应丢失时，用 `mar.app.agent.get(requestId)` 补查。暂时查不到记录或查询中断时，SDK 会短暂重试。仍不确定时保留原 ID，稍后再查，不要为取回回执重复执行。任务结束或关闭页面时取消订阅。

## 开发小窗 {#widget}

在 `app.json` 里加上 `widget`。宽高是首选像素尺寸，不是固定视口。可以单独打包 `widget.html`，也可像这样复用主入口：

```json
{
  "app": { "entry": "index.html" },
  "widget": { "entry": "index.html", "width": 464, "height": 320 }
}
```

在模块脚本中按实际入口调整内容，不要用屏幕宽度猜测入口。

```js
const { surface } = await mar.app.context.get();
document.body.dataset.surface = surface;
```

调整小窗大小时保留输入和焦点。独立页和小窗使用相同的[记录键和修订规则](#store)，不要假定切换入口后页面内存还在。分别预览两个入口，检查窄屏、键盘、空态和[配色](mini-apps/ui.md#theme)。
