# 参与贡献

PCWork 的公开仓库由维护者从内部主线生成，公开历史里的提交可能与内部提交内容相同、哈希不同。

## 提交改动

- 改动范围：代码、测试和用户文档。不要新增内部维护记录、计划或研究文档。
- 提交信息用 `type(scope): 摘要`，一个 PR 只做一件事。
- 提交前跑 `npm test`；需要真机桌面的 `npm run test:live` 与需要浏览器的 `npm run test:remote` 见[测试](docs/development.md#测试)。
- 提交前过 [维护闸门](.trellis/spec/maintainer-gate.md)；只改文档或文案时先跑 `npm run check:style`。
- 改了 `native/` 下的程序，按 README 的[构建](README.md#构建)重新生成 `native/out`；构建产物不进仓库。
- 测试、原生构建与建会话排障见 [本地开发](docs/development.md)。
- 不要提交凭据、个人路径、机器名或其他敏感信息。

## 提交前

- [ ] `npm test` 通过；只改文档或文案时 `npm run check:style` 通过。
- [ ] 文案、术语、注释按[维护闸门](.trellis/spec/maintainer-gate.md)检查；没有改接口值、错误码和代码标识。
- [ ] UI 改动检查了键盘、焦点、空态、错误态和 200% 缩放。
- [ ] 文档链接与测试断言已同步；改版本时按[发版规范](.trellis/spec/release.md)补发版文本。
- [ ] 没有提交凭据、个人路径、机器名、日志或 `native/out`。

## PR 的处理方式

维护者不会在 GitHub 上直接合并 PR。流程是：

1. 把 PR 取到本地，逐条应用到内部主线；
2. 跑测试并按需调整；
3. 由公开镜像生成新的提交并推送。

因此：

- 你的改动会进入公开历史，但提交哈希与 PR 里的不同。
- 原作者信息会保留。
- PR 会在改动落地后关闭，并在讨论里注明对应的公开提交。

## 许可证

提交改动即表示同意按 [Apache License 2.0](LICENSE) 授权。
