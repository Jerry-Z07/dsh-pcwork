# 常见问题

安装、系统与凭据的常见问题。

返回 [README](../README.md) 查看安装与工具概览。

## 安装

### 安装后提示缺少原生程序

正常安装不会出现。`pcwork_session { action: "status" }` 返回的 `setup.state` 为 `binaries_missing` 时，看 `setup.checks.binaries.missing` 列出的文件名，通常是插件安装不完整或 `native/out` 被清理。重新安装插件：

```bash
dsh plugin --profile web remove dsh-pcwork
dsh plugin --profile web add dsh-pcwork
```

npm 包已经包含 `native/out`，不需要单独构建。源码 checkout 缺文件时按[构建](operations.md#构建)生成。

### 「安装并开启」会对系统做什么

会把启动器装到 `%ProgramData%\PCWork\bin`，把 `TermService` 设为自动启动，并写 `fDenyTSConnections=0` 打开本机远程桌面服务。Windows 防火墙默认仍拦外部 3389。

### 面板里没有「安装并开启」或「更新启动器」按钮

这些按钮只在 `setup.state` 为 `launcher_missing`、`launcher_outdated` 或 `requires_child_session` 时出现。`setup.state` 为 `ready` 时启动器和子会话都已就绪，不需要再点。要看当前状态，执行 `pcwork_session { action: "status" }`。

### 更新插件后，原生程序会更新吗

`pcwork-sidecar.exe`、`pcwork-session-ctl.exe`、`pcwork-helper.exe`、`pcwork-stream.exe`、`pcwork-desktop.exe` 会随插件包更新：插件加载时按文件指纹复制到 `%LOCALAPPDATA%\dsh-pcwork\bin-*`，重启 DSH 后使用新副本。

`pcwork-launch.exe` 装在 `%ProgramData%\PCWork\bin`，作为 Windows 服务运行，不随插件包自动替换。插件会按哈希检测已安装副本与包内副本是否一致；不一致时面板显示「更新启动器」，点一次完成升级（一次 UAC）。

### 面板安装失败，怎么手工安装

把 `native/out/pcwork-launch.exe` 复制到 `%TEMP%`，再运行 `pcwork-launch.exe --install`。不能从仓库根直接运行。

## 系统

### 非 Windows 系统上能用吗

不提供桌面功能。插件在非 Windows 宿主上照常加载，但不注册 `pcwork_*` 工具，右侧面板写明原因，`GET /pcwork/api/state` 返回 `supported: false`，动作端点返回 `platform_unsupported`。

## 凭据

### 不用面板怎么设置密码

在插件包目录执行：

```powershell
powershell -ExecutionPolicy Bypass -File native\credential\store-credential.ps1
```

脚本把密码以 DPAPI 密文写入 `%USERPROFILE%\.dsh\pcwork\credential.dpapi`。

### 想用环境变量提供密码

把 `passwordMode` 设为 `env`，密码放进 `passwordEnvVar` 指向的环境变量（默认 `PCWORK_DESKTOP_PASSWORD`）。插件通过 stdin 交给会话服务，明文不会出现在进程命令行里。
