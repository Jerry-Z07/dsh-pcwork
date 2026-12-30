// PCWork 首次设置向导：密码 → 管理员安装 → 浏览器方式。密码只留在当前表单和同源请求里。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.onboarding.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const { h, callApi, explainError } = require("dsh-pcwork/client.shared.js");

    const overlayStyle = {
      position: "fixed", inset: 0, zIndex: 2147483000, background: "rgba(15,23,42,.48)",
      display: "flex", alignItems: "center", justifyContent: "center", padding: 24, boxSizing: "border-box",
    };
    const cardStyle = {
      width: "min(560px, 100%)", maxHeight: "90vh", overflow: "auto", background: "#fff", color: "#172033",
      borderRadius: 16, padding: 24, boxShadow: "0 24px 80px rgba(15,23,42,.28)", fontFamily: "system-ui, sans-serif",
    };
    const buttonStyle = {
      padding: "9px 14px", borderRadius: 8, border: "1px solid #cbd5e1", background: "#fff",
      color: "#172033", cursor: "pointer", fontSize: 14,
    };
    const primaryStyle = { ...buttonStyle, background: "#2563eb", borderColor: "#2563eb", color: "#fff" };
    const optionStyle = (selected) => ({
      ...buttonStyle, textAlign: "left", width: "100%", marginTop: 10,
      borderColor: selected ? "#2563eb" : "#cbd5e1", background: selected ? "#eff6ff" : "#fff",
    });
    const inputStyle = { width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15 };

    function PcworkOnboardingOverlay() {
      const [status, setStatus] = react.useState(null);
      const [dismissed, setDismissed] = react.useState(false);
      const [busy, setBusy] = react.useState("");
      const [error, setError] = react.useState("");
      const [password, setPassword] = react.useState("");
      const [choice, setChoice] = react.useState({ browserMode: "extension", browserExtension: "auto" });

      const refresh = react.useCallback(async () => {
        try {
          const value = await callApi("/onboarding", "GET");
          setStatus(value);
          setError("");
          setChoice((old) => old.browserMode === "extension" && value.browserMode !== "extension"
            ? { browserMode: value.browserMode, browserExtension: value.browserExtension ?? "auto" }
            : old);
        } catch (e) {
          setError(explainError(e, "读取首次设置"));
        }
      }, []);

      react.useEffect(() => { void refresh() }, [refresh]);
      if (dismissed || status?.done === true) return null;
      if (status === null) {
        return h("div", { style: overlayStyle, role: "dialog", "aria-modal": "true", "aria-label": "PCWork 首次设置" },
          h("div", { style: cardStyle }, [
            h("h2", { key: "title", style: { margin: 0, fontSize: 20 } }, "开始使用 PCWork"),
            h("p", { key: "message", role: error ? "alert" : undefined, style: { color: error ? "#b91c1c" : "#475569", whiteSpace: "pre-wrap" } },
              error || "正在读取首次设置…"),
            h("button", {
              key: "retry", type: "button", style: primaryStyle, disabled: busy !== "",
              onClick: async () => {
                setBusy("refresh");
                await refresh();
                setBusy("");
              },
            }, busy === "refresh" ? "读取中…" : "重试"),
          ]));
      }

      const run = async (name, work) => {
        setBusy(name);
        setError("");
        try { await work(); await refresh() } catch (e) { setError(explainError(e)) } finally { setBusy("") }
      };
      const savePassword = () => run("password", async () => {
        await callApi("/credential/save", "POST", { password });
        setPassword("");
      });
      const install = () => run("install", async () => { await callApi("/install", "POST", {}) });
      const finish = () => run("complete", async () => {
        await callApi("/onboarding/complete", "POST", choice);
        setDismissed(true);
      });

      const step = status.step;
      const stepNumber = step === "password" ? 1 : step === "install" ? 2 : 3;
      const body = []
      body.push(h("div", { key: "head", style: { display: "flex", justifyContent: "space-between", alignItems: "baseline" } }, [
        h("h2", { key: "title", style: { margin: 0, fontSize: 20 } }, "开始使用 PCWork"),
        h("span", { key: "step", style: { color: "#64748b", fontSize: 13 } }, `首次设置 ${stepNumber} / 3`),
      ]))
      if (error) body.push(h("p", { key: "error", role: "alert", style: { color: "#b91c1c", whiteSpace: "pre-wrap" } }, error))

      if (step === "password") {
        body.push(h("p", { key: "desc" }, "先填写当前 Windows 账户的登录密码。它只用于独立桌面的自动登录，不是 PIN；密码只保存在本机的 DPAPI 密文里。"))
        body.push(h("input", {
          key: "password", type: "password", autoComplete: "current-password", style: inputStyle, value: password,
          placeholder: "Windows 账户密码", "aria-label": "Windows 账户密码",
          onChange: (event) => setPassword(event.target.value),
          onKeyDown: (event) => { if (event.key === "Enter" && password.length > 0 && busy === "") void savePassword() },
        }))
        body.push(h("div", { key: "actions", style: { display: "flex", gap: 8, marginTop: 16 } }, [
          h("button", { key: "save", type: "button", style: primaryStyle, disabled: busy !== "" || password.length === 0, onClick: savePassword }, busy === "password" ? "保存中…" : "保存并继续"),
        ]))
      } else if (step === "install") {
        body.push(h("p", { key: "desc" }, "接着安装 PCWork 的启动器并开启子会话开关。Windows 会请求一次管理员权限；取消后可以再试。"))
        if (status.setup?.message) body.push(h("p", { key: "setup", style: { color: "#475569" } }, status.setup.message))
        body.push(h("div", { key: "actions", style: { display: "flex", gap: 8, marginTop: 16 } }, [
          h("button", { key: "install", type: "button", style: primaryStyle, disabled: busy !== "", onClick: install }, busy === "install" ? "安装中…" : "安装并开启"),
          h("button", { key: "recheck", type: "button", style: buttonStyle, disabled: busy !== "", onClick: () => void refresh() }, "重新检查"),
        ]))
      } else {
        body.push(h("p", { key: "desc" }, "最后选择浏览器怎么操作。之后可以在插件页 PCWork 的「设置」里更改。"))
        const options = [
          { mode: "cdp", title: "独立桌面里的 Chrome", text: "在 PCWork 的隔离桌面里打开浏览器，用 CDP 驱动；不碰你日常的浏览器。" },
          { mode: "extension", title: "我的浏览器（扩展）", text: "用 Chrome 或 Edge 里的 WorkBuddy / MiniMax Code 扩展，复用登录态；只在本次会话创建的标签组里操作。" },
        ]
        if (status.dshBrowserAvailable === true) options.push({ mode: "dsh-browser", title: "dsh-browser", text: "已安装的 dsh-browser 插件继续提供用户浏览器，PCWork 不重复安装扩展。" })
        options.push({ mode: "none", title: "暂不使用浏览器", text: "只使用 PCWork 的桌面和其他工具。" })
        for (const option of options) {
          body.push(h("button", {
            key: option.mode, type: "button", style: optionStyle(choice.browserMode === option.mode),
            onClick: () => setChoice({ ...choice, browserMode: option.mode }),
          }, [h("strong", { key: "t", style: { display: "block" } }, option.title), h("span", { key: "d", style: { color: "#475569", fontSize: 13 } }, option.text)]))
        }
        if (choice.browserMode === "extension") {
          const connected = (status.browserExt?.connected ?? []).filter((item) => item.connected === true);
          body.push(h("p", { key: "ext", style: { marginTop: 12, color: "#475569", fontSize: 13 } },
            connected.length > 0 ? `已连接：${connected.map((item) => `${item.adapter} / ${item.browser}`).join("、")}` : "在 Chrome 或 Edge 的扩展商店安装 WorkBuddy 或 MiniMax Code 扩展，打开浏览器后会连接。"))
          body.push(h("p", { key: "links", style: { marginTop: 4, fontSize: 13 } }, [
            h("a", { key: "wb-c", href: "https://chromewebstore.google.com/detail/workbuddy/ajnnogdfpilbhkeggdjlcokgglijmdde", target: "_blank", rel: "noreferrer" }, "Chrome · WorkBuddy"),
            "　",
            h("a", { key: "wb-e", href: "https://microsoftedge.microsoft.com/addons/detail/workbuddy/ndbfelmlimfjklodckmbalfioaehegpc", target: "_blank", rel: "noreferrer" }, "Edge · WorkBuddy"),
            "　",
            h("a", { key: "mm-c", href: "https://chromewebstore.google.com/detail/minimax-code/dikdibhbmegbieeigjacifcjdockofko", target: "_blank", rel: "noreferrer" }, "Chrome · MiniMax Code"),
            "　",
            h("a", { key: "mm-e", href: "https://microsoftedge.microsoft.com/addons/detail/minimax-code/aoalhfmkmbmaclcklmfhcngoipekoiej", target: "_blank", rel: "noreferrer" }, "Edge · MiniMax Code"),
          ]))
        }
        body.push(h("div", { key: "actions", style: { display: "flex", gap: 8, marginTop: 16 } }, [
          h("button", { key: "done", type: "button", style: primaryStyle, disabled: busy !== "", onClick: finish }, busy === "complete" ? "保存中…" : "完成"),
        ]))
      }
      body.push(h("div", { key: "later", style: { marginTop: 16, textAlign: "right" } }, [
        h("button", { key: "later", type: "button", style: { ...buttonStyle, border: "none", color: "#64748b" }, onClick: () => setDismissed(true) }, "稍后继续"),
      ]))

      return h("div", { style: overlayStyle, role: "dialog", "aria-modal": "true", "aria-label": "PCWork 首次设置" },
        h("div", { style: cardStyle }, body))
    }

    function mountOnboardingOverlay(ctx) {
      ctx.effect(
        () => ctx.slots.inject("shell.overlay", () => ctx.slots.register(
          { name: "shell.overlay", id: "pcwork-onboarding", order: 400, label: "PCWork 首次设置" },
          PcworkOnboardingOverlay,
        )),
        "pcwork: onboarding overlay",
      )
    }

    exports.PcworkOnboardingOverlay = PcworkOnboardingOverlay;
    exports.mountOnboardingOverlay = mountOnboardingOverlay;
    return module.exports;
  },
});
