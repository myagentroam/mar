---
title: 授权与调试工作台
lastUpdated: 2026-12-24
---

# 授权与调试工作台

只向可信的 Agent 授权。它能读取工作台内容、执行 JavaScript、操作界面并加载未发布的代码，可能以你的身份修改或发送真实数据。

1. 在「工作」中打开一个 MAR Agent 会话，或在「对话」中打开要授权的对话。
2. 点击消息上方的会话标题，选择「允许调试工作台」，核对会话名称后确认。
3. 保持该会话打开，再发一条消息开始调试。同一会话在多个标签页打开时，Agent 同时只能操作其中一个。

授权仅对当前浏览器、账号和会话生效，刷新或重启浏览器后仍然有效。清除站点数据会移除授权。要结束授权，在标题菜单选择「撤销调试授权」，或到「设置 → 开发者模式 → 工作台调试」点击「撤销授权」。撤销会停止调试，但不会回滚已执行的操作。

```sh
mar-workbench --help
mar-workbench describe
mar-workbench snapshot
mar-workbench inspect --selector 'main' --styles color,background-color
mar-workbench extension preview APP_ID --snapshot SNAPSHOT_ID
mar-workbench describe
mar-workbench extension stop APP_ID --instance INSTANCE_ID
```

在 Agent 执行环境中，将大写占位符替换为上传回执中的应用、快照标识和预览返回的实例标识。托管对话可用 `marapp` 上传；工作模式用已有可管理草稿。修改后上传新快照再预览，不必发布。发生超时先用 `describe` 核对实例，引用失效时重新 `snapshot`。

同一工作台标签页中，每个应用只有一个扩展预览。你和已授权的 Agent 可以互相更新预览。相同快照复用当前实例，不同快照替换当前实例。Agent 更新时无需你再次点击卡片或确认。结束调试或撤销授权后，预览仍会运行。

只有一个预览时，点击右上角「退出预览」。有多个预览时，展开「预览中」列表，点击目标应用旁的「退出预览」；「全部退出」会停止所有应用的预览。Agent 停止预览时须使用当前实例标识；如果返回 `PREVIEW_CHANGED`，请用 `describe` 核对当前版本，不要自动停止新实例。

`evaluate` 从标准输入读取异步函数体。`console` 和 `network` 只展示调试期间的部分记录。

收到 `screenshot -o check.png` 请求时，先核对会话，点击「截取当前标签页」，再在浏览器中选择当前标签页。命令等待期间不能同时执行其他工作台调试命令。请在 30 秒内完成选择。成功后截图写入工作区新文件；不支持截图时可改用 `inspect`。
