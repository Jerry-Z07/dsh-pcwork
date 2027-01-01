// PCWork 客户端入口：注册右栏面板、插件设置页与画中画槽位。
// 面板实现按 chunk 拆在 client.*.js，apply 里按依赖顺序加载后再挂载。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    /** 浏览器插件名（cordis 里显示的名字） */
    const name = "pcwork";

    let chunks = null;

    async function loadChunks() {
      if (chunks === null) {
        const shared = await require.async("./client.shared.js");
        const stream = await require.async("./client.stream.js");
        const pip = await require.async("./client.pip.js");
        const panel = await require.async("./client.panel.js");
        const assist = await require.async("./client.assist.js");
        const settings = await require.async("./client.settings.js");
        const onboarding = await require.async("./client.onboarding.js");
        chunks = { shared, stream, pip, panel, assist, settings, onboarding };
      }
      return chunks;
    }

    /**
     * 注册右栏入口：装了 dsh-better-sidebar 就走它的名册，没装则退回 shell 右栏自带的 tab 类型。
     * 两条路互斥，由服务是否在场决定，与插件加载顺序无关：better-sidebar 排在 PCWork 之后
     * 也能接管：它一到，原生入口即被摘掉。反向不做：运行期卸载 better-sidebar 后入口消失，
     * 重载页面才回落到原生（在卸载收尾里新建注册会在非存活上下文上抛 FiberError NOT_LIVE）。
     * @param {import('@deepseek-ai/cordis').Context} ctx 客户端根上下文
     */
    async function apply(ctx) {
      const loaded = await loadChunks();
      const shared = loaded.shared;
      const panel = loaded.panel;
      const assist = loaded.assist;
      const settings = loaded.settings;
      const onboarding = loaded.onboarding;
      const pip = loaded.pip;

      shared.followExternalOpen();

      /** 当前入口的撤销函数，null 表示还没挂上 */
      let unmount = null;
      /** 当前入口："better" | "native"，null 表示还没挂上 */
      let mounted = null;

      const drop = () => {
        if (unmount === null) return;
        const off = unmount;
        unmount = null;
        mounted = null;
        off();
      };

      const use = (which, mount) => {
        drop();
        unmount = mount();
        mounted = which;
      };

      // 有 better-sidebar：优先用它
      ctx.inject(["betterSidebar"], (inner) => {
        shared.state.betterSidebar = inner.betterSidebar;
        use("better", () => panel.mountBetterSidebarTab(inner));
        return () => {
          shared.state.betterSidebar = null;
          if (mounted === "better") drop();
        };
      });

      // 请求协助：对话卡片与右侧「请求协助」标签页
      assist.mountAssist(ctx);

      // 没有 better-sidebar：用 shell 右栏；它后到场的话，上面那条会把这个摘掉
      ctx.inject(["slots", "sidebarRightTabs"], (inner) => {
        if (mounted === null && inner.get("betterSidebar") === undefined) use("native", () => panel.mountShellTab(inner));
        return () => {
          if (mounted === "native") drop();
        };
      });

      // 预览页与接管页交给右栏的内置浏览器：外壳只放行非宿主端口，地址走镜像
      ctx.inject(["sidebarRight"], (inner) => {
        shared.state.sidebarRight = inner.sidebarRight;
        return () => {
          shared.state.sidebarRight = null;
        };
      });

      // 插件设置页与侧栏入口互不相干：组合包详情页随时可能打开，两条入口路线都挂上它
      ctx.inject(["slots", "configForms", "locale"], (inner) => {
        settings.mountSettingsPage(inner);
        return () => {};
      });

      // 画中画浮窗不依赖侧栏，也不依赖设置页
      ctx.inject(["slots"], (inner) => {
        pip.mountPipOverlay(inner);
        onboarding.mountOnboardingOverlay(inner);
        return () => {};
      });
    }

    let testingCache = null;

    function testing() {
      if (testingCache === null) {
        const shared = require("dsh-pcwork/client.shared.js");
        const stream = require("dsh-pcwork/client.stream.js");
        const pip = require("dsh-pcwork/client.pip.js");
        const panel = require("dsh-pcwork/client.panel.js");
        testingCache = {
          websocketUrl: shared.websocketUrl,
          fetchState: shared.fetchState,
          boot: shared.boot,
          followExternalOpen: shared.followExternalOpen,
          pipVisibleTargets: pip.pipVisibleTargets,
          connectWebRtc: stream.connectWebRtc,
          connectDesktopStream: stream.connectDesktopStream,
          connectPreview: stream.connectPreview,
          mirrorCanvas: shared.mirrorCanvas,
          bumpCanvasFrame: shared.bumpCanvasFrame,
          desktopAspectRatio: panel.desktopAspectRatio,
          frameRatio: pip.frameRatio,
          explainError: shared.explainError,
          PcworkPanel: panel.PcworkPanel,
          PcworkLamp: panel.PcworkLamp,
          PcworkTv: panel.PcworkTv
        };
      }
      return testingCache;
    }

    exports.apply = apply;
    exports.name = name;
    Object.defineProperty(exports, "__testing", { get: testing, enumerable: true, configurable: true });
    return module.exports;
  },
});
