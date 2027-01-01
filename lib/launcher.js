// 启动器服务客户端（pcwork-launch.exe，SYSTEM 服务，命名管道）
//
// 为什么要有它：独立桌面（child session）里的进程是 Low 完整性标签，
// 而打包应用（Win11 计算器/记事本/画图/设置/终端…）只能由 Medium 完整性
// 的进程拉起来（IAAM 与 shell:AppsFolder 两条路在 Low 下都走不通）。
// SYSTEM 服务持有 SeTcb/SeAssignPrimaryToken/SeIncreaseQuota/SeSecurity，
// 能借会话内 token、改 TokenSessionId、重设完整性标签后 CreateProcessAsUser，
// 于是「一次安装、之后零提权」成为可能。
//
// 协议见 native/launch/Launch.cs 文件头。

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 与 native/launch/Launch.cs 的 PipeName 保持一致。 */
export const LAUNCHER_PIPE = 'pcwork-launch';

/**
 * 实际连接的管道。单元测试用 `PCWORK_LAUNCHER_PIPE` 指到假服务：连真服务会 arm
 * 安全桌面监视器，把本机正在进行的 UAC helper 收掉。
 */
function launcherPipePath() {
  return `\\\\.\\pipe\\${process.env.PCWORK_LAUNCHER_PIPE ?? LAUNCHER_PIPE}`;
}

export function launcherDataDir() {
  const programData = process.env.ProgramData ?? 'C:\\ProgramData';
  return join(programData, 'PCWork');
}

export function launcherExePath() {
  return join(launcherDataDir(), 'bin', 'pcwork-launch.exe');
}

export function launcherResultPath() {
  return join(launcherDataDir(), 'install-result.json');
}

function failure(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

/**
 * 管道忙时的重试间隔。服务是一连接一请求：处理完一条才重建下一个实例，
 * 这中间的几十毫秒里新 connect 会获取到 ERROR_PIPE_BUSY（libuv 折成 ENOENT），
 * 报成「没安装」会误导调用方去重装。累积约 1.5 秒足够跨过重建窗口。
 */
const BUSY_RETRY_MS = [80, 200, 400, 800];

/**
 * 向服务发一条请求；管道正忙时退避重试，重试用尽才判定服务不在。
 * @param {object} payload
 * @param {number} timeoutMs
 */
export async function launcherRequest(payload, timeoutMs = 5000) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await launcherSend(payload, timeoutMs);
    } catch (error) {
      if (error.code !== 'launcher_pipe_busy') throw error;
      if (attempt >= BUSY_RETRY_MS.length) {
        // 客户端分不清「没装」「停了」「忙」，交给上层文案去解释，别只报没安装。
        throw failure('launcher_not_installed', '启动器服务没有应答（没装、已停止，或正忙于别的请求）', {
          cause: error.message,
        });
      }
      await new Promise((resolve) => {
        setTimeout(resolve, BUSY_RETRY_MS[attempt]);
      });
    }
  }
}

/** 发一次请求，不做重试。 */
function launcherSend(payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect(launcherPipePath());
    let buffer = '';
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(value);
    };

    const timer = setTimeout(() => {
      finish(reject, failure('launcher_timeout', `启动器在 ${timeoutMs}ms 内没有应答`));
    }, timeoutMs);
    timer.unref?.();

    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) return;
      clearTimeout(timer);
      let reply;
      try {
        reply = JSON.parse(buffer.slice(0, at));
      } catch (error) {
        finish(reject, failure('launcher_bad_reply', `启动器回了非 JSON 应答：${buffer.slice(0, at)}`));
        return;
      }
      if (reply.ok) finish(resolve, reply);
      else finish(reject, failure(reply.error ?? 'launcher_failed', reply.detail ?? reply.error ?? '启动器拒绝了请求', { reply }));
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      const busy = error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
      finish(reject, failure(busy ? 'launcher_pipe_busy' : 'launcher_unreachable',
        busy ? `启动器管道暂时连不上：${error.code}` : `连不上启动器管道：${error.message}`));
    });
  });
}

/** 探活：返回服务自报的版本/pid/所在会话，以及调用方自己的会话号。 */
export function launcherPing(timeoutMs = 1500) {
  return launcherRequest({ op: 'ping' }, timeoutMs);
}

