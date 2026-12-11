# 常见问题

安装、使用、系统与凭据的常见问题。

返回 [README](../README.md) 查看安装与工具概览。

## 安装

### 安装后提示缺少原生程序

面板提示缺少原生程序，通常是插件安装不完整。状态里会写 `binaries_missing` 和缺失的文件名。重新安装插件：

```bash
dsh plugin --profile web remove dsh-pcwork
dsh plugin --profile web add dsh-pcwork
```

npm 包已经包含 `native/out`，不需要单独构建。从源码运行时才需要先构建，见 README 的[构建](../README.md#构建)。

### 「安装并开启」会对系统做什么

会打开 Windows 的远程桌面服务，并安装启动器服务，让 PCWork 能在本机创建独立桌面。Windows 防火墙默认仍拦外部 3389，外部连不进来。

具体会：把启动器装到 `%ProgramData%\PCWork\bin`，把 `TermService` 设为自动启动，并写 `fDenyTSConnections=0`。

### 面板里没有「安装并开启」或「更新启动器」按钮

这些按钮只在启动器缺失、需要更新或需要启用 Windows 子会话时出现。`setup.state` 为 `ready` 时启动器和子会话都已就绪，不需要再点。当前状态看面板的状态卡。

### 更新插件后，原生程序会更新吗

会。大多数原生程序随插件包更新，重启 DSH 后使用新副本。

启动器 `pcwork-launch.exe` 装在 `%ProgramData%\PCWork\bin`，作为 Windows 服务运行，不随插件包自动替换。面板显示「更新启动器」时点一次完成升级（一次 UAC）。

### 面板安装失败，怎么手工安装

这只用于源码运行。把 `native/out/pcwork-launch.exe` 复制到 `%TEMP%`，再运行 `pcwork-launch.exe --install`。不能从仓库根直接运行。

## 使用

### 独立桌面自动关闭了

默认 agent 停止操作 5 分钟后，PCWork 会自动关闭独立桌面，释放 Windows 子会话。状态牌会显示自动关闭倒计时；后台命令还在跑时不会关。重新打开即可。

要改时长，在设置菜单的 PCWork 项目里改「空闲自动关闭」（配置键 `idleCloseSeconds`）；单次续期上限在同一页的「单次续期上限」里改（配置键 `idleRenewMaxSeconds`）。只这一次要跨过空闲窗口，让 agent 调 `pcwork_session renew` 续期。见[配置项](configuration.md#子会话与租约)。

### 远程控制软件连上后看不到自己的桌面

独立桌面是一个真实的 Windows 子会话，远程控制软件会把它当成一台新登录的电脑。子会话存在期间从主控端连进来，画面会落到独立桌面。要回到主桌面，先关闭独立桌面。

### 打开时提示会话被占用

Windows 同时只允许一个子会话。远程控制软件、另一个用户或残留会话占着名额时，`open` 会报 `child_session_occupied`；提示 `child_session_ghost` 时会话表里查不到占用方但名额没释放，重启电脑后再试。

在设置页的「高级」选项卡打开「强制关闭被占用的会话」（`takeOverForeignChildSession`）后才会注销占用名额的 Windows 会话，默认不开。

## 系统

### 非 Windows 系统能用吗

不提供桌面功能。插件在非 Windows 宿主上照常加载，但不注册 `pcwork_*` 工具，右侧面板写明原因。接口返回 `platform_unsupported`。

## 凭据

### 账户没有密码怎么办

Windows 默认不允许空白密码的本地账户远程登录，对应策略是「账户：限制使用空密码的本地账户仅进行控制台登录」（`LimitBlankPasswordUse`，默认开启）。独立桌面走远程桌面协议，所以账户必须有密码，插件才能登录。

先给这个账户设置一个密码，再在面板点「设置登录密码」，或在设置页「高级」选项卡的「登录密码」里填写。设置密码后日常仍可以用 PIN 或 Windows Hello 登录，插件需要的是账户密码本身。

### 不用面板怎么设置登录密码

在插件包目录执行：

```powershell
powershell -ExecutionPolicy Bypass -File native\credential\store-credential.ps1
```

脚本把密码以 Windows DPAPI 密文写入 `%USERPROFILE%\.dsh\pcwork\credential.dpapi`，只有当前 Windows 账户能解密。

### 想用环境变量提供密码

在设置页的「高级」选项卡把「凭据通道」改为「环境变量」，密码放进「密码环境变量」指向的环境变量（默认 `PCWORK_DESKTOP_PASSWORD`）。插件通过 stdin 交给会话服务，明文不会出现在进程命令行里。
