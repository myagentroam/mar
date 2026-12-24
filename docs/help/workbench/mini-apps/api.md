---
title: 扩展运行接口
lastUpdated: 2026-12-24
---

# 扩展运行接口

[JavaScript 扩展](extension.md)的默认导出接收以下上下文。只有获取当前可见目标时才使用相应标识；未选择的目标为空。

```ts
interface Context {
  appId: string;
  snapshotId: string;
  accountScope: string;
  preview: boolean;
  signal: AbortSignal;
  workbench: {
    getState(): Readonly<State>;
    subscribe(
      listener: (state: Readonly<State>) => void,
      options?: { signal?: AbortSignal }
    ): () => void;
  };
}
interface State {
  page: string;
  mode: string;
  mobile: boolean;
  theme: 'dark' | 'daylight';
  locale: string;
  running: boolean;
}
```

先调用 `getState()` 渲染初始状态，再订阅变化。使用返回函数取消订阅；退出会自动取消。用 `accountScope` 和 `appId` 隔离本地数据，预览不要覆盖正式位置。读取 `GET /api/experimental/apps/{appId}/settings` 时只使用与当前 `snapshotId` 一致的 `items`。不要导出凭据。

## 复用工作台能力

先在实际页面操作目标功能，观察 DOM、状态变化和请求。有对应版本的源码时，对照组件和服务确认调用方式。优先复用页面交互或 `window.marServices` 中的现有服务，其次按需发起同源请求。比如 `window.marServices?.notifications` 是当前工作台使用的通知服务，不需要再创建一个实例。

服务目录只读，但调用服务可能改变真实数据。只执行用户授权的操作。内部方法和 DOM 可能随版本变化；找不到目标时保留页面原有操作。扩展卸载时取消自己的订阅、恢复界面，不要销毁共享服务。

## 同源请求

以下示例适用于 0.19.3 的当前登录账号，不是权限清单。实验接口可能变化。登录失效或没有访问权限时停止请求，不转发 Cookie 或令牌。用激活时收到的信号取消未完成的读取。

| 方法和路径                                      | 输入与结果                                                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/experimental/apps`                    | `items` 列出可访问的应用及其发布版。可见不代表已同意运行扩展。                                                                             |
| `GET /api/experimental/apps/{appId}/settings`   | 返回 `items`、`revision` 和 `snapshotId`，只使用非密钥值。                                                                                 |
| `PATCH /api/experimental/apps/{appId}/settings` | 发送包含已核对的 `snapshotId`、`revision` 和 `changes` 键值表的 JSON。写入需要有效的同源登录和防伪请求头。冲突时重新读取，覆盖前再次确认。 |
| `GET /api/me/usage/overview`                    | 传毫秒时间戳 `from`、`to` 和 `timeZone`。按时段读取 `totalTokens`、`inputTokens`、`cacheReadTokens`，缺失用量不等于零。                    |

```js
const to = Date.now();
const query = new URLSearchParams({
  from: String(to - 86400000),
  to: String(to),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
});
const response = await fetch('/api/me/usage/overview?' + query, { signal });
if (!response.ok) throw new Error('Usage unavailable');
const { last24Hours, last7Days } = await response.json();
```