/**
 * 服务的能力清单（`caps`）。老版本服务没有这个字段 → 空数组；
 * 连不上 → `caps` 为 undefined，原因放 `error` 交给调用方分辨。
 * `clientSession` 是服务按管道对端 pid 反查出的调用方会话，也就是用户此刻的桌面会话。
 * @returns {Promise<{caps: string[]|undefined, clientSession: number|undefined, error: Error|undefined}>}
 */
export async function launcherCaps(timeoutMs = 1500) {
  try {
    const reply = await launcherPing(timeoutMs);
    const clientSession = Number(reply?.clientSession);
    return {
      caps: Array.isArray(reply?.caps) ? reply.caps : [],
      clientSession: Number.isInteger(clientSession) && clientSession >= 0 ? clientSession : undefined,
      error: undefined,
    };
  } catch (error) {
    return { caps: undefined, clientSession: undefined, error };
  }
}

/** 能不能用（装了就 true，异常一律 false，不抛）。 */
export async function launcherUsable(timeoutMs = 1500) {
  try {
    await launcherPing(timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * 在指定会话里以指定完整性启动一个进程。
 * 传 pid（例如独立桌面里 helper 的 pid）即可，服务自己反查会话号。
 * @param {{pid?: number, session?: number, exe: string, args?: string, il?: 'medium'|'low'}} params
 */
export async function launchViaLauncher(params, timeoutMs = 20000) {
  const { pid, session, exe, args, il } = params ?? {};
  if (!exe) throw failure('exe_required', 'launch 缺少 exe')
  if (typeof exe !== 'string') throw failure('exe_invalid', 'exe 必须是可执行文件路径字符串');
  if (pid === undefined && session === undefined) {
    throw failure('session_required', 'launch 需要 pid 或 session');
  }
  return launcherRequest({
    // pid 与 session 都要传：pid 决定借哪个进程的 token，session 决定投递到哪个会话
    ...(pid !== undefined ? { pid } : {}),
    ...(session !== undefined ? { session } : {}),
    exe,
    args: args ?? '',
    il: il ?? 'medium',
  }, timeoutMs);
}

/**
 * 用目标会话自己的登录令牌在指定会话里起进程（服务端 op: spawn-token）。
 *
 * launch 借调用方指定进程的令牌，并显式设成 Medium 完整性级别；spawn-token 用
 * WTSQueryUserToken + TokenLinkedToken 拿未过滤的完整令牌，不改级别。两条都不需要之后
 * 再提权。插件的提权执行与提权启动走 spawn-token。
 *
 * 服务不碰凭据：密码由侧车自己从 DPAPI 解（或经插件握手送明文），所以这里不传
 * password/dpapiPath；password 仅在使用 LogonUser 作为后备时需要。目标会话通过 pid 指定最直接：
 * 服务自己 ProcessIdToSessionId 反查。
 *
 * 完整令牌与子会话传输相斥的实测记录见 `.trellis/spec/child-session.md`。
 * @param {{pid?: number, session?: number, exe: string, args?: string, password?: string}} params
 */
export async function spawnWithToken(params, timeoutMs = 30000) {
  const { pid, session, exe, args, password } = params ?? {};
  if (!exe) throw failure('exe_required', 'spawn-token 缺少 exe');
  if (typeof exe !== 'string') throw failure('exe_invalid', 'exe 必须是可执行文件路径字符串');
  if (pid === undefined && session === undefined) {
    throw failure('session_required', 'spawn-token 需要 pid 或 session');
  }
  return launcherRequest({
    op: 'spawn-token',
    ...(pid !== undefined ? { pid } : {}),
    ...(session !== undefined ? { session } : {}),
    exe,
    args: args ?? '',
    ...(password ? { password } : {}),
  }, timeoutMs);
}

/**
 * 激活打包应用（AUMID）。SYSTEM 服务自己调 IAAM 会被拒，所以由它起一个
 * 会话内的 Medium 子进程（同一个 exe 的 --activate 模式）去碰 Shell.Application。
 * 返回 {activated, activatorPid, session, aumid}；不保证应用窗口已经出现。
 */
export async function activateViaLauncher(params, timeoutMs = 20000) {
  const { pid, session, aumid } = params ?? {}
  if (!aumid) throw failure('aumid_required', 'activate 缺少 aumid')
  if (pid === undefined && session === undefined) {
    throw failure('session_required', 'activate 需要 pid 或 session')
  }
  return launcherRequest({
    ...(pid !== undefined ? { pid } : {}),
    ...(session !== undefined ? { session } : {}),
    aumid,
  }, timeoutMs)
}

/** 读安装结果文件（安装器每步都刷新它）。 */
export async function readInstallResult() {
  try {
    return JSON.parse(await readFile(launcherResultPath(), 'utf8'));
  } catch {
    return undefined;
  }
}

/* 安装参数：帧率上限是可选项，由面板在安装对话框里勾选后才带上 */
export function launcherInstallArgs(frameRateBoost) {
  return frameRateBoost === true ? '--install --frame-rate-boost' : '--install';
}

export function launcherUninstallArgs(resultFile) {
  const quotedPath = `"${String(resultFile).replace(/"/g, '\\"')}"`;
  return `--uninstall --result-file ${quotedPath}`;
}

function psSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export async function readUninstallResult(resultFile) {
  try {
    return JSON.parse(await readFile(resultFile, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * 提权卸载启动器服务。调用方负责把 exe 复制到 ProgramData 之外的临时目录，
 * resultFile 也放在外层临时目录里（ProgramData 会随卸载一起被删掉）。
 * 用 -PassThru + exit $p.ExitCode 拿到子进程真实退出码，不能只靠 PowerShell 自身退出码。
 */
export async function uninstallLauncher({ exePath, resultFile, timeoutMs = 180000, execImpl = execFileAsync } = {}) {
  if (typeof exePath !== 'string' || exePath.length === 0 || typeof resultFile !== 'string' || resultFile.length === 0) {
    throw failure('launcher_uninstall_invalid_args', '卸载启动器缺少程序路径或结果文件路径');
  }
  const script = `$p = Start-Process -FilePath ${psSingleQuoted(exePath)} -ArgumentList ${psSingleQuoted(launcherUninstallArgs(resultFile))} -Verb RunAs -PassThru -Wait; exit $p.ExitCode`;
  const started = Date.now();
  try {
    await execImpl('powershell', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ], { timeout: timeoutMs, windowsHide: true });
  } catch (error) {
    const result = await readUninstallResult(resultFile);
    if (error.code === 'ETIMEDOUT' || error.killed) {
      throw failure('launcher_uninstall_pending', 'UAC 提权窗口可能还在等待确认，请在本机检查安全桌面', { elapsedMs: Date.now() - started, result });
    }
    const text = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    if (error.code === 1223 || /1223|canceled|cancelled|已取消/i.test(text)) {
      throw failure('launcher_uninstall_cancelled', 'UAC 提权被取消，没有删除数据', { result });
    }
    if (result?.ok === true) return result;
    const failedSteps = (result?.steps ?? []).filter((step) => step.ok === false).map((step) => step.name);
    throw failure(
      'launcher_uninstall_incomplete',
      `启动器服务卸载未完成${failedSteps.length > 0 ? `：${failedSteps.join('、')}` : ''}`,
      { result, exitCode: error.code, detail: text.trim().slice(0, 500) },
    );
  }
  const result = await readUninstallResult(resultFile);
  if (result?.ok !== true) {
    const failedSteps = (result?.steps ?? []).filter((step) => step.ok === false).map((step) => step.name);
    throw failure(
      'launcher_uninstall_incomplete',
      `启动器服务卸载未通过完整验证${failedSteps.length > 0 ? `：${failedSteps.join('、')}` : ''}`,
      { result },
    );
  }
  return result;
}

/**
 * 提权安装：拉 UAC 跑 `--install`，然后以结果文件为准。
 * 用户点了「否」→ launcher_install_cancelled；UAC 在安全桌面上看不到 →
 * 超时返回 launcher_install_pending（调用方要如实告诉用户去本机点一下）。
 */
export async function installLauncher({ exePath, frameRateBoost = false, timeoutMs = 180000 } = {}) {
  const exe = exePath ?? launcherExePath();
  const installArgs = launcherInstallArgs(frameRateBoost);
  const started = Date.now();
  try {
    await execFileAsync('powershell', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process -FilePath '${exe}' -ArgumentList '${installArgs}' -Verb RunAs -Wait`,
    ], { timeout: timeoutMs, windowsHide: true });
  } catch (error) {
    if (error.code === 'ETIMEDOUT' || error.killed) {
      throw failure('launcher_install_pending', 'UAC 提权窗口在安全桌面上，远程工具可能看不到：需要在本机点一次「是」', { elapsedMs: Date.now() - started });
    }
    const text = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    if (/1223|canceled|cancelled|已取消/i.test(text)) {
      throw failure('launcher_install_cancelled', 'UAC 提权被取消');
    }
    const result = await readInstallResult();
    if (result?.ok) return result;
    throw installFailure(result, `安装失败：${text.trim() || error.message}`);
  }
  const result = await readInstallResult();
  if (!result?.ok) {
    throw installFailure(result, `安装没有写出成功结果：${JSON.stringify(result ?? null)}`);
  }
  return result;
}

/** 安装失败按步骤区分：服务停不下来重试也没用，要先清掉旧服务进程。 */
export function installFailure(result, fallbackMessage) {
  if (result?.step === 'stop_service') {
    return failure('launcher_service_stuck', '启动器服务没有停下，更新没有完成', { result });
  }
  return failure('launcher_install_failed', fallbackMessage, { result });
}

/** 只读状态：直接跑同一 exe 的 `--status`（不需要提权）。 */
export async function launcherStatus({ exePath, timeoutMs = 10000 } = {}) {
  const exe = exePath ?? launcherExePath();
  try {
    const { stdout } = await execFileAsync(exe, ['--status'], { timeout: timeoutMs, windowsHide: true });
    return parseStatus(stdout);
  } catch (error) {
    // `--status` 用非 0 退出码表示不能用，此时 stdout 里仍是完整的键值行，解析结果不能丢
    const text = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    return { ...parseStatus(text), usable: false, error: error.message };
  }
}

export function parseStatus(text) {
  const read = (key) => {
    const line = text.split(/\r?\n/).find((item) => item.trim().startsWith(`${key}=`));
    return line ? line.slice(line.indexOf('=') + 1).trim() : undefined;
  };
  const usableLine = text.split(/\r?\n/).find((item) => /^status:/i.test(item.trim()));
  return {
    usable: Boolean(usableLine && /USABLE/i.test(usableLine) && !/NOT USABLE/i.test(usableLine)),
    installed: read('installed') === 'true',
    version: read('version'),
    serviceState: read('service_state')?.replace(/\s+/g, ' '),
    exitCode: readExitCode(text),
    exe: read('exe'),
    config: read('config'),
    dumps: read('dumps'),
    pipe: read('pipe'),
    raw: text.trim(),
  };
}

/** `--status` 把 sc 的输出原样带出来，退出码单独一行：`WIN32_EXIT_CODE : 1067 (0x42b)`。 */
function readExitCode(text) {
  const match = /WIN32_EXIT_CODE\s*:\s*(\d+)/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

/**
 * 启动器不可用时，用户下一步该做什么。
 *
 * 四种情况各有各的命令：没装要装，停了要拉起来，在跑但管道不通要重试，缺 spawn 是版本旧。
 * @param {Error|undefined} error launcherPing 的失败原因；undefined 表示服务答了但能力列表不合用
 * @param {object|undefined} status launcherStatus 的结果，用来分清是没装、停了、还是在跑
 */
export function launcherUnavailableMessage(error, status) {
  const exe = launcherExePath();
  if (status?.installed === false) {
    return '启动器未安装：在 PCWork 面板点「安装并开启」（会拉一次 UAC，即管理员执行插件包内 native/out/pcwork-launch.exe --install）';
  }
  if (error === undefined) {
    return `启动器版本过旧：服务在跑，但能力列表缺少 spawn；以管理员运行 "${exe}" --install 更新`;
  }
  const cause = error.cause ?? error.message;
  const state = status?.serviceState;
  if (typeof state === 'string' && state.includes('STOPPED')) {
    const exit = status.exitCode === undefined ? '' : `，退出码 ${status.exitCode}`;
    return `启动器服务已停止（${state}${exit}）：以管理员运行 "${exe}" --repair 重新拉起`;
  }
  if (status?.usable === true) {
    return `启动器服务在跑，但管道暂时不通（${cause}）：重试一次；连续失败就运行 "${exe}" --repair`;
  }
  return `启动器服务没有应答（${cause}）：以管理员运行 "${exe}" --repair 重新拉起；没装过就运行 "${exe}" --install`;
}
