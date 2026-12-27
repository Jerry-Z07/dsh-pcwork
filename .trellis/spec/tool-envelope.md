# 工具回包与埋点

适用范围：`lib/index.js` 里任何 `defineTool` 的 `output`（schema 与 render）、以及 `timed()` 包住的执行体。
结论日期 2026-11-24，宿主为 DSH Web（`@deepseek-ai/dsh-tools` 的 `defineTool`）。

## 硬规则

1. **回包里不许出现值为 `undefined` 的键。**
   宿主按 lossless JSON 校验工具输出，带上去的 `undefined` 会让整条回包变成
   `Error: tool "pcwork_ui" returned invalid output: value is not lossless JSON`，调用方拿不到原因码，
   只看得到一句「输出非法」。可选字段一律条件展开：

   ```js
   ...(hwnd === undefined ? {} : { hwnd })
   ```

   注意 `timed()` 的 `dropUndefined` 只覆盖它自己那一层，`guardMain` 这类在它之前 `return` 的路径
   不会被清理。

2. **render 先判 `ok === false`，再按字段拼摘要。**
   被拒与失败的信封里没有 `windows` / `nodes` / `path` 这些成功字段；直接读字段会把失败渲染成
   「0 个窗口 0ms」这类假成功，把 `reason` / `detail` 一起吞掉。失败分支统一成
   `pcwork_<tool> <action> 失败：<reason> <detail>`。
   `pcwork_exec` 被护栏挡下时写 `pcwork_exec 没有执行：<detail>`：命令没有跑，写成失败会被读成跑过。

3. **失败信封同样要过自己的 `output.schema`。**
   测试里用真实形状的失败回包跑一遍 `validateJsonSchemaValue`，别只测成功路径。

4. **被闸门拦下的调用不写埋点。**
   守卫在 `timed()` 之前 `return`，`metrics.jsonl` 里就没有这条记录。排查时不能按「埋点里没有」
   判定「没调用过」；要判真假，看回包原文或 `lease/desktop.json` 里的租约动作数。

5. **回包字段只增不改。**
   老字段的语义与必填性保持不变，新信息用新字段表达。`pcwork_exec` 拆出
   `stdoutTruncated` / `stderrTruncated` 时，`truncated` 仍保留为两者之或，老调用方不用改。

6. **静态声明与回包都按上下文预算裁剪。**
   `pcwork_browser` 的工具声明在插件启动时按 `browserMode` 固定，运行期不改变形状，保护会话内的前缀缓存；`desktop` 只支持独立桌面的工具收窄为 `enum: ['virtual']`，传 `main` 在参数校验阶段报 `INVALID_ARGS`。`pcwork_snapshot` 在模型路由支持图片且附件服务可用时返回 `[text, image]`，否则只回文本；`pcwork_task run` 只回本轮新增历史行；`pcwork_input` 与 `pcwork_handoff` 成功回包用紧凑单行。`output.schema` 保留类型、`required`、`enum` 与 `additionalProperties` 结构约束，长字段说明写在注释里，避免 PTC `tools:sdk` 生成大段 JSDoc。
