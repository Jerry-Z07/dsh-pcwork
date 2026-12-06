# 首次启用

适用范围：`lib/readiness.js`、`lib/setup.js`、`lib/setup-install.js`、`lib/api.js` 的 `/setup` `/install` `/credential`，以及 `native/launch/Launch.cs` 的安装步骤。

## 硬规则

1. **`setup.state` 的唯一判据是四项检查：`binaries` / `credential` / `launcher` / `childSession`。**
   全部通过才回 `ready`；缺哪项回 `binaries_missing` / `credential_missing` / `launcher_missing` / `requires_child_session`，
   并把 `next` 指到 `build` / `credential` / `install`。新增前置就加一项 check 进 `describeReadiness`，
   不要在别处另开一条状态分支，否则面板与 `pcwork_session status` 会给出互相矛盾的结论。

2. **安装与凭据只在面板，不注册成模型工具。**
   入口是 `POST /pcwork/api/install` 与 `/credential`，背后是 `runInstall` / `runCredential`。
   `install` 拉一次 UAC 装 SYSTEM 服务并改 HKLM，`credential` 弹密码框，两者都必须用户本人在场；
   做成工具等于把「任何上下文都能弹 UAC」交给模型。体检结果仍在 `pcwork_session` 的 `setup` 字段里，模型不需要写入口。

3. **启动器只能从包内复制到 `%TEMP%` 再提权安装。**
   安装源是 `options.sourceNativeDir` 下的 `native/out/pcwork-launch.exe`，不是已安装副本（未安装时那个路径不存在）。
   仓库工作区带 Low 完整性标签，直接在工作区里跑 `--install` 写不进 `%ProgramData%`。

4. **`configure_child_sessions` 是 SoftStep。**
   子会话开关是运行期前置，不是服务本身的依赖；这一步失败只记 `skipped`，不回滚已经装好的服务。

5. **`passwordMode=env` 且变量为空时不给密码框入口。**
   面板的密码框写的是 DPAPI 文件，env 模式读的是环境变量，对它没用：`next` 回 `[]`、`actionable` 为 `false`，
   只留 `checkCredential` 那句「设置环境变量 X 后再打开独立桌面」。

6. **RDP 2055 是登录被拒，先查 `--user` 与凭据是不是同一个账户。**
   `userName` 会作为 RDP 登录名传给侧车，对不上本机账户就是 `SSL_ERR_LOGON_FAILURE`；
   改了 Windows 密码要重跑 `native/credential/store-credential.ps1`。不要先往 TLS 或子会话开关上查。
   日志里出现 `ClearTextPassword failed ... E_NOINTERFACE` 时，密码没有写进 RDP 控件，检查
   `IMsTscNonScriptable` 的 `[ComImport, Guid(...)]` 是否完整；`test/native-source.test.js` 会扫描所有 COM 接口。

7. **`stop_service` 不能只等 `STOPPED`。**
   服务不响应 STOP（`sc` 回 1061）时，按 `sc queryex` 的 PID 强制结束进程，再 `sc delete`。
   只杀进程不够：恢复策略会在 5 秒后把旧副本拉起来；只等 STOPPED 则升级永远卡在这一步。
   服务控件回调必须用静态字段留住 delegate，否则 GC 后 STOP 送不进来。
