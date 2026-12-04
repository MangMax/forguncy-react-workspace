# 版本化静态资源

当页面需要按 URL 加载 HTML、Worker、WASM 或分块文件时，把整组文件作为一个资源包。标准活字格扩展 ZIP 的登记和升级见[项目扩展资产](extension-assets.md)。

在 Cell 项目根目录（通常是业务仓库的 `.fgc-cell/`）建立 `assets/<id>/`，提交源码、构建入口和 `asset.json`。例如附件预览器：

```json
{ "version": "1.0.0", "entry": "index.html", "cells": ["enterpriseRecords"] }
```

`cells` 填消费该入口的 Cell ID。构建输出到同级 `dist/`，Worker、WASM、脚本、许可证按产物目录结构保留。构建后执行：

```sh
fgc-cell record-static --asset attachment-preview
fgc-cell plan-static --user-file ../UserFile
fgc-cell deploy-static --asset attachment-preview --user-file ../UserFile
fgc-cell plan-static --user-file ../UserFile
```

提交 `files.json` 的逐文件 SHA-256，确保新检出可获得相同的构建产物。将 `--user-file` 指向目标工程实际使用的 UserFile 目录；协作工程与单文件设计器工程的位置可能不同。首次部署返回后，核对状态为 `ready`，再把 Cell 的 URL 切到应用根下的 `GeneratedResources/UserFile/fgc-cell/assets/attachment-preview/1.0.0/index.html`。标准项目执行 `plan`、`sync` 时也传入同一目录；自定义构建项目在自己的 Cell 发布步骤前完成相同核对。

### 共享字体

把有授权的字体文件、许可和带 `@font-face` 的 `font.css` 放进同一个资源包。举例：`assets/mobile-fonts/asset.json` 声明 `{"version":"1.0.0","entry":"font.css","cells":["workbench"]}`。填写实际消费 Cell，构建时保持 CSS 到字体文件的相对路径。按上面的流程把命令中的资源 ID 换成 `mobile-fonts`。

将 `deploy-static` 接入项目发布脚本。它按资源 ID 和版本创建目标目录；普通 `build`、`sync` 和 `applyCellTypography` 均不会搬运字体。Cell 根节点、Portal 和独立阅读器共用该版本的 CSS。本地预览提供相同 URL 或显式设置 `previewUrl`。

### 升级和回退

 修改内容时递增版本，重新构建、记录、部署和校验。已存在的同版本目录内容不一致时部署会拒绝覆盖。保留上个版本供旧页面与回退使用，待所有引用迁走再清理。

**运行验收。** 重新生成目标工程并打开实际消费页面。逐种文件验证内容渲染，检查 Worker 与 WASM 从当前版本目录加载，确认 WASM 响应类型为 `application/wasm`。入口引用包外共享字体或样式时，按部署后的目录深度核对 URL 和 HTTP 响应。磁盘摘要只能证明包内文件一致。
