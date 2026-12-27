import { codeEditorSearchLabels } from '@myagentroam/code-editor/search-labels';
import { imagePreviewLabels } from '@myagentroam/file-preview/image-labels';

export const filePreviewZhCN = {
  filePreview: {
    downloadStarted: '已开始下载',
    downloadInProgress: '该文件正在下载，请勿重复下载',
    downloadInterrupted: '下载中断，请重试',
    loadFailed: '无法读取此文件，请重试'
  },
  imageViewport: imagePreviewLabels['zh-CN'],
  common: {
    retry: '重试',
    save: '保存',
    cancel: '取消',
    gitDiff: 'Git 差异'
  },
  generated: {
    imagePreview: {
      loadFailed: '图片加载失败',
      viewOriginal: '查看原图',
      retry: '重试'
    },
    gitDiffViewer: {
      stagedOutsideDiff: '工作区文件与 HEAD 一致，但暂存区仍有改动。',
      gitDiffHasNoDisplayableTextContent: 'Git Diff 没有可显示的文本内容',
      gitDiffLoadFailed: 'Git Diff 加载失败',
      retry: '重试',
      diffToolbar: 'Diff 工具栏',
      previousFile: '上一个文件',
      previousFile2: '上一个文件',
      filesAvailable: '共 {value0} 个可查看文件',
      nextFile: '下一个文件',
      nextFile2: '下一个文件',
      previousChange: '上一个差异',
      previousChange2: '上一个差异（↑）',
      changes: '共 {value0} 处差异',
      nextChange: '下一个差异',
      nextChange2: '下一个差异（↓）',
      closeDiffPreview: '关闭 Diff 预览',
      diffPreviewActions: 'Diff 预览操作',
      downloadDiff: '下载 Diff',
      closeDiffPreview2: '关闭 Diff 预览',
      binaryFilesDoNotSupportDiff: '非文本文件不支持代码比较',
      openFilePreview: '打开文件预览',
      filePreviewRequiresNewerNode: '请先升级节点后再预览此文件',
      before: '修改前',
      after: '修改后',
      before2: '修改前',
      after2: '修改后',
      before3: '修改前',
      after3: '修改后',
      theFileExceeds4MiBAndWas: '文件超过 4 MiB，未加载预览',
      thisVersionDoesNotExist: '该版本不存在',
      thisBinaryFileTypeCannotBePreviewed: '此二进制文件类型暂不支持浏览器预览',
      theCurrentNodeVersionDoesNotSupport: '当前节点版本不支持二进制 Diff 预览',
      theCurrentNodeDidNotReturnThe: '当前节点未返回新文件全文；以下仅显示受限统一 Diff。',
      workingTree: '工作树',
      showingTheFirst512KiB: '仅显示前 512 KiB',
      fullWorkingTreeFile: '工作树文件全文',
      emptyFile: '（空文件）',
      diffCodeMinimap: 'Diff 代码缩略图'
    },
    standaloneFilePreviewPage: {
      theFilePreviewURLIsInvalid: '文件预览地址无效',
      unableToReadTheFileCheckYour: '无法读取文件，请确认登录状态、节点连接和文件权限。'
    },
    filePreviewDialog: {
      filePreview: '{value0} 文件预览',
      readOnlyFile: '只读文件',
      downloadFile: '下载文件',
      closePreview: '关闭预览',
      filePreviewActions: '文件预览操作',
      downloadFile2: '下载文件',
      closePreview2: '关闭预览',
      codeEditorPreview: '代码编辑器预览',
      onlyTheFirst512KiBIsShown:
        '当前仅显示文件的前 512 KiB；下载会读取节点允许范围内的完整文本文件。',
      filePreview2: '{value0} 文件预览',
      thisFileTypeCannotBePreviewedIn: '此文件类型不支持预览',
      previewFailedDownloadInstead: '无法预览此文件',
      loadingPreview: '正在加载中…',
      filePreviewTabs: '文件预览标签'
    }
  },
  fileEditor: {
    openSource: '打开源文件',
    openSourceShortcut: '打开源文件（Ctrl/⌘+E）',
    edit: '编辑文件',
    editing: '正在编辑',
    readOnly: '只读文件',
    encodingFallback: '{encoding} 回退解码，文字可能不准确',
    saved: '文件已保存',
    saveFailed: '文件保存失败',
    conflict: '文件已被其他操作修改，请重新加载后再编辑。',
    unsavedTitle: '存在未保存的修改',
    discardChanges: '放弃修改',
    unsavedMessage: '关闭文件将丢失尚未保存的修改。',
    symbols: '符号表',
    searchSymbols: '搜索符号',
    noSymbols: '暂无符号',
    definitions: '定义位置',
    references: '引用',
    files: '文件',
    navigationResults: '跳转位置',
    searchingNavigation: '正在查找跳转位置…',
    navigationLimited: '符号索引已达到容量上限，导航结果可能不完整。',
    navigationIncomplete: '已达到导航结果上限，可能遗漏部分匹配项。',
    navigationUnavailable: '当前 Node 的符号索引暂不可用',
    noSymbolMatch: '未找到匹配的符号',
    noFileTarget: '未找到匹配的文件'
  },
  filePreviewContext: {
    actions: '文件操作',
    copy: '复制',
    paste: '粘贴',
    reload: '重新加载',
    clipboardFailed: '无法访问剪贴板',
    discardAndReload: '放弃修改并重新加载',
    reloadUnsaved: '重新加载将丢失尚未保存的修改。'
  },
  markdownPreview: {
    open: '打开 Markdown 预览',
    refresh: '刷新预览',
    settings: 'Markdown 预览设置',
    watermarkEnabled: '显示水印',
    watermarkText: '水印文本',
    watermarkPlaceholder: '请输入水印文本',
    watermarkRequired: '启用水印时请输入水印文本。'
  },
  htmlPreview: {
    linkUnavailable: '预览链接已失效或文件不可用。请从原工作区或对话重新打开预览。',
    browser: '浏览器',
    preview: '预览',
    back: '后退',
    forward: '前进',
    reload: '重新加载',
    external: '在浏览器中打开',
    savedVersion: '预览显示已保存的版本。',
    saving: '请等待文件保存完成后再预览。',
    open: '运行 HTML 预览',
    unavailable: '无法启动 HTML 预览，请检查文件访问权限与预览域名配置。'
  },
  inlineFind: codeEditorSearchLabels('zh-CN'),
  gitDiffViewer: {
    mobileSummary: 'Diff 摘要',
    mobileFileSummary: '文件 {value0} / {value1}',
    mobileChangeSummary: '差异 {value0} / {value1}'
  },
  filePreviewDialog: {
    tools: {
      reload: '刷新',
      find: '查找',
      symbols: '符号',
      edit: '编辑',
      readOnly: '只读',
      preview: '预览',
      download: '下载',
      source: '源文件',
      more: '更多',
      close: '关闭'
    },
    collapseWindow: '收起文件窗口',
    restoreWindow: '恢复文件窗口',
    closeFileWindow: '关闭文件窗口',
    moreActions: '更多文件操作',
    collapseToolbar: '收起文件工具栏',
    expandToolbar: '展开文件工具栏'
  }
} as const;
