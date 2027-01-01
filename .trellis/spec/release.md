# 发版

## 版本号

`package.json` 的 `version` 是唯一来源，tag 写成 `v<version>`，两者的一致性由 `release:check --tagged` 在流水线里校验。

- 已发布的版本不回改：不发补丁就改同一个版本号，不移动已有 tag。
- 预发布用 `-rc.N` 后缀，例如 `0.2.0-rc.1`，正式版不带后缀。

## 发版文本

每个版本一份 `docs/release-notes/v<version>.md`，同时作为 GitHub Release 正文。

条目按影响范围分节，节标题写成 `## <分类>`，同一分类只出现一次，每个分类下至少一条。分类写受影响的工具、端点、界面区域或平台，例如 `桌面交互`、`浏览器`、`设置页`、`安装与卸载`。条目写成 `- <描述>`，不写 emoji 与 `feat`/`fix`/`perf`/`refactor` 类型前缀，描述里不再重复分类名。

已发布版本保留当时的格式，不回改；新版本按本规范写。

只写用户能感知的变化：

- 写行为、条件、结果和影响范围，不写实现、文件路径和函数名。
- 同一功能的多条提交合成一条，无关变化拆开。
- 跳过 chore、docs、test 与纯内部重构；用户能察觉的调整同样写进对应分类。
- 不写版本号、日期、致谢和后续计划。

`release:check` 校验条目按二级标题分类、不含 emoji 与类型前缀，缺文件或格式不对都在发版前拦下。

### release note 模板

```markdown
> 升级前先按当前源码构建 `native/out`，否则面板会提示程序缺失。

## 工具

- 新增 `pcwork_xxx`

## 独立桌面

- 修复断开后重连失败
```

正文不写一级标题，GitHub Release 的标题由 tag 提供。升级提醒只在确有前置动作时保留。

## 发版流程

1. 改 `package.json` 版本号，补 `docs/release-notes/v<version>.md`，提交。
2. 把 `main` 推到公开仓库。漏了这一步公开仓库的 `main` 会停在上一版。

   ```bash
   git push origin main
   ```

3. 跑 `node scripts/release-check.mjs --release`：静态闸门、单元测试、打包清单，再加版本未发布、发版文本齐全、tag 未占用、公开仓库的 `main` 已跟上当前提交。
4. 在当前提交上打 tag 并推送。

   ```bash
   git tag -a v0.1.0 -m "v0.1.0"
   git push origin v0.1.0
   ```

5. workflow 自动构建原生程序、发布 npm、建 GitHub Release。
6. 验收：`gh release view v0.1.0 --json tagName,url,assets` 与 `npm view dsh-pcwork@0.1.0 version` 都要有结果。

公开仓库只收可公开内容，内部记录留在本机，不进 Git。tag 打在 `main` 的提交上，这个提交必须已经推到公开仓库。

真机测试（`test:live`、`test:desktop`、`test:remote`、`test:app`）不进流水线，发布前在本机按 `docs/development.md` 跑。

## 发布流水线

`.github/workflows/release.yml` 由 `v*` tag 触发，权限 `contents: write` 与 `id-token: write`，用 npm Trusted Publishing（GitHub Actions OIDC）发布，不保存 npm token。npm 包上登记 Trusted Publisher：用户 `Jerry-Z07`、仓库 `dsh-pcwork`、工作流 `release.yml`，Allowed actions 勾选 `npm publish`。2026-09-03 之后新建的连接默认只允许 `npm stage publish`，直接发布会报 `E403 OIDC permission denied for this action`。

1. 把 npm 升到 11.21.0 或更高版本（11.20 及更早版本自带的 `@npmcli/config` 在 OIDC 换取令牌后不清 `flatOptions` 缓存，发布时读不到凭据并报 `ENEEDAUTH`），补 .NET Framework 4.7.2 目标包，`npm ci`，`npm run build:native`。
2. `npm run release:check -- --tagged`：校验版本未发布、发版文本齐全、tag 与 `package.json` 版本一致。
3. `npm pack` 后用同一个 tgz 执行 `npm publish`。
4. `gh release create` 建 Release，正文取 release note，附 tgz 资产。

Release 已存在时 `gh release create` 报错退出，不会覆盖正文。

## 失败处理

- npm 已发布、Release 未建：用 `gh release create` 补建，正文取同一份 release note，不重跑整个 workflow。
- npm 发布失败：tag 保留，修好原因后重新推送同一个 tag 重跑 workflow。已发布到 npm 的版本不能再发，只能换版本号。
- 撤回：npm 用 `npm deprecate` 标记，GitHub 把 Release 改成 pre-release。已发布的版本记录不删。
