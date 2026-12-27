# 预览流与 WebRTC

适用范围：`lib/stream.js`、`lib/stream-probe.js`、`lib/webrtc.js`、`lib/remote-viewer.js` 的请求协助画面、`native/encode/stream_server.cpp`、`native/viewer/`。结论日期 2026-12-13。

## 硬规则

1. **上游帧格式固定为 `[1B flags][4B BE len][8B BE 采集毫秒][访问单元]`。** `flags` 的 bit 0 表示关键帧；采集时刻是这一帧被采集到的 Unix 毫秒，由流进程在采集点记录并随帧传到浏览器，接收端据此算端到端延迟。H.264/HEVC 是 Annex-B，AV1 是裸 OBU。参数集随关键帧带内下发，不单独走带外 description。宿主转发给浏览器的 WebSocket 消息头是 `[1B flags][8B BE 采集毫秒]`，长度由消息边界给出。

2. **编码器候选先经 `--probe` 过滤。** `pcwork-stream --probe` 输出带 `probe:1` 的单行 JSON；只认这一行，日志行忽略。NVENC、Intel oneVPL 与 AMD AMF 按 `backends[].codecs` 过滤，QSV/AMF 还需要对应厂商的适配器；没有探测结果时保持 `lib/options.js` 的候选顺序。

3. **码流必须声明没有重排帧，客户端才能用硬件解码。** H.264 的 SPS 要带 `bitstream_restriction_flag = 1` 与 `max_num_reorder_frames = 0`（HEVC 同理），NVENC 由 `h264VUIParameters.bitstreamRestrictionFlag` 打开，ffmpeg 路径靠 `-bf 0` 自然带上。缺这个声明时解码器按 level 推出 `MaxDpbFrames`，1080p 是 4，硬件解码攒五到六帧才出图，实测多出 188ms；软解按 `has_b_frames` 判断，不受影响。所以「硬解比软解慢」先查参数集，不要先改 `hardwareAcceleration`。

4. **捕获设备按主显示器选择。** 先找驱动主显示器的 `IDXGIOutput` 对应适配器并在其上建 D3D11 device；编码器厂商与该适配器不一致时再退到厂商适配器。`--probe` 同时报告 `outputs` 与 `primaryAdapter`，`stream-probe` 不解析这两个字段，它们用于诊断，不参与候选过滤。

5. **WebRTC 只发单向视频，H.264 / HEVC / AV1 都有 RTP 通道。** H.264 与 HEVC 用长度前缀加 `Length` packetizer，AV1 整包交给 `TemporalUnit` packetizer；载荷类型固定 96/97/98。`WebRtcHub` 为每个观看端建一条 track，上限 3；H.264 等 SPS 取 profile-level-id，HEVC/AV1 等第一帧关键帧，最长 8 秒，超时向页面回 `webrtc_no_keyframe`；等待之前先向编码器要一帧 IDR，桌面空闲时编码器可能很久不出关键帧，干等只会等到超时。轨道打开后再要一帧，补上缓存关键帧之后缺参考帧的增量帧；轨道打开前请求的 IDR 会因 `#open` 为 false 被丢掉，只有打开后的请求能续播。这个命令对 NVENC 与 oneVPL 生效，其它编码器靠 2 秒 GOP 自愈。同一个页面只开一条观看端：面板在播时画中画镜像面板画布，不另连一条。

6. **同一张接管票只保留最新连接。** 同一票的新控制连接接替旧连接，旧连接以 4001 关闭并提示查看页已在另一个窗口打开。控制 WS 每 10 秒发一次 ping，30 秒收不到任何入站帧就按超时关闭，防止半开连接占住观看者位。

7. **WebRTC 失败必须回退到 WebSocket + WebCodecs。** 信令不可用、8 秒内没有 `ontrack` 或 PeerConnection 不可用时，接管页继续用 `viewer.ws` 的帧，面板先重试一次再回退；回退原因是页面状态的一部分，不能静默。「WebRTC 通道还没建好」（`/state` 里 `webRtc.available` 为 false）不算回退，这时不写提示。

8. **GPU 直连按 NVENC → oneVPL → AMF → MFT → ffmpeg 的顺序降级。** NVENC 与 oneVPL 用 D3D11 纹理输入；oneVPL 的编码表面由运行时分配，每帧在 GPU 内拷一次，不需要 ffmpeg，也不回读 CPU。任一步失败都必须落到 ffmpeg，不能因为后端探测失败而让预览流起不来。

9. **信令与控制面只绑 loopback。** `webrtc.ws` 复用 `#secureTicketOk` 校验；预览与安全桌面路由不接受外部地址。日志和回包里不出现 token、密码或窗口内容。

10. **客户端一律用宿主注入的绝对 ws 地址。** 宿主的 `isSameAuthorityOrigin` 只认 http/https，`dsh-app://app` 这类自定义 Origin 过不了闸门；桌面外壳只对主窗口里目标是宿主 origin 的 `ws://127.0.0.1/*` 改写 `Origin` 并补 cookie。所以地址由 `__DSH_TRANSPORT__.streamBaseUrl` 拼成绝对地址，不用 `location.origin`。预览凭据 `previewKey` 由 `/state` 一并返回，客户端每次取状态都用最新值覆盖页面里注入的旧值：宿主重启后旧页面不刷新，`webrtc.ws` 的 `k` 与安全桌面 iframe 才不会被 403 拒绝。

