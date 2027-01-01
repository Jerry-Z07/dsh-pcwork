// PCWork 客户端设置页：字段字典、表单模型接线与插件设置槽位注册。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.settings.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");

    const { h, boot, callApi, explainError } = require("dsh-pcwork/client.shared.js");
    const primitives = require("@deepseek-ai/dsh-client-ui-primitives");

    /** profile 条目 id：设置服务的命名空间，与 cordis.patch.yml 里那一行同名 */
    const SETTINGS_NS = "pcwork";

    /** 设置页文案的 locale 命名空间 */
    const SETTINGS_LOCALE = "dsh-pcwork/settings";

    /** 设置页改的字段：键就是 profile 配置键，页面按这个顺序排 */
    const SETTINGS_FIELDS = [
      "previewMode", "previewAspect", "pipMode", "streamTransport",
      "streamCodec", "streamFps", "streamBitrate", "streamWidth", "streamHeight", "ffmpegPath",
      "desktopWidth", "desktopHeight", "windowAutoPark", "idleCloseSeconds", "idleRenewMaxSeconds",
      "sessionHud", "keepSessionWhenClosed", "takeOverForeignChildSession",
      "passwordMode", "passwordEnvVar",
      "browserPath", "browserDriver",
      "mainDesktopHud", "mainDesktopElevate", "inputQuietMs", "inputQuietMaxWaitMs",
      "uiEffectWaitMs", "execPromoteOnTimeout",
    ];

    /** 出流编码族，与 Config 里那个枚举同序 */
    const CODEC_VALUES = ["auto", "h264", "hevc", "av1"];

    /** 预览传输，与 Config 里那个枚举同序 */
    const TRANSPORT_VALUES = ["auto", "webcodecs"];

    /** 画中画出现时机，与 Config 里那个枚举同序 */
    const PIP_VALUES = ["auto", "manual"];

    /** 桌面模式，与 Config 里那个枚举同序 */
    const PREVIEW_MODE_VALUES = ["web", "client"];

    /** 预览比例，与 Config 里那个枚举同序 */
    const PREVIEW_VALUES = ["auto", "16:9", "16:10", "4:3", "21:9"];

    /** 网页操作驱动，与 Config 里那个枚举同序 */
    const BROWSER_DRIVER_VALUES = ["auto", "playwright-cli", "agent-browser", "none"];

    /** 凭据通道，与 Config 里那个枚举同序 */
    const PASSWORD_MODE_VALUES = ["dpapi", "env", "none"];

    /** 设置页文案：zh 与 en 必须齐全（locale 服务的约定） */
    const SETTINGS_DICTIONARY = {
      zh: {
        groupView: "观看",
        groupPicture: "画面",
        groupDesktop: "独立桌面",
        groupCredential: "凭据",
        groupLauncher: "启动器服务",
        launcherRunning: "运行中",
        launcherStopped: "已安装，未运行",
        launcherNotInstalled: "未安装",
        launcherUnknown: "状态未知",
        launcherChecking: "正在读取状态…",
        launcherInstalling: "等待安装或管理员确认…",
        launcherUninstalling: "等待管理员确认，正在卸载…",
        launcherInstall: "安装启动器服务",
        launcherUninstall: "卸载启动器服务",
        launcherInstallBusy: "安装中…",
        launcherUninstallBusy: "卸载中…",
        cancel: "取消",
        launcherConfirmTitle: "卸载启动器服务？",
        launcherConfirmBody1: "会关闭当前的独立桌面，并卸载系统服务和启动器文件。保存的密码、浏览器登录状态和操作配方会保留。",
        launcherConfirmBody2: "如果你在其他 DSH profile 里也装了 PCWork，它们的启动器也会受影响。",
        launcherRemoveDataLabel: "同时删除保存的密码和本机数据",
        launcherRemoveDataHint: "包含浏览器登录状态和操作配方，重装后不会恢复。",
        launcherCancel: "已取消，没有删除任何数据。",
        launcherPending: "管理员确认还没完成；如果安全桌面上有确认窗口，处理后重新操作。",
        launcherIncomplete: "启动器卸载没完成，部分组件可能还在；状态已刷新。",
        launcherMissingSource: "找不到可用于卸载的启动器程序；可以重新安装插件后再卸载。",
        launcherBusy: "独立桌面正被其他对话使用，先关闭它再卸载。",
        launcherPartialNote: "服务已卸载，但有少量残留项未删掉。",
        launcherRemovedHint: "启动器已卸载。要移除插件包，请到 DSH 插件管理页继续卸载。",
        groupBrowser: "浏览器",
        groupMain: "主桌面与响应",
        codec: "画面编码",
        codecHint: "按硬件自动选择编码器；当前浏览器无法解码时切换到 H.264。",
        transport: "预览传输",
        transportHint: "自动先试 WebRTC，连不上改用 WebCodecs。本机连接时 WebCodecs 少一层抖动缓冲，延迟更低；重新打开预览生效。",
        fps: "帧率",
        fpsHint: "画面捕获的帧率，保存后立即重启预览。",
        bitrateLabel: "出流码率（Mbps）",
        bitrateHint: "0 表示自动。",
        bitrateHelpLabel: "码率说明",
        bitrateHelp: "自动档按出流尺寸与帧率推算，每像素每帧 0.25 bit，结果限制在 4–60 Mbps。独立桌面开着时保存会重启预览流立即生效。",
        output: "画面尺寸",
        outputHint: "预览画面的输出尺寸；原始尺寸表示不缩放，也可以直接填写宽高。",
        desktop: "桌面尺寸",
        desktopHint: "独立桌面的分辨率；跟随主显示器时使用主显示器的尺寸。也可以直接填写宽高，两项都大于 0 才生效。独立桌面开着时修改会重新设置桌面。",
        width: "宽",
        height: "高",
        previewAspect: "预览比例",
        previewAspectHint: "跟随桌面时按桌面实际分辨率显示；固定比例只改变预览外框，画面等比缩放。",
        aspectAuto: "跟随桌面",
        previewMode: "桌面模式",
        previewModeHint: "窗口模式：观看与接管都用观看端窗口，由你在面板点开。网页模式：预览页、画中画与接管都在浏览器里。",
        modeWindow: "窗口模式",
        modeWeb: "网页模式",
        pip: "画中画",
        pipHint: "自动：有新画面就出现；手动：只在侧栏点「显示画中画」之后出现。",
        idleClose: "空闲自动关闭（秒）",
        idleCloseHint: "多久没有操作后自动关闭独立桌面；0 表示不自动关闭。",
        idleRenew: "单次续期上限（秒）",
        idleRenewHint: "每次续期最多延长多少秒；0 表示不能续期，更长的等待需要分次续期。",
        idleRenewDisabledHint: "空闲自动关闭已设为 0，无需续期",
        browserPath: "浏览器可执行文件",
        browserPathHint: "Chrome 或 Edge 的完整路径；留空自动查找。",
        browserDriver: "页面操作驱动",
        browserDriverHint: "自动依次查找 playwright-cli 和 agent-browser；「仅 CDP」只返回调试地址，页面操作交给你的 CDP 客户端。",
        browserDriverNone: "仅 CDP",
        browserAccess: "接入方式",
        browserAccessHint: "浏览器插件复用你的登录态；独立浏览器在 PCWork 的隔离桌面里运行。",
        browserAccessExtension: "浏览器插件",
        browserAccessCdp: "独立浏览器",
        browserAccessDsh: "dsh-browser",
        browserAccessNone: "不使用浏览器",
        browserExtensionLabel: "扩展适配器",
        browserExtensionHint: "使用 Chrome 或 Edge 里的 WorkBuddy 或 MiniMax Code 扩展，复用登录态。",
        browserChoiceReloadHint: "接入方式与扩展适配器属于启动期配置，应用后会保存并重载 PCWork 插件。",
        browserChoiceApply: "应用并重载",
        browserChoiceSaved: "已保存，正在重载插件…",
        browserDshNote: "用户浏览器由已安装的 dsh-browser 提供，PCWork 不重复接入。",
        browserNoneNote: "浏览器操作已关闭，pcwork_browser 只保留状态查询。",
        keepSession: "关闭时保留子会话",
        keepSessionHint: "排障用。关闭桌面后仍保留子会话，它会一直占用 Windows 唯一的子会话名额，直到手动注销或重启电脑。",
        takeOver: "强制关闭被占用的会话",
        takeOverHint: "打开独立桌面时，如果子会话名额被其他程序或用户占用，会注销占着名额的 Windows 会话；其中运行的程序和未保存的内容都会丢失。",
        passwordMode: "凭据通道",
        passwordModeHint: "DPAPI：使用 PCWork 面板保存的密码；环境变量：密码放在「密码环境变量」指向的环境变量里；不使用密码：跳过凭据读取，仅用于调试，这样 PCWork 无法建立独立桌面。",
        env: "环境变量",
        passwordModeNone: "不使用密码（调试）",
        passwordEnvVar: "密码环境变量",
        passwordEnvVarHint: "「环境变量」通道读取的变量名。",
        passwordNoneNote: "跳过凭据读取，PCWork 无法建立独立桌面，仅用于调试",
        on: "开启",
        off: "关闭",
        auto: "自动",
        manual: "手动",
        native: "原始尺寸",
        follow: "跟随主显示器",
        reset: "恢复默认",
        overridden: "已覆盖",
        unsaved: "有未保存的更改",
        discard: "放弃更改",
        unavailable: "设置只能在插件运行时修改。",
        readOnly: "当前配置由更高优先级的来源管理，不能修改。",
        save: "保存",
        saving: "保存中…",
        saveFailed: "保存失败，草稿已保留。",
        invalidInteger: "请输入有效的整数",
        invalidValue: "请输入有效的值",
        password: "登录密码",
        passwordHint: "以 DPAPI 密文保存在本机，只有当前 Windows 账户能解开；用于登录独立桌面。",
        passwordPlaceholder: "输入当前 Windows 账户的密码",
        passwordSave: "保存密码",
        passwordSaved: "已保存密码。",
        ffmpegPathLabel: "ffmpeg 路径",
        ffmpegPathHint: "留空从 PATH 查找；下次启动或重开预览流时生效。",
        windowAutoParkLabel: "自动停靠窗口",
        windowAutoParkHint: "下次打开独立桌面时按新值停靠窗口。",
        sessionHudLabel: "独立桌面状态牌",
        sessionHudHint: "下次打开独立桌面时决定是否推送状态牌。",
        mainDesktopHudLabel: "主桌面操作提示",
        mainDesktopHudHint: "下次启动主桌面控制通道时生效。",
        mainDesktopElevateLabel: "允许提权代理",
        mainDesktopElevateHint: "下一次主桌面动作立即生效。",
        inputQuietMsLabel: "输入静默期（毫秒）",
        inputQuietMsHint: "用户刚动过键鼠时，等桌面安静这么久再派发输入；0 关闭。",
        inputQuietMaxWaitMsLabel: "静默期最长等待（毫秒）",
        inputQuietMaxWaitMsHint: "用户持续操作时最多等这么久就直接派发。",
        uiEffectWaitMsLabel: "界面变化等待（毫秒）",
        uiEffectWaitMsHint: "界面动作后等待可见变化的最长毫秒数；0 只读取一次。",
        execPromoteOnTimeoutLabel: "超时转后台",
        execPromoteOnTimeoutHint: "前台命令到点仍在运行时转为后台任务，而不是直接结束进程树。",
      },
      en: {
        groupView: "Viewing",
        groupPicture: "Picture",
        groupDesktop: "Dedicated desktop",
        groupCredential: "Credentials",
        groupLauncher: "Launcher service",
        launcherRunning: "Running",
        launcherStopped: "Installed, not running",
        launcherNotInstalled: "Not installed",
        launcherUnknown: "Status unknown",
        launcherChecking: "Checking status…",
        launcherInstalling: "Waiting for installation or admin approval…",
        launcherUninstalling: "Waiting for admin approval and uninstalling…",
        launcherInstall: "Install launcher service",
        launcherUninstall: "Uninstall launcher service",
        launcherInstallBusy: "Installing…",
        launcherUninstallBusy: "Uninstalling…",
        cancel: "Cancel",
        launcherConfirmTitle: "Uninstall the launcher service?",
        launcherConfirmBody1: "This closes the current dedicated desktop and removes the system service and launcher files. Your saved password, browser sign-in state, and recipes are kept.",
        launcherConfirmBody2: "If PCWork is also installed in another DSH profile, its launcher will be removed too.",
        launcherRemoveDataLabel: "Also delete the saved password and local data",
        launcherRemoveDataHint: "Includes browser sign-in state and recipes. Reinstalling will not restore them.",
        launcherCancel: "Cancelled. No data was deleted.",
        launcherPending: "Admin approval has not completed. Handle any prompt on the secure desktop, then try again.",
        launcherIncomplete: "Launcher uninstall did not finish and some components remain. Status has been refreshed.",
        launcherMissingSource: "The launcher executable for uninstall is missing. Reinstall the plugin, then uninstall again.",
        launcherBusy: "Another conversation is using the dedicated desktop. Close it before uninstalling.",
        launcherPartialNote: "The service is uninstalled, but a few leftover items could not be deleted.",
        launcherRemovedHint: "Launcher removed. To remove the plugin package, continue uninstalling in DSH plugin management.",
        groupBrowser: "Browser",
        groupMain: "Main desktop and response",
        codec: "Stream codec",
        codecHint: "Picks an encoder for the available hardware. Falls back to H.264 when the current browser cannot decode the selected codec.",
        transport: "Preview transport",
        transportHint: "Auto tries WebRTC first and falls back to WebCodecs. On local connections, WebCodecs skips the jitter buffer and adds less latency. Reopen the preview to apply.",
        fps: "Frame rate",
        fpsHint: "Capture frame rate. Saving restarts the preview.",
        bitrateLabel: "Stream bitrate (Mbps)",
        bitrateHint: "0 means auto.",
        bitrateHelpLabel: "About stream bitrate",
        bitrateHelp: "Auto derives the bitrate from the output size and frame rate at 0.25 bit per pixel per frame, clamped to 4–60 Mbps. Saving while the dedicated desktop is open restarts the preview stream immediately.",
        output: "Frame size",
        outputHint: "Output size of the preview stream. Original size means no scaling; you can also fill in width and height directly.",
        desktop: "Desktop size",
        desktopHint: "Resolution of the dedicated desktop. Follow primary display uses the primary display's current size. You can also enter width and height directly; both must be greater than 0. Changing it while the desktop is open resets the desktop.",
        width: "Width",
        height: "Height",
        previewAspect: "Preview aspect",
        previewAspectHint: "Follow desktop uses the desktop's actual resolution; fixed ratios change only the preview frame, with the picture scaled to fit.",
        aspectAuto: "Follow desktop",
        previewMode: "Desktop mode",
        previewModeHint: "Window mode: watch and take over in the viewer window, which you open from the panel. Web mode: preview page, picture-in-picture, and takeover all stay in the browser.",
        modeWindow: "Window mode",
        modeWeb: "Web mode",
        pip: "Picture-in-picture",
        pipHint: "Auto shows it whenever a viewable stream starts; manual shows it only after you click the picture-in-picture button in the sidebar.",
        idleClose: "Idle auto-close (seconds)",
        idleCloseHint: "Close the dedicated desktop after this many seconds without activity; 0 disables auto-close.",
        idleRenew: "Max renewal (seconds)",
        idleRenewHint: "Longest single renewal in seconds; 0 disables renewal, longer waits need multiple renewals.",
        idleRenewDisabledHint: "Auto-close is disabled, so renewal is not needed",
        browserPath: "Browser executable",
        browserPathHint: "Full path to Chrome or Edge; leave empty to detect automatically.",
        browserDriver: "Page driver",
        browserDriverHint: "Auto tries playwright-cli, then agent-browser. CDP only returns the debug address; use your own CDP client to drive the page.",
        browserDriverNone: "CDP only",
        browserAccess: "Access mode",
        browserAccessHint: "Browser extension reuses your signed-in browser; standalone browser runs in PCWork's isolated desktop.",
        browserAccessExtension: "Browser extension",
        browserAccessCdp: "Standalone browser",
        browserAccessDsh: "dsh-browser",
        browserAccessNone: "No browser",
        browserExtensionLabel: "Extension adapter",
        browserExtensionHint: "Uses the WorkBuddy or MiniMax Code extension in Chrome or Edge and reuses your sign-in.",
        browserChoiceReloadHint: "Access mode and extension adapter are startup settings; applying saves them and reloads the PCWork plugin.",
        browserChoiceApply: "Apply and reload",
        browserChoiceSaved: "Saved; reloading the plugin…",
        browserDshNote: "The installed dsh-browser provides your browser; PCWork does not register another one.",
        browserNoneNote: "Browser actions are off; pcwork_browser only reports status.",
        keepSession: "Keep child session on close",
        keepSessionHint: "Diagnostic switch. Closing the desktop keeps the child session, which keeps occupying the single Windows child-session slot until you log it off or restart the computer.",
        takeOver: "Close an occupied session",
        takeOverHint: "When opening the desktop, if another program or user holds the child-session slot, the Windows session holding it is logged off; running programs and unsaved work in it are lost.",
        passwordMode: "Credential source",
        passwordModeHint: "DPAPI: uses the password saved in the PCWork panel; Environment: the password goes in the environment variable named by Password variable; No password: skips credential lookup and is for debugging only; with it PCWork cannot create a desktop.",
        env: "Environment",
        passwordModeNone: "No password (debug)",
        passwordEnvVar: "Password environment variable",
        passwordEnvVarHint: "Variable read when the credential source is Environment.",
        passwordNoneNote: "Skips credentials so PCWork cannot create a desktop; for debugging only",
        on: "On",
        off: "Off",
        auto: "Auto",
        manual: "Manual",
        native: "Original size",
        follow: "Follow primary display",
        reset: "Reset",
        overridden: "Overridden",
        unsaved: "Unsaved changes",
        discard: "Discard changes",
        unavailable: "Settings can be changed only while the plugin is running.",
        readOnly: "A higher-priority source manages this configuration.",
        save: "Save",
        saving: "Saving…",
        saveFailed: "Save failed; the draft was kept.",
        invalidInteger: "Enter a whole number",
        invalidValue: "Enter a valid value",
        password: "Sign-in password",
        passwordHint: "Stored on this machine as a DPAPI blob that only the current Windows account can decrypt; used to sign in to the dedicated desktop.",
        passwordPlaceholder: "Enter the current Windows account password",
        passwordSave: "Save password",
        passwordSaved: "Password saved.",
        ffmpegPathLabel: "ffmpeg path",
        ffmpegPathHint: "Leave empty to search PATH; takes effect on the next stream start or restart.",
        windowAutoParkLabel: "Auto-park window",
        windowAutoParkHint: "Applies the next time the dedicated desktop opens.",
        sessionHudLabel: "Desktop status badge",
        sessionHudHint: "Applies the next time the dedicated desktop opens.",
        mainDesktopHudLabel: "Main desktop activity badge",
        mainDesktopHudHint: "Applies the next time the main desktop channel starts.",
        mainDesktopElevateLabel: "Allow elevation broker",
        mainDesktopElevateHint: "Applies to the next main desktop action.",
        inputQuietMsLabel: "Input quiet period (ms)",
        inputQuietMsHint: "Wait this long after recent user input before dispatching; 0 disables.",
        inputQuietMaxWaitMsLabel: "Max quiet wait (ms)",
        inputQuietMaxWaitMsHint: "Upper bound while the user keeps interacting.",
        uiEffectWaitMsLabel: "UI effect wait (ms)",
        uiEffectWaitMsHint: "Longest wait for a visible change after a UI action; 0 reads once.",
        execPromoteOnTimeoutLabel: "Promote timed-out commands",
        execPromoteOnTimeoutHint: "Move a still-running foreground command to the background instead of killing its process tree.",
      },
    };

    /**
     * 编码族字段的规格：枚举值原样读写，auto 是默认值，按 unset 提交。
     */
    const codecSpec = {
      field: "streamCodec",
      format: (value) => (CODEC_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!CODEC_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /** 传输偏好的规格：auto 是默认值，按 unset 提交 */
    const transportSpec = {
      field: "streamTransport",
      format: (value) => (TRANSPORT_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!TRANSPORT_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /** 画中画时机的规格：auto 是默认值，按 unset 提交 */
    const pipSpec = {
      field: "pipMode",
      format: (value) => (PIP_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!PIP_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /** 预览比例的规格：auto 是默认值，按 unset 提交 */
    const previewSpec = {
      field: "previewAspect",
      format: (value) => (PREVIEW_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!PREVIEW_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /**
     * 数值字段的规格：屏幕上是十进制文本，提交时还原成整数。
     * 填回字段默认值等同「恢复默认」，按 unset 提交，profile 里不留这条覆盖。
     * @param {string} field 配置键
     * @param {number} fallback 该键在 Config 里的默认值
     * @param {number} min 允许的最小整数，默认 0 与 z.natural() 一致
     */
    function numberSpec(field, fallback, min = 0) {
      return {
        field,
        format: (value) => String(value === undefined || value === null ? fallback : value),
        parse: (text) => {
          const trimmed = String(text).trim();
          const number = Number(trimmed);
          if (trimmed === "" || !Number.isInteger(number) || number < min) return undefined;
          return number === fallback ? { kind: "clear" } : { kind: "set", value: number };
        },
      };
    }

    /**
     * 出流码率的规格：界面按 Mbps 显示与输入，提交时换算成 bps。
     * 0 是自动档的默认值，按 unset 提交；负数、非数字与空串都不接受。
     */
    const bitrateSpec = {
      field: "streamBitrate",
      format: (value) => {
        const number = Number(value);
        if (value === undefined || value === null || !Number.isFinite(number) || number < 0) return "0";
        return String(number / 1_000_000);
      },
      parse: (text) => {
        const trimmed = String(text).trim();
        if (trimmed === "") return undefined;
        const number = Number(trimmed);
        if (!Number.isFinite(number) || number < 0) return undefined;
        const bps = Math.round(number * 1_000_000);
        return bps === 0 ? { kind: "clear" } : { kind: "set", value: bps };
      },
    };

    /**
     * 枚举字段的规格：默认值按 unset 提交，其余值原样写入。
     * @param {string} field 配置键
     * @param {string[]} values 可选值
     * @param {string} fallback 默认值
     */
    function enumSpec(field, values, fallback) {
      return {
        field,
        format: (value) => (values.includes(value) ? value : fallback),
        parse: (text) => {
          if (!values.includes(text)) return undefined;
          return text === fallback ? { kind: "clear" } : { kind: "set", value: text };
        },
      };
    }

    /**
     * 文本字段的规格：空串与默认值按 unset 提交，保留用户填写的其余文本。
     * @param {string} field 配置键
     * @param {string} fallback 默认值
     */
    function textSpec(field, fallback) {
      return {
        field,
        format: (value) => (value === undefined || value === null ? fallback : String(value)),
        parse: (text) => {
          const value = String(text).trim();
          return value === "" || value === fallback ? { kind: "clear" } : { kind: "set", value };
        },
      };
    }

    /**
     * 布尔字段的规格：两个固定选项，默认值按 unset 提交。
     * @param {string} field 配置键
     * @param {boolean} fallback 默认值
     */
    function booleanSpec(field, fallback) {
      return {
        field,
        format: (value) => String(value === undefined || value === null ? fallback : value),
        parse: (text) => {
          if (text !== "true" && text !== "false") return undefined;
          const value = text === "true";
          return value === fallback ? { kind: "clear" } : { kind: "set", value };
        },
      };
    }

    /**
     * 草稿按暂存时的 revision 提交，宿主在 volatile 值生效后还可能再涨一次；
     * 提交前换成最新 revision，失败且 revision 又变了就重试一次，避免第二次保存误报冲突。
     * @param {object} scope configForms 给的命名空间表单
     */
    function revisionSafeScope(scope) {
      const latest = () => scope.getSnapshot().revision;
      return {
        getSnapshot: () => scope.getSnapshot(),
        subscribe: (listener) => scope.subscribe(listener),
        mutate: async (ops, expectedRevision) => {
          const revision = latest();
          if (await scope.mutate(ops, revision ?? expectedRevision)) return true;
          const retry = latest();
          return retry !== revision ? await scope.mutate(ops, retry) : false;
        },
      };
    }

    /**
     * 设置页的控制器：把共享表单包成一个快照 store（组件读）和四个动作（组件写）。
     * 草稿、修订号与保存结果都由 SettingsFormModel 管，这里只负责投影成组件认得的形状。
     * @param {object} scope `ctx.configForms.get(命名空间)` 给的表单
     */
    function createSettingsController(scope) {
      const form = new primitives.SettingsFormModel(revisionSafeScope(scope), [
        enumSpec("previewMode", PREVIEW_MODE_VALUES, "client"),
        previewSpec,
        pipSpec,
        transportSpec,
        codecSpec,
        numberSpec("streamFps", 30, 1),
        bitrateSpec,
        numberSpec("streamWidth", 0),
        numberSpec("streamHeight", 0),
        textSpec("ffmpegPath", ""),
        numberSpec("desktopWidth", 0),
        numberSpec("desktopHeight", 0),
        booleanSpec("windowAutoPark", true),
        numberSpec("idleCloseSeconds", 300),
        numberSpec("idleRenewMaxSeconds", 3600),
        booleanSpec("sessionHud", true),
        booleanSpec("keepSessionWhenClosed", false),
        booleanSpec("takeOverForeignChildSession", false),
        enumSpec("passwordMode", PASSWORD_MODE_VALUES, "dpapi"),
        textSpec("passwordEnvVar", "PCWORK_DESKTOP_PASSWORD"),
        textSpec("browserPath", ""),
        enumSpec("browserDriver", BROWSER_DRIVER_VALUES, "auto"),
        booleanSpec("mainDesktopHud", true),
        booleanSpec("mainDesktopElevate", true),
        numberSpec("inputQuietMs", 500),
        numberSpec("inputQuietMaxWaitMs", 1000),
        numberSpec("uiEffectWaitMs", 500),
        booleanSpec("execPromoteOnTimeout", true),
      ]);
      /** 每次重渲染取一致的一帧：宿主的表单状态 + 二十八个字段各自的草稿 */
      const project = () => {
        const fields = {};
        for (const field of SETTINGS_FIELDS) fields[field] = form.field(field);
        return { shell: form.shell(), fields };
      };
      return {
        hooks: { pcworkSettings: form.bind(project) },
        actions: form.actions(),
        dispose: () => form.dispose(),
      };
    }

    /**
     * 选择器的选项表：当前值不在预设里时补一项，选择器才不会出现无选中态。
     * @param {Array<object>} presets 预设项，带 value 与 label
     * @param {string} current 当前生效值
     * @param {string} currentLabel 补进来那项的文案
     */
    function withCurrent(presets, current, currentLabel) {
      if (presets.some((preset) => preset.value === current)) return presets;
      return [{ value: current, label: currentLabel }, ...presets];
    }

    /**
     * 已覆盖徽标与恢复默认按钮：开关行与选择器共用。
     * @param {object} props {overridden, disabled, overriddenLabel, resetLabel, onReset}
     */
    function OverriddenActions(props) {
      if (!props.overridden) return null;
      return h("span", { className: "pcw-set-badges" }, [
        h(primitives.Tag, { key: "tag", tone: "neutral" }, props.overriddenLabel),
        h("button", {
          key: "reset",
          type: "button",
          className: "pcw-reset",
          disabled: props.disabled,
          onClick: props.onReset,
        }, props.resetLabel),
      ]);
    }

    /**
     * 一组预设值：标签、提示与恢复默认。选中即暂存，保存才写进配置。
     * @param {object} props {id, label, hint, extra, options, value, currentLabel, overridden, disabled, overriddenLabel, resetLabel, onSelect, onReset}
     */
    function ChoiceField(props) {
      const options = withCurrent(props.options, props.value, props.currentLabel);
      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
          h(OverriddenActions, {
            key: "actions",
            overridden: props.overridden,
            disabled: props.disabled,
            overriddenLabel: props.overriddenLabel,
            resetLabel: props.resetLabel,
            onReset: props.onReset,
          }),
        ]),
        h("div", { className: "pcw-set-choice", key: "control" }, [
          h(primitives.SegmentedControl, {
            key: "segmented",
            id: props.id,
            label: props.label,
            value: props.value,
            options: options.map((option) => ({ value: option.value, label: option.label })),
            disabled: props.disabled,
            onChange: (next) => props.onSelect(options.find((option) => option.value === next)),
          }),
        ]),
        props.hint ? h("div", { className: "pcw-set-hint", key: "hint" }, props.hint) : null,
        props.extra ?? null,
      ]);
    }

    /**
     * 宽高直接输入：预设之外的分辨率，两个输入都大于 0 才生效。
     * @param {object} props {id, width, height, widthLabel, heightLabel, disabled, onWidth, onHeight}
     */
    function SizeRow(props) {
      return h("div", { className: "pcw-set-sizes", key: "sizes" }, [
        h("label", { className: "pcw-set-size", key: "width" }, [
          h("span", { key: "label" }, props.widthLabel),
          h("input", {
            key: "input",
            id: `${props.id}-width`,
            className: "pcw-set-input",
            type: "text",
            inputMode: "numeric",
            value: props.width,
            disabled: props.disabled,
            "aria-label": props.widthLabel,
            onChange: (event) => props.onWidth(event.target.value),
          }),
        ]),
        h("span", { className: "pcw-set-times", key: "times", "aria-hidden": "true" }, "×"),
        h("label", { className: "pcw-set-size", key: "height" }, [
          h("span", { key: "label" }, props.heightLabel),
          h("input", {
            key: "input",
            id: `${props.id}-height`,
            className: "pcw-set-input",
            type: "text",
            inputMode: "numeric",
            value: props.height,
            disabled: props.disabled,
            "aria-label": props.heightLabel,
            onChange: (event) => props.onHeight(event.target.value),
          }),
        ]),
      ]);
    }

    /**
     * 单个数值或文本输入：直接复用宿主的 SettingsValueField，自带标签关联、
     * 已覆盖徽标、恢复默认与错误提示。
     * @param {object} props SettingsValueField 所需字段
     */
    function ValueField(props) {
      return h(primitives.SettingsValueField, {
        id: props.id,
        label: props.label,
        hint: props.hint,
        help: props.help,
        text: props.text,
        overridden: props.overridden,
        invalid: props.invalid,
        overriddenLabel: props.overriddenLabel,
        resetLabel: props.resetLabel,
        invalidLabel: props.invalidLabel,
        disabled: props.disabled,
        numeric: props.numeric === true,
        placeholder: props.placeholder,
        onEdit: props.onEdit,
        onReset: props.onReset,
      });
    }

    /**
     * 布尔开关行：左侧标签、提示与已覆盖操作，右侧 Switch；提示元素通过
     * describedBy 关联到开关，键盘可聚焦、读屏可读用途与后果。
     * @param {object} props {id, label, hint, checked, overridden, disabled, overriddenLabel, resetLabel, onChange, onReset}
     */
    function SwitchField(props) {
      const hintId = `${props.id}-hint`;
      return h("div", { className: "pcw-set-field pcw-set-switch", id: props.id }, [
        h("div", { className: "pcw-set-switch-copy", key: "copy" }, [
          h("div", { className: "pcw-set-head", key: "head" }, [
            h("span", { className: "pcw-set-label", key: "label" }, props.label),
            h(OverriddenActions, {
              key: "actions",
              overridden: props.overridden,
              disabled: props.disabled,
              overriddenLabel: props.overriddenLabel,
              resetLabel: props.resetLabel,
              onReset: props.onReset,
            }),
          ]),
          props.hint ? h("div", { className: "pcw-set-hint", key: "hint", id: hintId }, props.hint) : null,
        ]),
        h(primitives.Switch, {
          key: "switch",
          checked: props.checked,
          onChange: (next) => props.onChange(next),
          label: props.label,
          disabled: props.disabled,
          describedBy: props.hint ? hintId : undefined,
        }),
      ]);
    }

    /**
     * 登录密码输入：密码不进设置表单，保存时单独 POST，写成 DPAPI 密文。
     * 输入框只留本地状态，保存成功后清空，不写回 profile。
     * @param {object} props {id, label, hint, placeholder, saveLabel, savedLabel, disabled}
     */
    function PasswordField(props) {
      const [value, setValue] = react.useState("");
      const [phase, setPhase] = react.useState("idle");
      const [message, setMessage] = react.useState("");

      const save = () => {
        if (props.disabled || phase === "saving") return;
        if (value.length === 0) {
          setPhase("error");
          setMessage(explainError({ code: "credential_empty" }));
          return;
        }
        setPhase("saving");
        setMessage("");
        callApi("/credential/save", "POST", { password: value })
          .then(() => {
            setValue("");
            setPhase("saved");
            setMessage(props.savedLabel);
          })
          .catch((error) => {
            setPhase("error");
            setMessage(explainError(error));
          });
      };

      return h("div", { className: "pcw-set-field", id: props.id }, [
        h("span", { className: "pcw-set-label", key: "label" }, props.label),
        h("div", { className: "pcw-set-row", key: "row" }, [
          h("input", {
            key: "input",
            id: `${props.id}-input`,
            className: "pcw-set-input pcw-set-input-wide",
            type: "password",
            autoComplete: "new-password",
            placeholder: props.placeholder,
            value,
            disabled: props.disabled || phase === "saving",
            "aria-label": props.label,
            onChange: (event) => {
              setValue(event.target.value);
              if (phase === "error" || phase === "saved") { setPhase("idle"); setMessage(""); }
            },
            onKeyDown: (event) => { if (event.key === "Enter") { event.preventDefault(); save(); } },
          }),
          h("button", {
            key: "save",
            type: "button",
            className: "pcw-btn",
            disabled: props.disabled || phase === "saving",
            onClick: save,
          }, props.saveLabel),
        ]),
        props.hint ? h("div", { className: "pcw-set-hint", key: "hint" }, props.hint) : null,
        message.length === 0
          ? null
          : h("div", {
              key: "msg",
              className: "pcw-set-hint",
              role: phase === "error" ? "alert" : "status",
            }, message),
      ]);
    }

    /**
     * 插件设置页：六个分组卡片一次性铺开，底部固定操作条负责保存与放弃。
     * props 由槽位注入：`view`、`t`，以及控制器给的 `edit / resetField / save / discard`。
     * @param {object} props 槽位注入的 props
     */
    function launcherErrorText(error, t) {
      switch (error?.code) {
        case "launcher_uninstall_cancelled": return t("launcherCancel");
        case "launcher_uninstall_pending": return t("launcherPending");
        case "launcher_uninstall_incomplete": return t("launcherIncomplete");
        case "launcher_source_missing": return t("launcherMissingSource");
        case "desktop_busy": return t("launcherBusy");
        default: return explainError(error);
      }
    }

    /** 启动器原生层卡片独立持有 hooks：不增加 PcworkSettingsPage 顶层 hook 数量。 */
    function LauncherServiceCard({ t, disabled }) {
      const [setupState, setSetupState] = react.useState({ loading: true, launcher: undefined, unknown: false });
      const [phase, setPhase] = react.useState("idle");
      const [busyKind, setBusyKind] = react.useState("");
      const [notice, setNotice] = react.useState({ tone: "", text: "", justUninstalled: false });
      const [confirmOpen, setConfirmOpen] = react.useState(false);
      const [removeData, setRemoveData] = react.useState(false);
      const busy = phase === "running";

      const applyPayload = (payload) => {
        const launcher = payload?.checks?.launcher;
        setSetupState({
          loading: false,
          launcher: launcher && typeof launcher === "object" ? launcher : undefined,
          unknown: false,
        });
      };
      const refreshStatus = async () => {
        try {
          applyPayload(await callApi("/setup", "GET"));
        } catch {
          setSetupState({ loading: false, launcher: undefined, unknown: true });
        }
      };

      react.useEffect(() => {
        let active = true;
        callApi("/setup", "GET")
          .then((payload) => {
            if (!active) return;
            const launcher = payload?.checks?.launcher;
            setSetupState({
              loading: false,
              launcher: launcher && typeof launcher === "object" ? launcher : undefined,
              unknown: false,
            });
          })
          .catch(() => {
            if (active) setSetupState({ loading: false, launcher: undefined, unknown: true });
          });
        return () => { active = false; };
      }, []);

      const runInstall = async () => {
        if (phase !== "idle") return;
        setPhase("running");
        setBusyKind("install");
        setNotice({ tone: "", text: "", justUninstalled: false });
        try {
          applyPayload(await callApi("/install", "POST", { frameRateBoost: false }));
        } catch (error) {
          setNotice({ tone: "error", text: launcherErrorText(error, t), justUninstalled: false });
        } finally {
          setPhase("idle");
          setBusyKind("");
        }
      };

      const runUninstall = async () => {
        if (phase !== "idle") return;
        const wipeData = removeData;
        setConfirmOpen(false);
        setPhase("running");
        setBusyKind("uninstall");
        setNotice({ tone: "", text: "", justUninstalled: false });
        try {
          const payload = await callApi("/uninstall", "POST", { removeData: wipeData });
          applyPayload(payload);
          const warnings = payload?.uninstall?.warnings;
          setNotice(Array.isArray(warnings) && warnings.length > 0
            ? { tone: "warn", text: t("launcherPartialNote"), justUninstalled: false }
            : { tone: "", text: "", justUninstalled: true });
        } catch (error) {
          setNotice({ tone: "error", text: launcherErrorText(error, t), justUninstalled: false });
          if (error?.code === "launcher_uninstall_incomplete" || error?.code === "launcher_uninstall_pending") await refreshStatus();
        } finally {
          setPhase("idle");
          setBusyKind("");
        }
      };

      const syncDialog = (node) => {
        if (node === null || node === undefined) return;
        if (confirmOpen && node.open !== true) {
          if (typeof node.showModal === "function") node.showModal();
          else if (typeof node.setAttribute === "function") node.setAttribute("open", "");
          node.querySelector?.("#pcwork-launcher-cancel")?.focus();
        } else if (!confirmOpen && node.open === true) {
          if (typeof node.close === "function") node.close();
          else if (typeof node.removeAttribute === "function") node.removeAttribute("open");
        }
      };

      const launcher = setupState.launcher;
      const installed = launcher?.installed === true;
      const usable = launcher?.usable === true;
      const statusText = setupState.loading
        ? t("launcherChecking")
        : setupState.unknown
          ? t("launcherUnknown")
          : installed
            ? (usable ? t("launcherRunning") : t("launcherStopped"))
            : t("launcherNotInstalled");
      const busyText = !busy ? "" : busyKind === "install" ? t("launcherInstalling") : t("launcherUninstalling");

      return h("section", { className: "pcw-set-card", id: "pcwork-settings-launcher-card" }, [
        h("h3", { className: "pcw-set-group-title", key: "title" }, t("groupLauncher")),
        h("div", { className: "pcw-set-launcher", key: "body" }, [
          h("div", { className: "pcw-set-launcher-row", key: "row" }, [
            h("span", {
              className: "pcw-set-status",
              id: "pcwork-launcher-status",
              role: "status",
              "aria-live": "polite",
              key: "status",
            }, busyText ? `${statusText} · ${busyText}` : statusText),
            installed
              ? h("button", {
                  id: "pcwork-launcher-uninstall",
                  className: "pcw-btn",
                  type: "button",
                  key: "uninstall",
                  disabled: busy || disabled === true,
                  onClick: () => {
                    setRemoveData(false);
                    setConfirmOpen(true);
                  },
                }, busy && busyKind === "uninstall" ? t("launcherUninstallBusy") : t("launcherUninstall"))
              : h("button", {
                  id: "pcwork-launcher-install",
                  className: "pcw-btn",
                  type: "button",
                  key: "install",
                  disabled: busy || disabled === true,
                  onClick: () => { void runInstall(); },
                }, busy && busyKind === "install" ? t("launcherInstallBusy") : t("launcherInstall")),
          ]),
          notice.text
            ? h("p", {
                className: notice.tone === "error" ? "pcw-set-failed pcw-set-launcher-msg" : "pcw-set-status pcw-set-launcher-msg",
                role: notice.tone === "error" ? "alert" : "status",
                key: "notice",
              }, notice.text)
            : notice.justUninstalled
              ? h("p", { className: "pcw-set-status pcw-set-launcher-msg", role: "status", key: "removed" }, t("launcherRemovedHint"))
              : null,
        ]),
        h("dialog", {
          key: "dialog",
          ref: syncDialog,
          className: "pcw-launcher-dialog",
          "aria-labelledby": "pcw-launcher-confirm-title",
          "aria-describedby": "pcw-launcher-confirm-body",
          onCancel: (event) => {
            event.preventDefault();
            if (!busy) setConfirmOpen(false);
          },
        }, [
          h("div", { className: "pcw-launcher-dialog-body", key: "body" }, [
            h("h3", { id: "pcw-launcher-confirm-title", className: "pcw-launcher-dialog-title", key: "title" }, t("launcherConfirmTitle")),
            h("p", { id: "pcw-launcher-confirm-body", className: "pcw-modal-text", key: "body1" }, t("launcherConfirmBody1")),
            h("p", { className: "pcw-modal-text", key: "body2" }, t("launcherConfirmBody2")),
            h("label", { className: "pcw-set-launcher-check", key: "check" }, [
              h("input", {
                type: "checkbox",
                id: "pcwork-launcher-remove-data",
                checked: removeData,
                disabled: busy,
                onChange: (event) => setRemoveData(event.target.checked === true),
                key: "box",
              }),
              h("span", { key: "text" }, t("launcherRemoveDataLabel")),
            ]),
            h("p", { className: "pcw-set-hint", key: "hint" }, t("launcherRemoveDataHint")),
            h("div", { className: "pcw-launcher-dialog-actions", key: "actions" }, [
              h("button", {
                id: "pcwork-launcher-cancel",
                type: "button",
                className: "pcw-btn",
                disabled: busy,
                autoFocus: true,
                onClick: () => setConfirmOpen(false),
                key: "cancel",
              }, t("cancel")),
              h("button", {
                id: "pcwork-launcher-confirm-uninstall",
                type: "button",
                className: "pcw-btn",
                disabled: busy,
                onClick: () => { void runUninstall(); },
                key: "ok",
              }, t("launcherUninstall")),
            ]),
          ]),
        ]),
      ]);
    }

    function PcworkSettingsPage(props) {
      const t = props.t;
      const { shell, fields } = props.usePcworkSettings((snapshot) => snapshot);
      // 切走宿主的「设置 / 概览」页签或离开详情页时丢弃未保存草稿，等价于官方 SettingsForm 的职责
      react.useEffect(() => () => { props.discard(); }, []);
      // 浏览器接入方式是启动期配置，不进 volatile 表单：单独暂存，应用后写 profile 并重载插件
      const initialBrowser = boot();
      const [browserMode, setBrowserMode] = react.useState(initialBrowser.browserMode);
      const [browserExtension, setBrowserExtension] = react.useState(initialBrowser.browserExtension);
      const [browserSaved, setBrowserSaved] = react.useState({
        mode: initialBrowser.browserMode,
        extension: initialBrowser.browserExtension,
      });
      const [browserPhase, setBrowserPhase] = react.useState("idle");
      const [browserMessage, setBrowserMessage] = react.useState("");
      if (props.view !== undefined && props.view !== "page") return null;
      if (!shell.available) {
        return h("p", { className: "pcw-set-status", role: "status" }, t("unavailable"));
      }
      const disabled = !shell.writable || shell.saving;
      const canSave = shell.writable && shell.dirty && !shell.invalid && !shell.saving;
      const f = (name) => fields[name] ?? { text: "", overridden: false, invalid: false };

      const codecOptions = [
        { value: "auto", label: t("auto") },
        { value: "h264", label: "H.264" },
        { value: "hevc", label: "H.265" },
        { value: "av1", label: "AV1" },
      ];
      const transportOptions = [
        { value: "auto", label: t("auto") },
        { value: "webcodecs", label: "WebCodecs" },
      ];
      const previewOptions = [
        { value: "auto", label: t("aspectAuto") },
        { value: "16:9", label: "16:9" },
        { value: "16:10", label: "16:10" },
        { value: "4:3", label: "4:3" },
        { value: "21:9", label: "21:9" },
      ];
      const previewModeOptions = [
        { value: "client", label: t("modeWindow") },
        { value: "web", label: t("modeWeb") },
      ];
      const pipOptions = [
        { value: "auto", label: t("auto") },
        { value: "manual", label: t("manual") },
      ];
      const browserDriverOptions = [
        { value: "auto", label: t("auto") },
        { value: "playwright-cli", label: "playwright-cli" },
        { value: "agent-browser", label: "agent-browser" },
        { value: "none", label: t("browserDriverNone") },
      ];
      const browserModeOptions = [
        { value: "extension", label: t("browserAccessExtension") },
        { value: "cdp", label: t("browserAccessCdp") },
      ];
      const browserExtensionOptions = [
        { value: "auto", label: t("auto") },
        { value: "workbuddy", label: "WorkBuddy" },
        { value: "minimax", label: "MiniMax Code" },
      ];
      const browserModeLabel = (value) => {
        if (value === "extension") return t("browserAccessExtension");
        if (value === "cdp") return t("browserAccessCdp");
        if (value === "dsh-browser") return t("browserAccessDsh");
        return t("browserAccessNone");
      };
      const passwordModeOptions = [
        { value: "dpapi", label: "DPAPI" },
        { value: "env", label: t("env") },
        { value: "none", label: t("passwordModeNone") },
      ];
      // 尺寸是宽高一组：选中值就是两者拼成的键，宽对上了高没对上时不会误显示成某个预设
      const outputOptions = [
        { value: "0x0", width: 0, height: 0, label: t("native") },
        { value: "1280x720", width: 1280, height: 720, label: "1280×720" },
        { value: "1920x1080", width: 1920, height: 1080, label: "1920×1080" },
      ];
      const desktopOptions = [
        { value: "0x0", width: 0, height: 0, label: t("follow") },
        { value: "1280x800", width: 1280, height: 800, label: "1280×800" },
        { value: "1600x900", width: 1600, height: 900, label: "1600×900" },
        { value: "1920x1080", width: 1920, height: 1080, label: "1920×1080" },
        { value: "2560x1440", width: 2560, height: 1440, label: "2560×1440" },
      ];

      /** 尺寸是宽高一组：一次点击写两个字段，保存时合成同一份修改 */
      const chooseOutput = (option) => {
        props.edit("streamWidth", String(option.width));
        props.edit("streamHeight", String(option.height));
      };
      const chooseDesktop = (option) => {
        props.edit("desktopWidth", String(option.width));
        props.edit("desktopHeight", String(option.height));
      };
      /** 直接填宽高时补齐另一项，避免只改一边被当成原始尺寸或跟随主显示器 */
      const editStreamWidth = (text) => {
        props.edit("streamWidth", text);
        if (Number(text) > 0 && !(Number(f("streamHeight").text) > 0)) props.edit("streamHeight", "720");
      };
      const editStreamHeight = (text) => {
        props.edit("streamHeight", text);
        if (Number(text) > 0 && !(Number(f("streamWidth").text) > 0)) props.edit("streamWidth", "1280");
      };
      const editDesktopWidth = (text) => {
        props.edit("desktopWidth", text);
        if (Number(text) > 0 && !(Number(f("desktopHeight").text) > 0)) props.edit("desktopHeight", "800");
      };
      const editDesktopHeight = (text) => {
        props.edit("desktopHeight", text);
        if (Number(text) > 0 && !(Number(f("desktopWidth").text) > 0)) props.edit("desktopWidth", "1280");
      };

      const choiceField = (name, copy) => h(ChoiceField, {
        key: name,
        id: `pcwork-settings-${name}`,
        label: t(copy.label),
        hint: copy.hint === undefined ? undefined : t(copy.hint),
        options: copy.options,
        value: f(name).text,
        currentLabel: f(name).text,
        overridden: f(name).overridden,
        disabled,
        overriddenLabel: t("overridden"),
        resetLabel: t("reset"),
        onSelect: (option) => props.edit(name, option.value),
        onReset: () => props.resetField(name),
        extra: copy.extra,
      });

      const switchField = (name, copy) => h(SwitchField, {
        key: name,
        id: `pcwork-settings-${name}`,
        label: t(copy.label),
        hint: t(copy.hint),
        checked: f(name).text === "true",
        overridden: f(name).overridden,
        disabled,
        overriddenLabel: t("overridden"),
        resetLabel: t("reset"),
        onChange: (next) => props.edit(name, String(next)),
        onReset: () => props.resetField(name),
      });

      const valueField = (name, copy) => h(ValueField, {
        key: name,
        id: `pcwork-settings-${name}`,
        label: t(copy.label),
        hint: copy.hint === undefined ? undefined : t(copy.hint),
        help: copy.help,
        text: f(name).text,
        overridden: f(name).overridden,
        invalid: f(name).invalid,
        overriddenLabel: t("overridden"),
        resetLabel: t("reset"),
        invalidLabel: t(copy.numeric === true ? "invalidInteger" : "invalidValue"),
        disabled: disabled || copy.disabled === true,
        numeric: copy.numeric === true,
        placeholder: copy.placeholder,
        onEdit: (text) => props.edit(name, text),
        onReset: () => props.resetField(name),
      });

      const card = (key, title, children) => h("section", { className: "pcw-set-card", key }, [
        h("h3", { className: "pcw-set-group-title", key: "title" }, title),
        ...children,
      ]);

      // 窗口模式下预览页、画中画与预览传输都不适用，这几项随模式隐藏
      const windowMode = f("previewMode").text === "client";
      const passwordMode = f("passwordMode").text;
      const idleCloseZero = f("idleCloseSeconds").text === "0";
      const outside = `${f("streamWidth").text}x${f("streamHeight").text}`;
      const outsideLabel = `${f("streamWidth").text}×${f("streamHeight").text}`;
      const desktop = `${f("desktopWidth").text}x${f("desktopHeight").text}`;
      const desktopLabel = `${f("desktopWidth").text}×${f("desktopHeight").text}`;

      const viewGroup = card("view", t("groupView"), [
        choiceField("previewMode", { label: "previewMode", hint: "previewModeHint", options: previewModeOptions }),
        choiceField("previewAspect", { label: "previewAspect", hint: "previewAspectHint", options: previewOptions }),
        windowMode ? null : choiceField("pipMode", { label: "pip", hint: "pipHint", options: pipOptions }),
        windowMode ? null : choiceField("streamTransport", { label: "transport", hint: "transportHint", options: transportOptions }),
      ]);

      const pictureGroup = card("picture", t("groupPicture"), [
        choiceField("streamCodec", { label: "codec", hint: "codecHint", options: codecOptions }),
        valueField("streamFps", { label: "fps", hint: "fpsHint", numeric: true }),
        valueField("streamBitrate", {
          label: "bitrateLabel",
          hint: "bitrateHint",
          numeric: true,
          help: { label: t("bitrateHelpLabel"), content: t("bitrateHelp") },
        }),
        h(ChoiceField, {
          key: "output",
          id: "pcwork-settings-output",
          label: t("output"),
          hint: t("outputHint"),
          options: outputOptions,
          value: outside,
          currentLabel: outsideLabel,
          overridden: f("streamWidth").overridden || f("streamHeight").overridden,
          disabled,
          overriddenLabel: t("overridden"),
          resetLabel: t("reset"),
          onSelect: chooseOutput,
          onReset: () => {
            props.resetField("streamWidth");
            props.resetField("streamHeight");
          },
          extra: h(SizeRow, {
            id: "pcwork-settings-streamSize",
            width: f("streamWidth").text,
            height: f("streamHeight").text,
            widthLabel: t("width"),
            heightLabel: t("height"),
            disabled,
            onWidth: editStreamWidth,
            onHeight: editStreamHeight,
          }),
        }),
        valueField("ffmpegPath", { label: "ffmpegPathLabel", hint: "ffmpegPathHint" }),
      ]);

      const desktopGroup = card("desktop", t("groupDesktop"), [
        h(ChoiceField, {
          key: "desktop",
          id: "pcwork-settings-desktop",
          label: t("desktop"),
          hint: t("desktopHint"),
          options: desktopOptions,
          value: desktop,
          currentLabel: desktopLabel,
          overridden: f("desktopWidth").overridden || f("desktopHeight").overridden,
          disabled,
          overriddenLabel: t("overridden"),
          resetLabel: t("reset"),
          onSelect: chooseDesktop,
          onReset: () => {
            props.resetField("desktopWidth");
            props.resetField("desktopHeight");
          },
          extra: h(SizeRow, {
            id: "pcwork-settings-desktopSize",
            width: f("desktopWidth").text,
            height: f("desktopHeight").text,
            widthLabel: t("width"),
            heightLabel: t("height"),
            disabled,
            onWidth: editDesktopWidth,
            onHeight: editDesktopHeight,
          }),
        }),
        switchField("windowAutoPark", { label: "windowAutoParkLabel", hint: "windowAutoParkHint" }),
        valueField("idleCloseSeconds", { label: "idleClose", hint: "idleCloseHint", numeric: true }),
        valueField("idleRenewMaxSeconds", {
          label: "idleRenew",
          hint: idleCloseZero ? "idleRenewDisabledHint" : "idleRenewHint",
          numeric: true,
          disabled: idleCloseZero,
        }),
        switchField("sessionHud", { label: "sessionHudLabel", hint: "sessionHudHint" }),
        switchField("keepSessionWhenClosed", { label: "keepSession", hint: "keepSessionHint" }),
        switchField("takeOverForeignChildSession", { label: "takeOver", hint: "takeOverHint" }),
      ]);

      const credentialGroup = card("credential", t("groupCredential"), [
        choiceField("passwordMode", { label: "passwordMode", hint: "passwordModeHint", options: passwordModeOptions }),
        passwordMode === "dpapi"
          ? h(PasswordField, {
              key: "password",
              id: "pcwork-settings-password",
              label: t("password"),
              hint: t("passwordHint"),
              placeholder: t("passwordPlaceholder"),
              saveLabel: t("passwordSave"),
              savedLabel: t("passwordSaved"),
              disabled,
            })
          : passwordMode === "env"
            ? valueField("passwordEnvVar", { label: "passwordEnvVar", hint: "passwordEnvVarHint" })
            : h("p", { className: "pcw-set-note", role: "note", key: "password-none" }, t("passwordNoneNote")),
      ]);

      const browserDisabled = disabled || browserPhase === "saving";
      const browserDirty = browserMode !== browserSaved.mode || browserExtension !== browserSaved.extension;
      const applyBrowserChoice = () => {
        if (browserDisabled || !browserDirty) return;
        setBrowserPhase("saving");
        setBrowserMessage("");
        callApi("/browser-choice", "POST", { browserMode, browserExtension })
          .then(() => {
            setBrowserSaved({ mode: browserMode, extension: browserExtension });
            setBrowserPhase("saved");
            setBrowserMessage(t("browserChoiceSaved"));
          })
          .catch((error) => {
            setBrowserPhase("error");
            setBrowserMessage(explainError(error));
          });
      };
      const selectBrowserMode = (value) => {
        setBrowserMode(value);
        setBrowserPhase("idle");
        setBrowserMessage("");
      };
      const selectBrowserExtension = (value) => {
        setBrowserExtension(value);
        setBrowserPhase("idle");
        setBrowserMessage("");
      };

      const browserGroup = card("browser", t("groupBrowser"), [
        h(ChoiceField, {
          key: "browserAccess",
          id: "pcwork-settings-browserAccess",
          label: t("browserAccess"),
          hint: t("browserAccessHint"),
          options: browserModeOptions,
          value: browserMode,
          currentLabel: browserModeLabel(browserMode),
          overridden: false,
          disabled: browserDisabled,
          overriddenLabel: t("overridden"),
          resetLabel: t("reset"),
          onSelect: (option) => selectBrowserMode(option.value),
          onReset: () => {},
        }),
        browserMode === "extension" ? h(ChoiceField, {
          key: "browserExtension",
          id: "pcwork-settings-browserExtension",
          label: t("browserExtensionLabel"),
          hint: t("browserExtensionHint"),
          options: browserExtensionOptions,
          value: browserExtension,
          currentLabel: browserExtension,
          overridden: false,
          disabled: browserDisabled,
          overriddenLabel: t("overridden"),
          resetLabel: t("reset"),
          onSelect: (option) => selectBrowserExtension(option.value),
          onReset: () => {},
        }) : null,
        h("div", { className: "pcw-set-browser-apply", key: "browserApply" }, [
          h("button", {
            key: "apply",
            type: "button",
            className: "pcw-btn",
            disabled: !browserDirty || browserDisabled,
            onClick: applyBrowserChoice,
          }, browserPhase === "saving" ? t("saving") : t("browserChoiceApply")),
          h("div", { className: "pcw-set-hint", key: "reloadHint" }, t("browserChoiceReloadHint")),
          browserMessage.length > 0
            ? h("div", {
                key: "message",
                className: "pcw-set-hint",
                role: browserPhase === "error" ? "alert" : "status",
              }, browserMessage)
            : null,
        ]),
        browserMode === "cdp"
          ? valueField("browserPath", {
              label: "browserPath",
              hint: "browserPathHint",
              placeholder: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            })
          : null,
        browserMode === "cdp"
          ? choiceField("browserDriver", { label: "browserDriver", hint: "browserDriverHint", options: browserDriverOptions })
          : null,
        browserMode === "dsh-browser"
          ? h("p", { className: "pcw-set-note", role: "note", key: "browser-dsh-note" }, t("browserDshNote"))
          : null,
        browserMode === "none"
          ? h("p", { className: "pcw-set-note", role: "note", key: "browser-none-note" }, t("browserNoneNote"))
          : null,
      ]);

      const mainGroup = card("main", t("groupMain"), [
        switchField("mainDesktopHud", { label: "mainDesktopHudLabel", hint: "mainDesktopHudHint" }),
        switchField("mainDesktopElevate", { label: "mainDesktopElevateLabel", hint: "mainDesktopElevateHint" }),
        valueField("inputQuietMs", { label: "inputQuietMsLabel", hint: "inputQuietMsHint", numeric: true }),
        valueField("inputQuietMaxWaitMs", { label: "inputQuietMaxWaitMsLabel", hint: "inputQuietMaxWaitMsHint", numeric: true }),
        valueField("uiEffectWaitMs", { label: "uiEffectWaitMsLabel", hint: "uiEffectWaitMsHint", numeric: true }),
        switchField("execPromoteOnTimeout", { label: "execPromoteOnTimeoutLabel", hint: "execPromoteOnTimeoutHint" }),
      ]);

      const footer = h("div", { className: "pcw-set-footer", key: "footer" }, [
        h("div", { className: "pcw-set-footer-status", key: "status" }, [
          shell.failed
            ? h("p", { className: "pcw-set-failed", role: "alert", key: "failed" }, t("saveFailed"))
            : shell.dirty
              ? h("p", { className: "pcw-set-unsaved", key: "unsaved" }, t("unsaved"))
              : null,
        ]),
        h("div", { className: "pcw-set-footer-actions", key: "actions" }, [
          h("button", {
            key: "discard",
            type: "button",
            className: "pcw-btn pcw-set-discard",
            disabled: (!shell.dirty && !shell.failed) || shell.saving,
            onClick: props.discard,
          }, t("discard")),
          h("button", {
            key: "save",
            type: "submit",
            className: "pcw-btn pcw-set-save",
            disabled: !canSave,
          }, shell.saving ? t("saving") : t("save")),
        ]),
      ]);

      return h("form", {
        className: "pcw-set-form",
        onSubmit: (event) => {
          event.preventDefault();
          if (canSave) props.save();
        },
      }, [
        !shell.writable
          ? h("p", { className: "pcw-set-readonly", role: "status", key: "readonly" }, t("readOnly"))
          : null,
        viewGroup,
        pictureGroup,
        desktopGroup,
        h(LauncherServiceCard, { key: "launcherService", t, disabled: !shell.writable || shell.saving }),
        credentialGroup,
        browserGroup,
        mainGroup,
        footer,
      ]);
    }

    /**
     * 挂插件设置页：组合包详情页的「设置」标签按包名 dsh-pcwork 认领这份表单。
     * 宿主不再服务这个命名空间时整页撤下，所以没组合本插件的部署里不会留下任何痕迹。
     * @param {object} ctx 注入了 slots/configForms/locale 的客户端上下文
     */
    function mountSettingsPage(ctx) {
      const t = ctx.locale.bind(SETTINGS_LOCALE);
      ctx.effect(
        () => ctx.locale.register(SETTINGS_LOCALE, SETTINGS_DICTIONARY),
        "pcwork: 设置页文案",
      );
      ctx.effect(
        () =>
          ctx.configForms.whileServed([SETTINGS_NS], (served) => {
            if (!served.has(SETTINGS_NS)) return () => {};
            const controller = createSettingsController(ctx.configForms.get(SETTINGS_NS));
            const offPage = ctx.slots.inject("plugins.bundle.config", () =>
              ctx.slots.register(
                {
                  name: "plugins.bundle.config",
                  key: "dsh-pcwork",
                  locale: SETTINGS_LOCALE,
                  inject: () => ({ hooks: controller.hooks, ...controller.actions }),
                },
                PcworkSettingsPage,
              ));
            return () => {
              offPage();
              controller.dispose();
            };
          }),
        "pcwork: 插件设置页",
      );
    }

    exports.SETTINGS_NS = SETTINGS_NS;
    exports.SETTINGS_LOCALE = SETTINGS_LOCALE;
    exports.SETTINGS_FIELDS = SETTINGS_FIELDS;
    exports.CODEC_VALUES = CODEC_VALUES;
    exports.TRANSPORT_VALUES = TRANSPORT_VALUES;
    exports.PIP_VALUES = PIP_VALUES;
    exports.PREVIEW_VALUES = PREVIEW_VALUES;
    exports.BROWSER_DRIVER_VALUES = BROWSER_DRIVER_VALUES;
    exports.PASSWORD_MODE_VALUES = PASSWORD_MODE_VALUES;
    exports.SETTINGS_DICTIONARY = SETTINGS_DICTIONARY;
    exports.codecSpec = codecSpec;
    exports.transportSpec = transportSpec;
    exports.pipSpec = pipSpec;
    exports.previewSpec = previewSpec;
    exports.numberSpec = numberSpec;
    exports.bitrateSpec = bitrateSpec;
    exports.enumSpec = enumSpec;
    exports.textSpec = textSpec;
    exports.booleanSpec = booleanSpec;
    exports.createSettingsController = createSettingsController;
    exports.revisionSafeScope = revisionSafeScope;
    exports.withCurrent = withCurrent;
    exports.ChoiceField = ChoiceField;
    exports.SizeRow = SizeRow;
    exports.ValueField = ValueField;
    exports.SwitchField = SwitchField;
    exports.PasswordField = PasswordField;
    exports.LauncherServiceCard = LauncherServiceCard;
    exports.launcherErrorText = launcherErrorText;
    exports.PcworkSettingsPage = PcworkSettingsPage;
    exports.mountSettingsPage = mountSettingsPage;
    return module.exports;
  },
});
