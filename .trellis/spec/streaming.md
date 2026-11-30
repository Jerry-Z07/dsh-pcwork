# 预览流与 WebRTC

适用范围：`lib/stream.js`、`lib/stream-probe.js`、`lib/webrtc.js`、`lib/remote-viewer.js` 的接手页、`native/encode/stream_server.cpp`。结论日期 2026-11-30。

## 硬规则

1. **上游帧格式固定为 `[1B flags][4B BE len][访问单元]`。** `flags` 的 bit 0 表示关键帧；H.264/HEVC 是 Annex-B，AV1 是裸 OBU。参数集随关键帧带内下发，不单独走带外 description。

2. **编码器候选先经 `--probe` 过滤。** `pcwork-stream --probe` 输出带 `probe:1` 的单行 JSON；只认这一行，日志行忽略。NVENC、Intel oneVPL 与 AMD AMF 按 `backends[].codecs` 过滤，QSV/AMF 还需要对应厂商的适配器；没有探测结果时保持 `lib/options.js` 的候选顺序。

3. **捕获设备按主显示器选择。** 先找驱动主显示器的 `IDXGIOutput` 对应适配器并在其上建 D3D11 device；编码器厂商与该适配器不一致时再退到厂商适配器。`--probe` 同时报告 `outputs` 与 `primaryAdapter`，`stream-probe` 不解析这两个字段，它们用于诊断，不参与候选过滤。

4. **WebRTC 只发单向视频，H.264 / HEVC / AV1 都有 RTP 通道。** H.264 与 HEVC 用长度前缀加 `Length` packetizer，AV1 整包交给 `TemporalUnit` packetizer；载荷类型固定 96/97/98。`WebRtcHub` 为每个观看端建一条 track，上限 3；H.264 等 SPS 取 profile-level-id，HEVC/AV1 等第一帧关键帧，最长 8 秒，超时向页面回 `webrtc_no_keyframe`。新观看端就绪后向编码器请求一帧 IDR；这个命令对 NVENC 与 oneVPL 生效，其它编码器靠 2 秒 GOP 自愈。

5. **同一张接手票只保留最新连接。** 同一票的新控制连接接替旧连接，旧连接以 4001 关闭并提示查看页已在另一个窗口打开。控制 WS 每 10 秒发一次 ping，30 秒收不到任何入站帧就按超时关闭，防止半开连接占住观看者位。

6. **WebRTC 失败必须回退到 WebSocket + WebCodecs。** 信令不可用、8 秒内没有 `ontrack` 或 PeerConnection 不可用时，接手页继续用 `viewer.ws` 的帧；回退原因是页面状态的一部分，不能静默。

7. **GPU 直连按 NVENC → oneVPL → AMF → MFT → ffmpeg 的顺序降级。** NVENC 与 oneVPL 用 D3D11 纹理输入；oneVPL 的编码表面由运行时分配，每帧在 GPU 内拷一次，不需要 ffmpeg，也不回读 CPU。任一步失败都必须落到 ffmpeg，不能因为后端探测失败而让预览流起不来。

8. **信令与控制面只绑 loopback。** `webrtc.ws` 复用 `#secureTicketOk` 校验；预览与安全桌面路由不接受外部地址。日志和回包里不出现 token、密码或窗口内容。
