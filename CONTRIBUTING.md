# 参与贡献

感谢你参与本项目的贡献，请在修改和提出 PR 前阅读以下内容。

## 提交改动

- 一个 PR 只做一件事。
- 提交代码、测试或用户文档，不提交内部维护记录、计划或研究文档。
- 提交信息遵循[约定式提交](https://www.conventionalcommits.org/zh-hans/v1.0.0/)，格式为 `type(scope): 摘要`。
- 不提交凭据、个人路径、机器名、日志、构建产物或其他敏感信息。
- 测试与本地排查见[本地开发](docs/development.md)。

## 提交前检查

- [ ] `npm test` 通过；需要真机桌面或浏览器的测试按[测试说明](docs/development.md#测试)运行；只改文档或文案时 `npm run check:style` 通过。
- [ ] 文案、术语、注释按[维护闸门](.trellis/spec/maintainer-gate.md)检查；接口值、错误码和代码标识没有被改动。
- [ ] UI 改动检查了键盘、焦点、空态、错误态和 200% 缩放。
- [ ] 文档链接与测试断言已同步；改版本时按[发版规范](.trellis/spec/release.md)补发版文本。
- [ ] 改了 `native/` 下的程序，已按 README 的[构建](README.md#构建)重新生成 `native/out`。

## 许可证

提交改动即表示同意按 [Apache License 2.0](LICENSE) 授权。
