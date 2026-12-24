---
title: 授权与调试工作台
lastUpdated: 2026-12-24
---

# 授权与调试工作台

只向可信的 Agent 授权。它能读取当前标签页内容、执行 JavaScript、点击控件、加载未发布的代码，可能以你的身份修改或发送真实数据。先打开目标会话，在当前标签页的「设置 → 开发者」核对会话标题。「工作」还会显示工作区名称，「对话」对应选中的对话。在目标会话旁点「允许 Agent 调试工作台」并确认，再到该会话发一条消息开始调试。

```sh
mar-workbench --help
mar-workbench describe
mar-workbench snapshot
mar-workbench inspect --selector 'main' --styles color,background-color
mar-workbench extension preview APP_ID --snapshot SNAPSHOT_ID
mar-workbench describe
mar-workbench extension stop APP_ID --instance INSTANCE_ID
```

在 Agent 执行环境中，将大写占位符替换为上传回执中的应用、快照标识和预览返回的实例标识。托管对话可用 `marapp` 上传；工作模式用已有可管理草稿。修改后上传新快照再预览，不必发布。发生超时先用 `describe` 核对实例，引用失效时重新 `snapshot`。用户预览与 Agent 调试分开退出。点「停止调试」或刷新结束授权，不会回滚操作。

`evaluate` 从标准输入读取异步函数体。`console` 和 `network` 只展示调试期间的部分记录。`screenshot -o check.png` 需要用户选择当前标签页并写到工作区新文件；不支持时改用 `inspect`。