11. **桌面端预览页与接管页经回环镜像打开。** 外壳的 `allowedNavigation` 拒绝宿主端口上的 loopback 地址，内置浏览器只能加载镜像端口。镜像只转发 `<previewRoute>/` 前缀；`<previewRoute>/enter?k=<previewKey>&to=<path>` 用宿主签发的 launch token 换 cookie 后 303 到目标。转发时 Host 保持镜像权威，Origin 与 Host 同权威，因此不改写任何头。镜像不加新端点、不放宽宿主围栏，凭据只有 `previewKey`。launch token 只从宿主 `webserver/entry-url` 事件取（`lib/host-entry.js`），0.3 起连接服务不再提供 `authenticatedUrl`；事件在 `dsh web` 默认配置下发一次，拿不到入口地址时镜像与桌面端「在浏览器中打开」退回不带凭据的普通地址。

12. **没有观看端 30 秒就收掉编码进程，等用户连再拉起。** 面板播 WebRTC 时不经过 `StreamBridge`，观看端计数要同时看 `stream.subscribers` 与 `webRtc.viewers`；原生观看端直连原帧端口，也要在进程活着时算一路。漏掉任何一路都会在用户看着的时候把流收掉，表现为画面停住、输入看不出效果。空闲收流后 `/watch` 的补流逻辑要跳过，等 `/stream` 升级或真实的观看请求再拉起；用户主动停流不算空闲收流。

13. **传输偏好只改选路，不改协议。** `streamTransport=webcodecs` 时面板与接管页直接连 `viewer.ws` 解码，不试 WebRTC；`auto` 仍是先试 WebRTC，失败或没有通道再回退。偏好只作用于新连接，已经连上的那条要重开预览才换。回退提示只在 WebRTC 超时时出现：没有通道时 `/state` 一刷新就会重连，按设置选的不算回退。

14. **原帧通道给新客户端补发最近一个关键帧组。** `pcwork-stream` 缓存最近一个 GOP（上限 120 包或 8MB），新连接先收这段再进实时队列；桌面静止时编码器不出帧，不补发就只能黑屏等到下一次画面变化。缓存从关键帧开始，超过上限整组丢弃，等下一个关键帧重新开始，不补发解不出来的半组。观看端据此假设连上即有画面，接收超时按输入投递间隔设置，不能按帧间隔设置。

15. **流重启换原帧端口时，开着的观看端由输入桥原地切过去。** 原帧端口每次启动重新分配；桥在观看端认证后发 `p <port>` 与 `g <width> <height>`，观看端断开旧连接、清掉没收完的半帧字节再连新端口，输入换算用新桌面尺寸。断开时不清接收缓冲会把旧帧残字节当成新流的帧头，之后一直对不齐；只重连不换端口则窗口会停在最后一帧。

16. **原生观看端优先硬件解码，失败必须回退软解。** 先枚举 H.264 硬件解码 MFT；没有可用的硬件 MFT 时，接受带 `MF_SA_D3D11_AWARE` 的 MFT 并给它 `IMFDXGIDeviceManager`。解码表面留在 GPU：NV12 纹理经 `ID3D11VideoProcessor` 转 BGRA 后直接交给交换链，不回读 CPU。设备要带 `D3D11_CREATE_DEVICE_VIDEO_SUPPORT` 并开启 multithread protection。初始化、异步事件、输出类型协商、解码或呈现失败都要回退同步软解，并在 `viewer.log` 写 `decode path=software reason=…`；`--decode auto|hardware|software` 只用于 A/B 与回退验证。

17. **两套观看端共用状态字段、关键帧与输入语义。** 原生 `viewerStatus` 报 `transport=raw`、`decode=hardware|software|none`、`backend` 与 `fallbackReason`，路径由观看端经输入桥的 `s path=…` 行回传；网页端报 `transport=webrtc|websocket`、`decode=webrtc|webcodecs`、`fallbackReason`（`onPath` 的第二个参数），不把浏览器内部后端写成 `hardware`。关键帧请求仍按第 5 条走同一个流进程：原生连上和硬解回退后各发一字节，网页轨道打开后发一字节，NVENC 在下一帧强制 IDR，其它编码器仍靠 2 秒 GOP。原生输入桥把 `m/d/u/w/k/K/t` 映射到宿主的 `move/mousedown/mouseup/wheel/keydown/keyup/type`，网页端走同一组动作。

18. **观看端窗口过程不能在 `WM_IME_NOTIFY` 里重新定位组合窗。** `ImmSetCompositionWindow` 与 `ImmSetCandidateWindow` 会同步回送 `IMN_SETCOMPOSITIONWINDOW` / `IMN_SETCANDIDATEPOS`，也就是 `WM_IME_NOTIFY`；在这个通知里再调 `ApplyImePosition` 就是无限递归，约九百层后栈溢出（`0xC00000FD`），进程被系统直接结束，窗口表现为打开即消失。只在组合开始与组合变化时定位，光标更新、尺寸变化、移动各走自己的调用点。窗口过程里任何会回送消息的调用都要能终止。

19. **窗口模式的安全桌面由输入桥推给原生观看端。** 面板与画中画在窗口模式不连流，安全桌面画面经 `lib/viewer-bridge.js` 的 `S <active> <w> <h>` 与 `F <base64 JPEG>` 行推给 `pcwork-viewer.exe`，观看端用 WIC 解成 BGRA 覆盖在流画面上；输入仍走同一条 input 路由，由 `#secureInput` 转给安全桌面 helper。安全桌面消失后观看端断开并重连原帧通道，取回最近的关键帧组。
