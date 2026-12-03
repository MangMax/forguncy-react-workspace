# 项目扩展资产

把 `extensions/` 放在 `forguncy.config.*` 同级。例如配置在 `.fgc-cell/` 时，清单就在 `.fgc-cell/extensions/assets.json`。开始采用清单时，为每个被编译单元格引用的扩展登记一个稳定 ID。单元格、npm 包与扩展的映射继续由项目配置与 `fgc.lock.json` 维护。

```json
{
  "assets": [
    {
      "libraryId": "visit-chart",
      "version": "1.2.0",
      "ownership": "managed",
      "zip": "visit-chart/visit-chart-1.2.0.zip",
      "sha256": "<替换为 ZIP 的 64 位十六进制 SHA-256>",
      "source": "visit-chart/build.mjs"
    },
    { "libraryId": "shared-maps", "version": "2.3.0", "ownership": "external" }
  ]
}
```

**新增。** 项目负责的包采用 `managed`，提交 ZIP 和可重建的源码、脚本或第三方固定版本 HTTPS 来源。路径相对 `extensions/`。用 `Get-FileHash -Algorithm SHA256 <zip>` 或 `sha256sum <zip>` 取得摘要。工程已有、由其他团队维护的包采用 `external`。项目名和单元格数量不影响包的份数。

**首次恢复。** 在项目配置目录运行以下命令，端口须指向已确认的目标工程。上传端口需要支持 `uploadFrontendLibrary`，设计器进程需要能读取 CLI 的本地临时文件。远程设计器可通过专项 Skill 在设计器所在机器上传已核验的 ZIP。

```sh
fgc-cell plan --port ./port.mjs
fgc-cell restore-extension --library visit-chart --port ./port.mjs
fgc-cell plan --port ./port.mjs
fgc-cell sync --port ./port.mjs
```

**升级。** 更新版本、ZIP、摘要和对应锁记录。在连接计划里查看项目内消费单元格，再在设计器中核对其他页面的引用。保存设计器待提交改动。确认升级范围后，执行 `restore-extension --library visit-chart --replace-version 1.2.0 --port ./port.mjs`，其中 `1.2.0` 是当前已安装版本。根据返回的 `requiresRegenerate` 重新生成工程，在新的页面会话中验证功能。设计器未返回 bundle 完整性摘要时，回读只验证它提供的元数据。

**解除引用。** 删除单元格依赖并重新计划。清单会标出已无项目内消费者的包。工程级删除需要单独核对其他页面；CLI 的同步和恢复均保留共享扩展。
