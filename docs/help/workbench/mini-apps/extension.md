---
title: 开发工作台扩展
lastUpdated: 2026-12-24
---

# 开发工作台扩展

扩展直接在已登录的工作台运行，能读取内容、以你的身份调用接口并把数据发送给第三方。只运行可信代码。需要隔离页面时改用[独立页或小窗](../mini-app-development.md)。

把 `app.json` 和入口文件放在 ZIP 根目录。例如，下列包不需要 HTML：

```json
{ "name": "Page marker", "version": "1.0.0", "extension": { "entry": "extension.js" } }
```

```js
export default function activate({ signal, workbench }) {
  const marker = document.createElement('small');
  marker.style.cssText = 'position:fixed;bottom:1rem;right:1rem;pointer-events:none';
  const render = (state) => {
    marker.textContent = state.page;
  };
  render(workbench.getState());
  workbench.subscribe(render, { signal });
  document.body.append(marker);
  return () => marker.remove();
}
```

导入后在对话卡片上选择「预览扩展」，确认风险，切换页面查看角标。点右上角「退出预览」移除角标。使用相对模块导入和 `new URL('./file.png', import.meta.url)`。扩展不注入 `mar.app`。退出时中止信号触发，返回的清理函数负责移除节点和计时器。退出不会撤销已经发出的请求。

另见[主题](theme.md)、[调试](workbench.md)和[运行接口](api.md)。

## 云端数据 {#store}

从激活参数获取 `store`，不依赖全局 `mar.app`。扩展、独立页和小窗共享当前用户在此应用的[记录](../mini-app-development.md#store)。**预览也会写入真实数据**，退出不会撤销写入。用 `store.watch(prefix, listener)` 订阅变化，收到重新同步通知后重新读取。扩展卸载时订阅结束。

```js
export default async function activate({ store }) {
  const key = 'settings/visibility';
  const current = await store.get(key);
  if (!current.exists) await store.set(key, true, { ifRevision: current.revision });
}
```
