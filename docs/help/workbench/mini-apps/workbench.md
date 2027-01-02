---
title: 授权与调试工作台
lastUpdated: 2027-01-02
---

# 授权与调试工作台

只向可信的 Agent 授权。它能读取工作台内容、连续截图、执行 JavaScript、操作界面并加载未发布的代码，可能以你的身份修改或发送真实数据。

授权覆盖整个工作台标签页，不限于所选会话。切换工作区、对话、管理页或应用后，Agent 仍能操作当前界面，包括查看其他会话和发送消息。授权对当前浏览器中的此账号和此会话长期有效，直到你撤销授权或清除站点数据。

1. 在「工作」中找到一个 MAR Agent 会话，或在「对话」中找到要授权的对话。
2. 打开该行的「更多」菜单，或点击消息上方的标题，选择「允许调试工作台」，核对会话名称后确认。
3. 在该会话再发一条消息。

要阻止该会话继续操作，请在上述任一菜单选择「撤销调试授权」。操作时页面边框高亮，右上角显示会话名称，也可直接点击「撤销授权」。撤销对当前浏览器的其他标签页同时生效，不会回滚已执行的动作。

多个会话可以轮流操作同一页。遇到 `OPERATOR_BUSY`，等当前操作结束后再核对页面。同一会话一次只能操作一个标签页。其他已打开的标签页不会自动接管。要换页，请关闭原工作台标签页，刷新目标页后在原会话再发一条消息。原标签页刷新或短暂断线后，正在执行的 Agent 可以继续操作。若提示 `OPERATOR_UNAVAILABLE`，打开会话菜单，看到「撤销调试授权」表示授权仍在。结果不明时先检查页面，不要重复发送。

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

## 截取可见区域

授权后，Agent 可连续截取当前工作台标签页，不再逐次确认或选择共享标签页。优先截取相关区域。以下命令任选一种，输出路径必须是工作区内的新 PNG 文件：

```sh
mar-workbench screenshot --selector '.composer' -o composer.png
mar-workbench screenshot --ref e12 -o element.png
mar-workbench screenshot --clip 100,200,600,400 -o region.png
mar-workbench screenshot -o viewport.png
```

CSS 选择器取首个匹配元素；`e12` 请替换为最近一次 `snapshot` 返回的引用；`--clip` 依次指定距视口左上角的横向、纵向偏移和宽、高，单位为 CSS 像素。不指定选区时截取整个视口。截图不会自动滚动，只保留选区与视口的交集，包括遮挡目标的浮层。目标在屏幕外时，请先将它移到可见区域。

截图根据页面 DOM 渲染，可能与实际画面略有差异。嵌入页面、视频、外部图片和受限画布可能缺失。大图可能缩小；需要看清细节或遇到大小限制时，请缩小选区。已有文件不会被覆盖。
