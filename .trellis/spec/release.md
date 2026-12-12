# 发版

## 版本号

`package.json` 的 `version` 是唯一来源，tag 写成 `v<version>`，两者的一致性由 `release:check --tagged` 在流水线里校验。

- 已发布的版本不回改：不发补丁就改同一个版本号，不移动已有 tag。
- 预发布用 `-rc.N` 后缀，例如 `0.2.0-rc.1`，正式版不带后缀。

## 发版文本

每个版本一份 `docs/release-notes/v<version>.md`，同时作为 GitHub Release 正文。

条目写成 `- <emoji> <type>: <影响范围> <描述>`。type 只取 `✨ feat`、`🐛 fix`、`⚡ perf`、`♻️ refactor`，其中 `♻️ refactor` 用于用户能察觉、既不是新功能也不是缺陷修复的调整。影响范围必填，写受影响的工具、端点、界面区域或平台。

只写用户能感知的变化：

- 写行为、条件、结果和影响范围，不写实现、文件路径和函数名。
- 同一功能的多条提交合成一条，无关变化拆开。
- 跳过 chore、docs、test 与纯内部重构；用户能察觉的调整按 feat、fix 或 refactor 归类。
- 不写版本号、日期、致谢和后续计划。

`release:check` 校验标题带 `v<version>`、条目带类型前缀，缺文件或格式不对都在发版前拦下。

### release note 模板

```markdown
# 更新内容（v0.1.0）

> 升级前先按当前源码构建 `native/out`，否则面板会提示程序缺失。

- ✨ feat: 工具 新增 `pcwork_xxx`
- 🐛 fix: 独立桌面 修复断开后重连失败
```

标题写 `v<version>`。升级提醒只在确有前置动作时保留。

## 发版流程

1. 改 `package.json` 版本号，补 `docs/release-notes/v<version>.md`，提交。
2. 跑 `npm run release:check -- --release`：静态闸门、单元测试、打包清单，再加版本未发布、发版文本齐全、tag 未占用、当前提交已镜像到 `public`、公开仓库的 `main` 已跟上 `public`。
3. 确认提交钩子已把它镜像到 `public`，即 `refs/pcwork/published-main` 等于 `HEAD`。
4. 把镜像出的 `public` 推到公开仓库。提交钩子只更新本地分支，不推送，漏了这一步公开仓库的 `main` 会停在上一版。

   ```bash
   git push origin public:main
   ```

5. 在镜像出的公开提交上打 tag 并推送。

   ```bash
   git tag -a v0.1.0 -m "v0.1.0" refs/pcwork/published-public
   git push origin v0.1.0
   ```

6. workflow 自动构建原生程序、发布 npm、建 GitHub Release。
7. 验收：`gh release view v0.1.0 --json tagName,url,assets` 与 `npm view dsh-pcwork@0.1.0 version` 都要有结果。

镜像会重写提交对象，公开提交的编号和本地 `main` 不同。tag 打在 `refs/pcwork/published-public` 上；打在 `main` 的提交上会把私有内容一起推到公开仓库。

真机测试（`test:live`、`test:desktop`、`test:remote`、`test:app`）不进流水线，发布前在本机按 `docs/development.md` 跑。

## 发布流水线

`.github/workflows/release.yml` 由 `v*` tag 触发，权限 `contents: write` 与 `id-token: write`，用 npm Trusted Publishing（GitHub Actions OIDC）发布，不保存 npm token。npm 包上登记 Trusted Publisher：用户 `Jerry-Z07`、仓库 `dsh-pcwork`、工作流 `release.yml`，Allowed actions 勾选 `npm publish`。2026-09-03 之后新建的连接默认只允许 `npm stage publish`，直接发布会报 `E403 OIDC permission denied for this action`。

1. 确认 npm 版本不低于 11.5.1，补 .NET Framework 4.7.2 目标包，`npm ci`，`npm run build:native`。
2. `npm run release:check -- --tagged`：校验版本未发布、发版文本齐全、tag 与 `package.json` 版本一致。
3. `npm pack` 后用同一个 tgz 执行 `npm publish`。
4. `gh release create` 建 Release，正文取 release note，附 tgz 资产。

Release 已存在时 `gh release create` 报错退出，不会覆盖正文。

## 失败处理

- npm 已发布、Release 未建：用 `gh release create` 补建，正文取同一份 release note，不重跑整个 workflow。
- npm 发布失败：tag 保留，修好原因后重新推送同一个 tag 重跑 workflow。已发布到 npm 的版本不能再发，只能换版本号。
- 撤回：npm 用 `npm deprecate` 标记，GitHub 把 Release 改成 pre-release。已发布的版本记录不删。
