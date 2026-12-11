// PCWork 客户端设置页：字段字典、表单模型接线与设置分区注册。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.settings.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");

    const { h, PcworkIcon, callApi, explainError } = require("dsh-pcwork/client.shared.js");
    const primitives = require("@deepseek-ai/dsh-client-ui-primitives");

    /** profile 条目 id：设置服务的命名空间，与 cordis.patch.yml 里那一行同名 */
    const SETTINGS_NS = "pcwork";

    /** 设置分区文案的 locale 命名空间 */
    const SETTINGS_LOCALE = "dsh-pcwork/settings";

    /** 设置分区改的字段：键就是 profile 配置键，页面按这个顺序排 */
    const SETTINGS_FIELDS = [
      "previewMode", "streamCodec", "streamFps", "streamWidth", "streamHeight", "previewAspect",
      "pipMode", "streamTransport",
      "desktopWidth", "desktopHeight",
      "idleCloseSeconds", "idleRenewMaxSeconds",
      "browserPath", "browserDriver", "passwordMode", "passwordEnvVar", "keepSessionWhenClosed",
      "takeOverForeignChildSession",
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

    /** 设置分区文案：zh 与 en 必须齐全（locale 服务的约定） */
    const SETTINGS_DICTIONARY = {
      zh: {
        nav: "PCWork",
        title: "PCWork",
        intro: "设置独立桌面的模式、画面、观看、尺寸与会话时长。",
        groupView: "观看",
        groupPicture: "画面",
        groupDesktop: "桌面",
        groupSessionBasic: "会话时长",
        codec: "画面编码",
        codecHint: "按硬件自动选择编码器；当前浏览器无法解码时切换到 H.264。",
        transport: "预览传输",
        transportHint: "自动先试 WebRTC，连不上改用 WebCodecs。本机连接时 WebCodecs 少一层抖动缓冲，延迟更低；重新打开预览生效。",
        fps: "帧率",
        fpsHint: "画面捕获的帧率，保存后立即重启预览。",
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
        previewModeHint: "窗口模式：观看与接手都用观看端窗口，由你在面板点开。网页模式：预览页、画中画与接手都在浏览器里。",
        modeWindow: "窗口模式",
        modeWeb: "网页模式",
        pip: "画中画",
        pipHint: "自动：有新画面就出现；手动：只在侧栏点「显示画中画」之后出现。",
        idleClose: "空闲自动关闭（秒）",
        idleCloseHint: "多久没有操作后自动关闭独立桌面；0 表示不自动关闭。",
        idleRenew: "单次续期上限（秒）",
        idleRenewHint: "每次续期最多延长多少秒；0 表示不能续期，更长的等待需要分次续期。",
        tabsLabel: "设置分类",
        tabBasic: "基础",
        tabAdvanced: "高级",
        advancedIntro: "以下选项从下一次打开或关闭浏览器、桌面时生效。",
        groupBrowser: "浏览器",
        browserPath: "浏览器可执行文件",
        browserPathHint: "Chrome 或 Edge 的完整路径；留空自动查找。",
        browserDriver: "页面操作驱动",
        browserDriverHint: "自动依次查找 playwright-cli 和 agent-browser；「仅 CDP」只返回调试地址，页面操作交给你的 CDP 客户端。",
        browserDriverNone: "仅 CDP",
        groupSession: "子会话",
        keepSession: "关闭时保留子会话",
        keepSessionHint: "排障用。关闭桌面后仍保留子会话，它会一直占用 Windows 唯一的子会话名额，直到手动注销或重启电脑。",
        takeOver: "强制关闭被占用的会话",
        takeOverHint: "打开独立桌面时，如果子会话名额被其他程序或用户占用，会注销占着名额的 Windows 会话；其中运行的程序和未保存的内容都会丢失。",
        groupCredential: "凭据",
        passwordMode: "凭据通道",
        passwordModeHint: "DPAPI：使用 PCWork 面板保存的密码；环境变量：密码放在「密码环境变量」指向的环境变量里；不使用密码：跳过凭据读取，仅用于调试，这样 PCWork 无法建立独立桌面。",
        env: "环境变量",
        passwordModeNone: "不使用密码（调试）",
        passwordEnvVar: "密码环境变量",
        passwordEnvVarHint: "「环境变量」通道读取的变量名。",
        on: "开启",
        off: "关闭",
        auto: "自动",
        manual: "手动",
        native: "原始尺寸",
        follow: "跟随主显示器",
        reset: "恢复默认",
        unavailable: "设置只能在插件运行时修改。",
        readOnly: "当前配置由更高优先级的来源管理，不能修改。",
        save: "保存",
        saving: "保存中…",
        saveFailed: "保存失败，草稿已保留。",
        password: "登录密码",
        passwordHint: "以 DPAPI 密文保存在本机，只有当前 Windows 账户能解开；用于登录独立桌面。",
        passwordPlaceholder: "输入当前 Windows 账户的密码",
        passwordSave: "保存密码",
        passwordSaved: "已保存密码。",
        passwordNeedsDpapi: "把凭据通道改成 DPAPI 后，才能保存登录密码。",
      },
      en: {
        nav: "PCWork",
        title: "PCWork",
        intro: "Configure the mode, picture, viewing, size, and session limits of the dedicated desktop.",
        groupView: "Viewing",
        groupPicture: "Picture",
        groupDesktop: "Desktop",
        groupSessionBasic: "Session limits",
        codec: "Stream codec",
        codecHint: "Picks an encoder for the available hardware. Falls back to H.264 when the current browser cannot decode the selected codec.",
        transport: "Preview transport",
        transportHint: "Auto tries WebRTC first and falls back to WebCodecs. On local connections, WebCodecs skips the jitter buffer and adds less latency. Reopen the preview to apply.",
        fps: "Frame rate",
        fpsHint: "Capture frame rate. Saving restarts the preview.",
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
        tabsLabel: "Settings sections",
        tabBasic: "Basic",
        tabAdvanced: "Advanced",
        advancedIntro: "These options take effect the next time a browser or desktop is opened or closed.",
        groupBrowser: "Browser",
        browserPath: "Browser executable",
        browserPathHint: "Full path to Chrome or Edge; leave empty to detect automatically.",
        browserDriver: "Page driver",
        browserDriverHint: "Auto tries playwright-cli, then agent-browser. CDP only returns the debug address; use your own CDP client to drive the page.",
        browserDriverNone: "CDP only",
        groupSession: "Child session",
        keepSession: "Keep child session on close",
        keepSessionHint: "Diagnostic switch. Closing the desktop keeps the child session, which keeps occupying the single Windows child-session slot until you log it off or restart the computer.",
        takeOver: "Close an occupied session",
        takeOverHint: "When opening the desktop, if another program or user holds the child-session slot, the Windows session holding it is logged off; running programs and unsaved work in it are lost.",
        groupCredential: "Credentials",
        passwordMode: "Credential source",
        passwordModeHint: "DPAPI: uses the password saved in the PCWork panel; Environment: the password goes in the environment variable named by Password variable; No password: skips credential lookup and is for debugging only; with it PCWork cannot create a desktop.",
        env: "Environment",
        passwordModeNone: "No password (debug)",
        passwordEnvVar: "Password environment variable",
        passwordEnvVarHint: "Variable read when the credential source is Environment.",
        on: "On",
        off: "Off",
        auto: "Auto",
        manual: "Manual",
        native: "Original size",
        follow: "Follow primary display",
        reset: "Reset",
        unavailable: "Settings can be changed only while the plugin is running.",
        readOnly: "A higher-priority source manages this configuration.",
        save: "Save",
        saving: "Saving…",
        saveFailed: "Save failed; the draft was kept.",
        password: "Sign-in password",
        passwordHint: "Stored on this machine as a DPAPI blob that only the current Windows account can decrypt; used to sign in to the dedicated desktop.",
        passwordPlaceholder: "Enter the current Windows account password",
        passwordSave: "Save password",
        passwordSaved: "Password saved.",
        passwordNeedsDpapi: "Set the credential source to DPAPI before saving a password here.",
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
     */
    function numberSpec(field, fallback) {
      return {
        field,
        format: (value) => String(value === undefined || value === null ? fallback : value),
        parse: (text) => {
          const trimmed = String(text).trim();
          const number = Number(trimmed);
          if (trimmed === "" || !Number.isInteger(number) || number < 0) return undefined;
          return number === fallback ? { kind: "clear" } : { kind: "set", value: number };
        },
      };
    }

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
        codecSpec,
        transportSpec,
        numberSpec("streamFps", 30),
        numberSpec("streamWidth", 0),
        numberSpec("streamHeight", 0),
        numberSpec("desktopWidth", 0),
        numberSpec("desktopHeight", 0),
        previewSpec,
        enumSpec("previewMode", PREVIEW_MODE_VALUES, "client"),
        pipSpec,
        numberSpec("idleCloseSeconds", 300),
        numberSpec("idleRenewMaxSeconds", 3600),
        textSpec("browserPath", ""),
        enumSpec("browserDriver", BROWSER_DRIVER_VALUES, "auto"),
        enumSpec("passwordMode", PASSWORD_MODE_VALUES, "dpapi"),
        textSpec("passwordEnvVar", "PCWORK_DESKTOP_PASSWORD"),
        booleanSpec("keepSessionWhenClosed", false),
        booleanSpec("takeOverForeignChildSession", false),
      ]);
      /** 每次重渲染取一致的一帧：宿主的表单状态 + 十一个字段各自的草稿 */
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
     * 一组预设值：标签、提示与恢复默认。选中即暂存，保存才写进配置。
     * @param {object} props {id, label, hint, extra, options, value, currentLabel, overridden, disabled, resetLabel, onSelect, onReset}
     */
    function ChoiceField(props) {
      const options = withCurrent(props.options, props.value, props.currentLabel);
      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
          props.overridden
            ? h("button", {
                key: "reset",
                type: "button",
                className: "pcw-reset",
                disabled: props.disabled,
                onClick: props.onReset,
              }, props.resetLabel)
            : null,
        ]),
        h(primitives.SegmentedControl, {
          key: "control",
          id: props.id,
          label: props.label,
          value: props.value,
          options: options.map((option) => ({ value: option.value, label: option.label })),
          disabled: props.disabled,
          onChange: (next) => props.onSelect(options.find((option) => option.value === next)),
        }),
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
            type: "number",
            min: "0",
            step: "1",
            inputMode: "numeric",
            value: props.width,
            disabled: props.disabled,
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
            type: "number",
            min: "0",
            step: "1",
            inputMode: "numeric",
            value: props.height,
            disabled: props.disabled,
            onChange: (event) => props.onHeight(event.target.value),
          }),
        ]),
      ]);
    }


    /**
     * 登录密码输入：密码不进设置表单，保存时单独 POST，写成 DPAPI 密文。
     * 输入框只留本地状态，保存成功后清空，不写回 profile。
     * @param {object} props {id, label, hint, placeholder, saveLabel, savedLabel, modeHint, disabled}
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

      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
        ]),
        h("div", { className: "pcw-set-row", key: "row" }, [
          h("input", {
            key: "input",
            id: props.id,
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
        props.modeHint ? h("div", { className: "pcw-set-hint", key: "mode" }, props.modeHint) : null,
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
     * 单个数值输入：标题、可选的恢复默认和输入框。
     * @param {object} props {id, label, hint, value, overridden, disabled, resetLabel, onChange, onReset}
     */
    function NumberField(props) {
      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
          props.overridden
            ? h("button", {
                key: "reset",
                type: "button",
                className: "pcw-reset",
                disabled: props.disabled,
                onClick: props.onReset,
              }, props.resetLabel)
            : null,
        ]),
        h("input", {
          key: "input",
          id: props.id,
          className: "pcw-set-input",
          type: "number",
          min: "0",
          step: "1",
          inputMode: "numeric",
          value: props.value,
          disabled: props.disabled,
          "aria-label": props.label,
          onChange: (event) => props.onChange(event.target.value),
        }),
        props.hint ? h("div", { className: "pcw-set-hint", key: "hint" }, props.hint) : null,
      ]);
    }

    /**
     * 单个文本输入：标题、可选的恢复默认和输入框。
     * @param {object} props {id, label, hint, value, overridden, disabled, resetLabel, placeholder, onChange, onReset}
     */
    function TextField(props) {
      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
          props.overridden
            ? h("button", {
                key: "reset",
                type: "button",
                className: "pcw-reset",
                disabled: props.disabled,
                onClick: props.onReset,
              }, props.resetLabel)
            : null,
        ]),
        h("input", {
          key: "input",
          id: props.id,
          className: "pcw-set-input pcw-set-input-wide",
          type: "text",
          value: props.value,
          placeholder: props.placeholder,
          disabled: props.disabled,
          "aria-label": props.label,
          onChange: (event) => props.onChange(event.target.value),
        }),
        props.hint ? h("div", { className: "pcw-set-hint", key: "hint" }, props.hint) : null,
      ]);
    }

    /**
     * 设置分区：基础页放出流、尺寸、预览与会话时长，高级页放浏览器、凭据与名额策略。
     * props 由槽位注入：`t`，以及控制器给的 `edit / resetField / save / discard`。
     * @param {object} props 槽位注入的 props
     */
    function PcworkSettingsPage(props) {
      const t = props.t;
      const { shell, fields } = props.usePcworkSettings((snapshot) => snapshot);
      const disabled = !shell.writable;
      const [activeTab, setActiveTab] = react.useState("basic");
      const tabs = [
        { id: "basic", label: t("tabBasic") },
        { id: "advanced", label: t("tabAdvanced") },
      ];
      const onTabKeyDown = (event) => {
        const index = tabs.findIndex((tab) => tab.id === activeTab);
        let nextIndex;
        if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
        else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") nextIndex = 0;
        else if (event.key === "End") nextIndex = tabs.length - 1;
        else return;
        event.preventDefault();
        const next = tabs[nextIndex];
        setActiveTab(next.id);
        if (typeof document !== "undefined") document.getElementById(`pcwork-settings-tab-${next.id}`)?.focus();
      };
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
      const fpsOptions = [15, 30, 60].map((value) => ({ value: String(value), label: `${value} fps` }));
      const previewOptions = [
        { value: "auto", label: t("aspectAuto") },
        { value: "16:9", label: "16:9" },
        { value: "16:10", label: "16:10" },
        { value: "4:3", label: "4:3" },
        { value: "21:9", label: "21:9" },
      ];
      const browserDriverOptions = [
        { value: "auto", label: t("auto") },
        { value: "playwright-cli", label: "playwright-cli" },
        { value: "agent-browser", label: "agent-browser" },
        { value: "none", label: t("browserDriverNone") },
      ];
      const passwordModeOptions = [
        { value: "dpapi", label: "DPAPI" },
        { value: "env", label: t("env") },
        { value: "none", label: t("passwordModeNone") },
      ];
      const booleanOptions = [
        { value: "false", label: t("off") },
        { value: "true", label: t("on") },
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
        if (Number(text) > 0 && !(Number(fields.streamHeight.text) > 0)) props.edit("streamHeight", "720");
      };
      const editStreamHeight = (text) => {
        props.edit("streamHeight", text);
        if (Number(text) > 0 && !(Number(fields.streamWidth.text) > 0)) props.edit("streamWidth", "1280");
      };
      const editDesktopWidth = (text) => {
        props.edit("desktopWidth", text);
        if (Number(text) > 0 && !(Number(fields.desktopHeight.text) > 0)) props.edit("desktopHeight", "800");
      };
      const editDesktopHeight = (text) => {
        props.edit("desktopHeight", text);
        if (Number(text) > 0 && !(Number(fields.desktopWidth.text) > 0)) props.edit("desktopWidth", "1280");
      };
      // 窗口模式下预览页、画中画与预览传输都不适用，这几项随模式隐藏
      const windowMode = fields.previewMode.text === "client";
      const outside = `${fields.streamWidth.text}x${fields.streamHeight.text}`;
      const outsideLabel = `${fields.streamWidth.text}×${fields.streamHeight.text}`;
      const desktop = `${fields.desktopWidth.text}x${fields.desktopHeight.text}`;
      const desktopLabel = `${fields.desktopWidth.text}×${fields.desktopHeight.text}`;
      return h("div", { className: "pcw-set-section" }, [
        h("h2", { className: "pcw-set-section-title", key: "title" }, t("title")),
        h("p", { className: "pcw-set-section-intro", key: "intro" }, t("intro")),
        h(primitives.SettingsForm, {
          state: shell,
          labels: {
            unavailable: t("unavailable"),
            readOnly: t("readOnly"),
            save: t("save"),
            saving: t("saving"),
            saveFailed: t("saveFailed"),
          },
          onSave: props.save,
          onDiscard: props.discard,
        }, [
          h("div", {
            key: "tabs",
            className: "pcw-set-tabs",
            role: "tablist",
            "aria-label": t("tabsLabel"),
            onKeyDown: onTabKeyDown,
          }, tabs.map((tab) => h("button", {
            key: tab.id,
            id: `pcwork-settings-tab-${tab.id}`,
            type: "button",
            role: "tab",
            className: "pcw-set-tab",
            "data-active": activeTab === tab.id ? "true" : "false",
            "aria-selected": activeTab === tab.id ? "true" : "false",
            "aria-controls": `pcwork-settings-panel-${tab.id}`,
            tabIndex: activeTab === tab.id ? 0 : -1,
            onClick: () => setActiveTab(tab.id),
          }, tab.label))),
          h("div", {
            key: "basic",
            className: "pcw-set-panel",
            id: "pcwork-settings-panel-basic",
            role: "tabpanel",
            "aria-labelledby": "pcwork-settings-tab-basic",
            hidden: activeTab !== "basic",
          }, [
          h(ChoiceField, {
            key: "mode",
            id: "pcwork-settings-mode",
            label: t("previewMode"),
            hint: t("previewModeHint"),
            resetLabel: t("reset"),
            options: [
              { value: "client", label: t("modeWindow") },
              { value: "web", label: t("modeWeb") },
            ],
            value: fields.previewMode.text,
            currentLabel: fields.previewMode.text,
            overridden: fields.previewMode.overridden,
            disabled,
            onSelect: (option) => props.edit("previewMode", option.value),
            onReset: () => props.resetField("previewMode"),
          }),
          h("h3", { className: "pcw-set-group-title", key: "group-picture" }, t("groupPicture")),
          h(ChoiceField, {
            key: "codec",
            id: "pcwork-settings-codec",
            label: t("codec"),
            hint: t("codecHint"),
            resetLabel: t("reset"),
            options: codecOptions,
            value: fields.streamCodec.text,
            currentLabel: fields.streamCodec.text,
            overridden: fields.streamCodec.overridden,
            disabled,
            onSelect: (option) => props.edit("streamCodec", option.value),
            onReset: () => props.resetField("streamCodec"),
          }),
          h(ChoiceField, {
            key: "fps",
            id: "pcwork-settings-fps",
            label: t("fps"),
            hint: t("fpsHint"),
            resetLabel: t("reset"),
            options: fpsOptions,
            value: fields.streamFps.text,
            currentLabel: fields.streamFps.text,
            overridden: fields.streamFps.overridden,
            disabled,
            onSelect: (option) => props.edit("streamFps", option.value),
            onReset: () => props.resetField("streamFps"),
          }),
          h(ChoiceField, {
            key: "output",
            id: "pcwork-settings-output",
            label: t("output"),
            hint: t("outputHint"),
            resetLabel: t("reset"),
            options: outputOptions,
            value: outside,
            currentLabel: outsideLabel,
            overridden: fields.streamWidth.overridden || fields.streamHeight.overridden,
            disabled,
            onSelect: chooseOutput,
            onReset: () => {
              props.resetField("streamWidth");
              props.resetField("streamHeight");
            },
            extra: h(SizeRow, {
              id: "pcwork-settings-output",
              width: fields.streamWidth.text,
              height: fields.streamHeight.text,
              widthLabel: t("width"),
              heightLabel: t("height"),
              disabled,
              onWidth: editStreamWidth,
              onHeight: editStreamHeight,
            }),
          }),
          h(ChoiceField, {
            key: "preview-aspect",
            id: "pcwork-settings-preview-aspect",
            label: t("previewAspect"),
            hint: t("previewAspectHint"),
            resetLabel: t("reset"),
            options: previewOptions,
            value: fields.previewAspect.text,
            currentLabel: fields.previewAspect.text,
            overridden: fields.previewAspect.overridden,
            disabled,
            onSelect: (option) => props.edit("previewAspect", option.value),
            onReset: () => props.resetField("previewAspect"),
          }),
          windowMode ? null : h("h3", { className: "pcw-set-group-title", key: "group-view" }, t("groupView")),
          windowMode ? null : h(ChoiceField, {
            key: "pip",
            id: "pcwork-settings-pip",
            label: t("pip"),
            hint: t("pipHint"),
            resetLabel: t("reset"),
            options: [
              { value: "auto", label: t("auto") },
              { value: "manual", label: t("manual") },
            ],
            value: fields.pipMode.text,
            currentLabel: fields.pipMode.text,
            overridden: fields.pipMode.overridden,
            disabled,
            onSelect: (option) => props.edit("pipMode", option.value),
            onReset: () => props.resetField("pipMode"),
          }),
          windowMode ? null : h(ChoiceField, {
            key: "transport",
            id: "pcwork-settings-transport",
            label: t("transport"),
            hint: t("transportHint"),
            resetLabel: t("reset"),
            options: transportOptions,
            value: fields.streamTransport.text,
            currentLabel: fields.streamTransport.text,
            overridden: fields.streamTransport.overridden,
            disabled,
            onSelect: (option) => props.edit("streamTransport", option.value),
            onReset: () => props.resetField("streamTransport"),
          }),
          h("h3", { className: "pcw-set-group-title", key: "group-desktop" }, t("groupDesktop")),
          h(ChoiceField, {
            key: "desktop",
            id: "pcwork-settings-desktop",
            label: t("desktop"),
            hint: t("desktopHint"),
            resetLabel: t("reset"),
            options: desktopOptions,
            value: desktop,
            currentLabel: desktopLabel,
            overridden: fields.desktopWidth.overridden || fields.desktopHeight.overridden,
            disabled,
            onSelect: chooseDesktop,
            onReset: () => {
              props.resetField("desktopWidth");
              props.resetField("desktopHeight");
            },
            extra: h(SizeRow, {
              id: "pcwork-settings-desktop",
              width: fields.desktopWidth.text,
              height: fields.desktopHeight.text,
              widthLabel: t("width"),
              heightLabel: t("height"),
              disabled,
              onWidth: editDesktopWidth,
              onHeight: editDesktopHeight,
            }),
          }),
          h("h3", { className: "pcw-set-group-title", key: "group-session-basic" }, t("groupSessionBasic")),
          h(NumberField, {
            key: "idle-close",
            id: "pcwork-settings-idle-close",
            label: t("idleClose"),
            hint: t("idleCloseHint"),
            value: fields.idleCloseSeconds.text,
            overridden: fields.idleCloseSeconds.overridden,
            disabled,
            resetLabel: t("reset"),
            onChange: (text) => props.edit("idleCloseSeconds", text),
            onReset: () => props.resetField("idleCloseSeconds"),
          }),
          h(NumberField, {
            key: "idle-renew",
            id: "pcwork-settings-idle-renew",
            label: t("idleRenew"),
            hint: t("idleRenewHint"),
            value: fields.idleRenewMaxSeconds.text,
            overridden: fields.idleRenewMaxSeconds.overridden,
            disabled,
            resetLabel: t("reset"),
            onChange: (text) => props.edit("idleRenewMaxSeconds", text),
            onReset: () => props.resetField("idleRenewMaxSeconds"),
          }),
          ]),
          h("div", {
            key: "advanced",
            className: "pcw-set-panel",
            id: "pcwork-settings-panel-advanced",
            role: "tabpanel",
            "aria-labelledby": "pcwork-settings-tab-advanced",
            hidden: activeTab !== "advanced",
          }, [
            h("p", { className: "pcw-set-group-intro", key: "advanced-intro" }, t("advancedIntro")),
            h("h3", { className: "pcw-set-group-title", key: "group-browser" }, t("groupBrowser")),
            h(TextField, {
              key: "browser-path",
              id: "pcwork-settings-browser-path",
              label: t("browserPath"),
              hint: t("browserPathHint"),
              value: fields.browserPath.text,
              overridden: fields.browserPath.overridden,
              disabled,
              resetLabel: t("reset"),
              placeholder: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
              onChange: (text) => props.edit("browserPath", text),
              onReset: () => props.resetField("browserPath"),
            }),
            h(ChoiceField, {
              key: "browser-driver",
              id: "pcwork-settings-browser-driver",
              label: t("browserDriver"),
              hint: t("browserDriverHint"),
              resetLabel: t("reset"),
              options: browserDriverOptions,
              value: fields.browserDriver.text,
              currentLabel: fields.browserDriver.text,
              overridden: fields.browserDriver.overridden,
              disabled,
              onSelect: (option) => props.edit("browserDriver", option.value),
              onReset: () => props.resetField("browserDriver"),
            }),
            h("h3", { className: "pcw-set-group-title", key: "group-session" }, t("groupSession")),
            h(ChoiceField, {
              key: "keep-session",
              id: "pcwork-settings-keep-session",
              label: t("keepSession"),
              hint: t("keepSessionHint"),
              resetLabel: t("reset"),
              options: booleanOptions,
              value: fields.keepSessionWhenClosed.text,
              currentLabel: fields.keepSessionWhenClosed.text,
              overridden: fields.keepSessionWhenClosed.overridden,
              disabled,
              onSelect: (option) => props.edit("keepSessionWhenClosed", option.value),
              onReset: () => props.resetField("keepSessionWhenClosed"),
            }),
            h(ChoiceField, {
              key: "take-over",
              id: "pcwork-settings-take-over",
              label: t("takeOver"),
              hint: t("takeOverHint"),
              resetLabel: t("reset"),
              options: booleanOptions,
              value: fields.takeOverForeignChildSession.text,
              currentLabel: fields.takeOverForeignChildSession.text,
              overridden: fields.takeOverForeignChildSession.overridden,
              disabled,
              onSelect: (option) => props.edit("takeOverForeignChildSession", option.value),
              onReset: () => props.resetField("takeOverForeignChildSession"),
            }),
            h("h3", { className: "pcw-set-group-title", key: "group-credential" }, t("groupCredential")),
            h(ChoiceField, {
              key: "password-mode",
              id: "pcwork-settings-password-mode",
              label: t("passwordMode"),
              hint: t("passwordModeHint"),
              resetLabel: t("reset"),
              options: passwordModeOptions,
              value: fields.passwordMode.text,
              currentLabel: fields.passwordMode.text,
              overridden: fields.passwordMode.overridden,
              disabled,
              onSelect: (option) => props.edit("passwordMode", option.value),
              onReset: () => props.resetField("passwordMode"),
            }),
            h(PasswordField, {
              key: "password",
              id: "pcwork-settings-password",
              label: t("password"),
              hint: t("passwordHint"),
              placeholder: t("passwordPlaceholder"),
              saveLabel: t("passwordSave"),
              savedLabel: t("passwordSaved"),
              modeHint: fields.passwordMode.text === "dpapi" ? null : t("passwordNeedsDpapi"),
              disabled: disabled || fields.passwordMode.text !== "dpapi",
            }),
            h(TextField, {
              key: "password-env-var",
              id: "pcwork-settings-password-env-var",
              label: t("passwordEnvVar"),
              hint: t("passwordEnvVarHint"),
              value: fields.passwordEnvVar.text,
              overridden: fields.passwordEnvVar.overridden,
              disabled,
              resetLabel: t("reset"),
              onChange: (text) => props.edit("passwordEnvVar", text),
              onReset: () => props.resetField("passwordEnvVar"),
            }),
          ]),
        ]),
      ]);
    }

    /** 设置导航的图标：尺寸由设置导航行给出，颜色跟随当前项 */
    function PcworkSettingsIcon(props) {
      return PcworkIcon(props?.size ?? 16);
    }

    /**
     * 挂设置分区：设置菜单按 profile 条目 id 取配置表单，页面跟着格式化表单走。
     * 宿主不再服务这个命名空间时整页撤下，所以没组合本插件的部署里不会留下任何痕迹。
     * @param {object} ctx 注入了 slots/configForms/locale 的客户端上下文
     */
    function mountSettingsPage(ctx) {
      const t = ctx.locale.bind(SETTINGS_LOCALE);
      ctx.effect(
        () => ctx.locale.register(SETTINGS_LOCALE, SETTINGS_DICTIONARY),
        "pcwork: 设置分区文案",
      );
      ctx.effect(
        () =>
          ctx.configForms.whileServed([SETTINGS_NS], (served) => {
            if (!served.has(SETTINGS_NS)) return () => {};
            const controller = createSettingsController(ctx.configForms.get(SETTINGS_NS));
            const offPage = ctx.slots.inject("settings.section", () =>
              ctx.slots.register(
                {
                  name: "settings.section",
                  id: "pcwork",
                  order: 30,
                  label: () => t("nav"),
                  locale: SETTINGS_LOCALE,
                  inject: () => ({ hooks: controller.hooks, ...controller.actions }),
                },
                PcworkSettingsPage,
              ));
            const offIcon = ctx.slots.inject("settings.section.icon", () =>
              ctx.slots.register(
                { name: "settings.section.icon", id: "pcwork", order: 30, label: "PCWork" },
                PcworkSettingsIcon,
              ));
            return () => {
              offPage();
              offIcon();
              controller.dispose();
            };
          }),
        "pcwork: 设置分区",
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
    exports.enumSpec = enumSpec;
    exports.textSpec = textSpec;
    exports.booleanSpec = booleanSpec;
    exports.createSettingsController = createSettingsController;
    exports.revisionSafeScope = revisionSafeScope;
    exports.withCurrent = withCurrent;
    exports.ChoiceField = ChoiceField;
    exports.SizeRow = SizeRow;
    exports.NumberField = NumberField;
    exports.TextField = TextField;
    exports.PcworkSettingsPage = PcworkSettingsPage;
    exports.PcworkSettingsIcon = PcworkSettingsIcon;
    exports.mountSettingsPage = mountSettingsPage;
    return module.exports;
  },
});
