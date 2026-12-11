/**
 * 通道路由：告诉模型「这件事该走哪条通道」，而不是让它凭记忆猜。
 *
 * 三层：
 *   L1 静态特征：目标的应用名 / exe / 窗口类名 / aumid 命中已知表；
 *   L2 一次 probe：静态表给不出答案或需要确认时，读一次窗口能力（走 probe 缓存，通常零成本）；
 *   L3 回包降档：ui 回 `unresolved` / `unavailable` / `pixel` 时下一跳走哪，由 DOWNGRADE 定。
 *
 * 只给建议，不接管调用：模型看完可以照做，也可以自己换路；换路之后 metrics 会把真实
 * 成功率算进来，下次的建议随之变化。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launcherUsable } from './launcher.js';

/**
 * 五条通道的元数据。`how` 是给模型的「照抄就能用」的首个调用，
 * 里面带尖括号的地方要它自己填（路径、URL、命令），填不出来说明通道选错了。
 */
export const CHANNELS = {
  exec: {
    tool: 'pcwork_exec',
    label: '命令行',
    cost: '一次调用回文本，没有回合成本',
    how: { tool: 'pcwork_exec', args: { command: '<要跑的命令或脚本>' } },
    note: '能用命令行、脚本、导出文件做完的事，别碰界面',
  },
  cdp: {
    tool: 'pcwork_browser',
    label: 'CDP',
    cost: 'open 632ms + attach 881ms，之后每步几十毫秒',
    how: { tool: 'pcwork_browser', args: { action: 'open', url: '<URL>' } },
    note: '开完按回包的 attachCommand 操作（playwright-cli 或 agent-browser），再一次跑完整段',
  },
  uia: {
    tool: 'pcwork_ui',
    label: 'UIA',
    cost: 'probe 138ms、tree 431ms、click 15ms、set 4ms',
    how: { tool: 'pcwork_ui', args: { action: 'probe' } },
    note: '有 Invoke 就语义点击，有 Value 就直接写值；两样都没有才退回矩形点',
  },
  'launcher-pixel': {
    tool: 'pcwork_input',
    label: '启动器激活 + 矩形点',
    cost: 'launch 612ms，之后按 probe 给的 rect 点',
    how: { tool: 'pcwork_input', args: { action: 'launch', aumid: '<aumid>' } },
    note: '打包应用在独立桌面里只能这样启动；激活后先 probe，rich 树可用 UIA，0-1 节点才退回矩形点',
  },
  snapshot: {
    tool: 'pcwork_snapshot',
    label: '截取画面 + 坐标',
    cost: '118ms 一张 1280×800 PNG',
    how: { tool: 'pcwork_snapshot', args: {} },
    note: '每做一步都要先看一张图才能决定下一步，步数一多就慢',
  },
};

/** 规范顺序：分数相同按这个排，保证同样的输入回同样的顺序 */
export const CHANNEL_ORDER = ['exec', 'cdp', 'uia', 'launcher-pixel', 'snapshot'];

/**
 * L3 降档表：某个通道回了某种 mode，下一步该走哪。
 * mode 是正常回包字段，不是错误。按 hint 换通道继续，不要当失败重试。
 */
export const DOWNGRADE = {
  uia: {
    unresolved: { channel: 'uia', hint: 'token 过期或元素被换掉了，重新 tree 拿新 token 再点' },
    unavailable: { channel: 'snapshot', hint: '这个元素不接受该动作（没有可用的模式），改用矩形中心真点或截取画面' },
    pixel: { channel: 'snapshot', hint: '已经退到坐标点击；后面还要按位置判断时先 snapshot' },
  },
  'launcher-pixel': {
    unavailable: { channel: 'snapshot', hint: 'launch 起不来（launcher 未装或激活失败），退到截取画面确认现状' },
  },
  cdp: {
    unavailable: { channel: 'uia', hint: '页面拿不到或不许附加，改用 UIA 或命令行' },
  },
  exec: {
    unavailable: { channel: 'uia', hint: '应用没有可用的命令行接口' },
  },
};

/**
 * 给定「哪个通道 + 回了什么 mode」→ 下一跳。
 * `undefined` 表示这条通道不降档（继续用它，或本来就没有别的路）。
 */
export function nextChannel(channel, mode) {
  if (typeof mode !== 'string' || mode === '') return undefined;
  return DOWNGRADE[channel]?.[mode];
}

/** 常见打包应用的 aumid。模型给的 target 是应用名时拿它补全，不用自己记 GUID */
export const KNOWN_AUMIDS = {
  calculator: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
  'calc.exe': 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
  notepad: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',
  'notepad.exe': 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',
  terminal: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App',
  'wt.exe': 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App',
  paint: 'Microsoft.Paint_8wekyb3d8bbwe!App',
  'mspaint.exe': 'Microsoft.Paint_8wekyb3d8bbwe!App',
  settings: 'windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel',
  'systemsettings.exe': 'windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel',
};

/** 静态表。命中按数组顺序取第一条，所以把更具体的放前面 */
export const STATIC_RULES = [
  {
    id: 'cli',
    label: '命令行工具',
    if: ({ stem }) => CLI_NAMES.has(stem),
    channels: ['exec'],
    traps: ['输出走 stdout，别去解析窗口里的文字'],
  },
  {
    id: 'browser',
    label: '浏览器',
    if: ({ stem }) => BROWSERS.has(stem),
    channels: ['cdp', 'uia', 'snapshot'],
    traps: [
      '网页任务走 CDP；浏览器自身的菜单/设置窗口才用 UIA',
      'CDP 只能连我们自己的 pcwork_browser 起的那个实例（带 --remote-debugging-port）',
    ],
  },
  {
    id: 'packaged',
    label: '打包应用（UWP/WinUI）',
    // 只有当窗口类是 ApplicationFrameWindow，或压根没有窗口证据（还在选怎么启动）时才算打包应用：
    // 窗口已经在跑且类名是 Notepad/CabinetWClass 这类时，走 UIA 更省事
    if: ({ window, aumid }) => window?.class === 'ApplicationFrameWindow'
      || (window === undefined && aumid !== undefined),
    channels: ['launcher-pixel', 'uia', 'snapshot'],
    traps: [
      '独立桌面里 start shell:AppsFolder 与 explorer shell: 都是静默失败（rc=0 却不启动），必须走启动器 --activate',
      '激活后先 probe 看 rich；Notepad 与计算器实测都有完整 UIA 树，rich=false 或节点极少才按 rect 点',
      'launch 不保证窗口已出现，等窗口要 probe 轮询',
    ],
  },
  {
    id: 'winforms',
    label: 'WinForms / WPF',
    if: ({ classLower }) => /^windowsforms10/.test(classLower) || /^hwndwrapper/.test(classLower),
    channels: ['uia', 'snapshot'],
    traps: ['先 probe 看 rich；rich=true 才值得走 UIA'],
  },
  {
    id: 'electron',
    label: 'Electron',
    if: ({ classLower }) => classLower === 'chrome_widgetwin_1',
    channels: ['uia', 'snapshot', 'cdp'],
    traps: [
      'Electron 的 UIA 树能读但常常没有 Invoke/Value 模式，退回矩形点很常见',
      'CDP 只有它自己带 --remote-debugging-port 起来时才有，不是我们起的实例别指望',
    ],
  },
  {
    id: 'legacy-ui',
    label: '传统 Win32 界面',
    if: ({ classLower }) => LEGACY_UIA_CLASSES.has(classLower),
    channels: ['uia', 'snapshot'],
    traps: ['#32770 是对话框类名，先 probe 再看 tree'],
  },
  {
    id: 'no-uia',
    label: '没有可读界面的程序',
    if: ({ classLower }) => NO_UIA_MATCHERS.some((match) => match(classLower)),
    channels: ['snapshot', 'exec'],
    traps: ['Java / Qt / 自绘界面基本没有 UIA，别在 tree 上耗回合'],
  },
];

const CLI_NAMES = new Set([
  'cmd', 'powershell', 'pwsh', 'node', 'python', 'python3', 'git', 'dotnet', '7z', 'curl',
  'tar', 'winget', 'msiexec', 'sc', 'schtasks', 'reg', 'whoami', 'tasklist', 'taskkill', 'net',
  'ipconfig', 'robocopy', 'ffmpeg', 'wsl',
]);
const BROWSERS = new Set(['chrome', 'msedge', 'chromium', 'brave', 'vivaldi']);
const LEGACY_UIA_CLASSES = new Set([
  'notepad', '#32770', 'cabinetwclass', 'explorewclass', 'wordpadclass', 'opusapp',
  'notepad++',
]);
// Java 系（AWT/SWT）、Qt 各版本、Delphi 的主窗体类名：这些界面在 UIA 里基本读不出东西，
// 类名不可枚举（Qt 每个小版本都换数字）所以用匹配函数而不是列表
const NO_UIA_MATCHERS = [
  (name) => name === 'sunawtframe',
  (name) => name.startsWith('swt_w'),
  (name) => /^qt\d/.test(name),
  (name) => name.startsWith('qwindowicon'),
  (name) => name.startsWith('tapplication'),
];

/**
 * 把模型给的 target 拆成可用于匹配的形状。
 * 支持：应用名（calculator）、exe 名/路径、aumid（带 `!`）、URL、窗口标题片段、类名。
 */
export function normalizeTarget(target) {
  const text = String(target ?? '').trim();
  if (text === '') return { text: '' };
  const lower = text.toLowerCase();
  const stem = lower.replace(/\.exe$/i, '').split(/[\\/]/).pop();
  return {
    text,
    lower,
    stem,
    url: /^(https?|file|about):/i.test(text) ? text : undefined,
    aumid: text.includes('!') ? text : KNOWN_AUMIDS[stem] ?? KNOWN_AUMIDS[lower],
  };
}

/** L1：静态分类。窗口类名优先于 target（它来自实测而非猜测） */
export function classify({ target, window } = {}) {
  const tokens = normalizeTarget(target);
  const classLower = String(window?.class ?? '').toLowerCase();
  const ctx = { ...tokens, window, classLower, aumid: tokens.aumid ?? (window?.aumid || undefined) };
  for (const rule of STATIC_RULES) {
    if (rule.if(ctx)) return { rule, tokens };
  }
  return { rule: undefined, tokens };
}

/**
 * 从 probe 回包里挑一个窗口当作证据。
 * hwnd/pid 精确匹配优先；给了 target 就按类名/标题模糊找；都没有且只有一个窗口时就用它。
 */
export function selectWindow(reply, params = {}) {
  const windows = Array.isArray(reply?.windows) ? reply.windows : [];
  if (windows.length === 0) return undefined;
  const hwnd = Number(params.hwnd);
  if (Number.isFinite(hwnd) && hwnd > 0) {
    const hit = windows.find((item) => Number(item.hwnd) === Math.round(hwnd));
    if (hit !== undefined) return hit;
  }
  const pid = Number(params.pid);
  if (Number.isFinite(pid) && pid > 0) {
    const hit = windows.find((item) => Number(item.pid) === Math.round(pid));
    if (hit !== undefined) return hit;
  }
  const text = String(params.target ?? '').trim().toLowerCase();
  if (text !== '') {
    const hit = windows.find((item) => String(item.class ?? '').toLowerCase().includes(text)
      || String(item.title ?? '').toLowerCase().includes(text));
    if (hit !== undefined) return hit;
  }
  return windows.length === 1 ? windows[0] : undefined;
}

/**
 * L2：把 probe 的一个窗口条目翻译成「UIA 到底能不能用」。
 * `uia:false` 是 helper 的降级条目（有 rect 没有节点）；`rich` 是它的自评。
 */
export function uiaEvidence(window) {
  if (window === undefined) return { usable: 'unknown' };
  if (window.uia === false) {
    return { usable: 'no', why: 'probe 回的是 uia:false 的降级条目（有 rect 没有节点）' };
  }
  const patterns = Array.isArray(window.patterns) ? window.patterns : [];
  const nodes = Number(window.nodes ?? 0);
  const rich = window.rich === true;
  const semantic = patterns.includes('Invoke') || patterns.includes('Value');
  if (rich && (semantic || nodes >= 3)) {
    return {
      usable: 'yes',
      why: `rich=true，${nodes} 节点，模式 ${patterns.join('/') || '无'}`,
      semantic,
    };
  }
  if (nodes <= 2 && !rich) {
    return { usable: 'no', why: `只有 ${nodes} 个节点且 rich=false` };
  }
  return { usable: 'maybe', why: `rich=${rich}，${nodes} 节点，模式 ${patterns.join('/') || '无'}` };
}

/**
 * metrics 里读出来的历史成功率：key 是窗口类名（回包里的 app），
 * 所以 target 是应用名时要靠模糊匹配去对。
 */
export function lookupStats(stats, target, window) {
  if (!(stats instanceof Map) || stats.size === 0) return {};
  const keys = [];
  const klass = String(window?.class ?? '').toLowerCase();
  if (klass !== '') keys.push(klass);
  const stem = normalizeTarget(target).stem;
  if (stem !== undefined) keys.push(stem);
  for (const key of keys) {
    for (const [app, value] of stats) {
      if (app === key || app.includes(key) || key.includes(app)) return value;
    }
  }
  return {};
}

/**
 * 打分并排序。分数只是排序依据，回包里给的是理由，模型按理由自己判断。
 * 规则顺序的基准分：第一条 100、之后每层 -6。
 */
export function scoreChannels({ rule, window, tokens = {}, stats = new Map(), launcherOk } = {}) {
  // 没命中静态表时的兜底：手上有窗口就先读它的能力，连窗口都没有才按「能命令行就命令行」排序
  const base = rule?.channels ?? (window === undefined ? ['exec', 'uia', 'snapshot'] : ['uia', 'snapshot', 'exec']);
  const evidence = uiaEvidence(window);
  const local = lookupStats(stats, tokens.text, window);
  const out = [];
  base.forEach((id, index) => {
    const meta = CHANNELS[id];
    const score = 100 - index * 6;
    const entry = {
      id,
      tool: meta.tool,
      label: meta.label,
      score,
      why: [],
      how: meta.how,
    };
    if (index === 0 && rule !== undefined) entry.why.push(`静态特征：${rule.label}`);
    if (index === 0 && rule === undefined) entry.why.push('没有命中静态表，按通用顺序给建议');
    if (id === 'uia') applyUia(entry, evidence, window);
    if (id === 'cdp') applyCdp(entry, tokens);
    if (id === 'launcher-pixel') applyLauncher(entry, tokens, launcherOk);
    if (id === 'exec') entry.why.push('一次调用直接拿文本结果');
    if (id === 'snapshot') entry.why.push('兜底：任何界面都能看');
    const stat = local[id];
    if (stat !== undefined && stat.total >= 3) {
      entry.score += stat.rate >= 0.75 ? 25 : stat.rate <= 0.4 ? -25 : 0;
      entry.why.push(`历史 ${stat.total} 次，成功率 ${Math.round(stat.rate * 100)}%，均 ${Math.round(stat.avgMs)}ms`);
      entry.history = { ...stat, rate: Math.round(stat.rate * 100) / 100 };
    }
    out.push(entry);
  });
  out.sort((a, b) => (b.score - a.score) || (CHANNEL_ORDER.indexOf(a.id) - CHANNEL_ORDER.indexOf(b.id)));
  return { channels: out, evidence };
}

function applyUia(entry, evidence, window) {
  if (evidence.usable === 'no') {
    entry.blocked = evidence.why;
    entry.score -= 1000;
    entry.why.push(`不可用：${evidence.why}`);
    return;
  }
  if (evidence.usable === 'yes') {
    entry.score += 40;
    entry.why.push(`可用：${evidence.why}`);
    if (evidence.semantic === true) entry.why.push('有 Invoke/Value 模式，可以语义点击与直接写值，不碰鼠标键盘');
  } else if (evidence.usable === 'maybe') {
    entry.score += 6;
    entry.why.push(`待确认：${evidence.why}`);
  }
  if (Number(window?.nodes) <= 2 && window?.uia !== false) entry.why.push('节点很少，操作可能仍要退回坐标');
}

function applyCdp(entry, tokens) {
  if (tokens.url !== undefined) {
    entry.score += 25;
    entry.why.push('目标是 URL，整段流程能写成一个 run-code 一次跑完');
  } else {
    entry.score -= 10;
    entry.why.push('没有 URL：这个通道只对我们自己起的浏览器实例有效，别去附加其他实例的');
  }
}

function applyLauncher(entry, tokens, launcherOk) {
  if (tokens.aumid !== undefined) entry.why.push(`aumid 已知：${tokens.aumid}`);
  else entry.why.push('需要 aumid（打包应用的启动入口，形如 xxx!App）');
  if (launcherOk === true) entry.score += 15;
  else if (launcherOk === false) {
    entry.blocked = '启动器服务 pcwork-launch 不可用';
    entry.score -= 1000;
  }
}

/** 配方文件名：把任何 key 变成安全的 ascii 片段，同一应用永远落到同一个文件 */
export function recipeSlug(key) {
  const slug = String(key ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (slug === '' ? 'unknown' : slug).slice(0, 64);
}

export function recipesDir(options) {
  return join(options.stateDir, 'recipes');
}

export async function readRecipe(options, keys) {
  for (const key of keys) {
    if (key === undefined || key === '') continue;
    try {
      const raw = await readFile(join(recipesDir(options), `${recipeSlug(key)}.json`), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.channel === 'string') return parsed;
    } catch { /* 没配方是常态 */ }
  }
  return undefined;
}

export async function writeRecipe(options, key, recipe) {
  const dir = recipesDir(options);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${recipeSlug(key)}.json`);
  await writeFile(file, `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');
  return file;
}

/**
 * 统计 metrics.jsonl：按 (app, channel) 聚合成功率与均耗时。
 * 只读末尾 maxLines 行。埋点的价值在近期分布，不在全量统计。
 */
export async function loadStats(options, maxLines = 2000) {
  const stats = new Map();
  let text;
  try {
    text = await readFile(options.metricsFile, 'utf8');
  } catch {
    return stats;
  }
  const lines = text.trimEnd().split('\n').slice(-maxLines);
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const app = typeof entry.app === 'string' ? entry.app.toLowerCase() : '';
    const channel = typeof entry.channel === 'string' ? entry.channel : '';
    if (app === '' || channel === '') continue;
    const id = `${app}|${channel}`;
    const row = stats.get(id) ?? { app, channel, total: 0, ok: 0, ms: 0 };
    row.total += 1;
    if (entry.ok === true) row.ok += 1;
    if (Number.isFinite(entry.ms)) row.ms += entry.ms;
    stats.set(id, row);
  }
  const byApp = new Map();
  for (const row of stats.values()) {
    const current = byApp.get(row.app) ?? {};
    current[row.channel] = { total: row.total, ok: row.ok, rate: row.ok / row.total, avgMs: row.ms / row.total };
    byApp.set(row.app, current);
  }
  return byApp;
}

/** 配方能用的前提是它没有过期：命中次数越多越可信，失败一次就-掉一半信任 */
export function recipeTrust(recipe) {
  if (recipe === undefined) return 0;
  const hits = Number(recipe.hits ?? 0);
  const fails = Number(recipe.fails ?? 0);
  return hits - fails;
}

/**
 * 主入口：给一次建议。`probe` 由调用方决定要不要做（会话没开就跳过了）。
 */
export async function routeSuggest(options, sessions, params = {}) {
  const target = typeof params.target === 'string' ? params.target : '';
  const wantProbe = params.probe !== false && (target !== '' || params.hwnd !== undefined || params.pid !== undefined);
  let probeReply;
  let probeNote;
  if (wantProbe) {
    const status = await sessions.status().catch(() => undefined);
    if (status?.open !== true) {
      probeNote = '会话没开，跳过 probe；建议只基于静态特征';
    } else {
      try {
        probeReply = await sessions.uiProbe({
          hwnd: params.hwnd,
          pid: params.pid,
          refresh: params.refresh === true,
          via: params.via,
        });
      } catch (error) {
        probeNote = `probe 失败：${error.code ?? error.message}；建议只基于静态特征`;
      }
    }
  }
  const window = probeReply === undefined ? undefined : selectWindow(probeReply, params);
  const { rule, tokens } = classify({ target, window });
  const keys = recipeKeys(target, window, tokens);
  const recipe = params.recipe === false ? undefined : await readRecipe(options, keys);
  const stats = params.stats === false ? new Map() : await loadStats(options);
  const { channels, evidence } = scoreChannels({ rule, window, tokens, stats });
  // 配方是「上次真跑通过的」东西，压过静态表与历史统计。但仍标出它来自哪次
  if (recipeTrust(recipe) > 0 && CHANNELS[recipe.channel] !== undefined) {
    // 配方记的是「真跑通过的那条路」，它可能压根不在静态候选里（静态表把它判成了未知界面）
    let hit = channels.find((item) => item.id === recipe.channel);
    if (hit === undefined) {
      hit = syntheticChannel(recipe.channel);
      channels.push(hit);
    }
    channels.splice(channels.indexOf(hit), 1);
    hit.blocked = undefined;
    hit.score += 60;
    hit.why = [`配方：${recipe.app ?? keys[0]} 上次用这条通道跑通过（命中 ${recipe.hits ?? 1} 次）`, ...hit.why];
    if (recipe.how !== undefined) hit.how = recipe.how;
    if (Array.isArray(recipe.traps)) hit.traps = recipe.traps;
    channels.unshift(hit);
  }
  let launcherOk;
  if (channels.some((item) => item.id === 'launcher-pixel' && item.blocked === undefined)) {
    launcherOk = await launcherUsable().catch(() => false);
    const entry = channels.find((item) => item.id === 'launcher-pixel');
    if (entry !== undefined && entry.blocked === undefined) {
      if (launcherOk === true) entry.why.push('启动器服务 pcwork-launch 在跑');
      else {
        entry.blocked = '启动器服务 pcwork-launch 不可用（打包应用会回 packaged_unsupported）';
        entry.score -= 1000;
      }
      channels.sort((a, b) => (b.score - a.score) || (CHANNEL_ORDER.indexOf(a.id) - CHANNEL_ORDER.indexOf(b.id)));
    }
  }
  const recommended = channels.find((item) => item.blocked === undefined)?.id;
  const primary = channels.find((item) => item.id === recommended);
  const reply = {
    app: window?.class ?? rule?.label ?? (target === '' ? undefined : target),
    target: target === '' ? undefined : target,
    recommended,
    channels: channels.map((item) => hookup(item, tokens)),
    next: primary === undefined ? undefined : DOWNGRADE[primary.id],
    evidence: {
      source: recipeTrust(recipe) > 0 ? 'recipe+static' : probeReply === undefined ? 'static' : 'probe+static',
      cached: probeReply?.cached === true,
      probeVia: probeReply?.via,
      window: window === undefined ? undefined : { hwnd: window.hwnd, pid: window.pid, class: window.class, title: window.title, nodes: window.nodes, rich: window.rich },
      uia: evidence.usable,
      uiaWhy: evidence.why,
      recipe: recipe === undefined ? undefined : { channel: recipe.channel, hits: recipe.hits, updatedAt: recipe.updatedAt },
    },
    traps: rule?.traps ?? [],
  };
  if (probeNote !== undefined) reply.probeNote = probeNote;
  return reply;
}

/** 配方给出了一个静态候选里没有的通道时，按元数据造一条 */
function syntheticChannel(id) {
  const meta = CHANNELS[id];
  return { id, tool: meta.tool, label: meta.label, score: 100, why: [], how: meta.how };
}

function recipeKeys(target, window, tokens) {
  const keys = [];
  if (window?.class !== undefined) keys.push(window.class);
  if (tokens?.aumid !== undefined) keys.push(tokens.aumid);
  if (tokens?.stem !== undefined) keys.push(tokens.stem);
  if (tokens?.text !== undefined) keys.push(tokens.text);
  return keys;
}

/** 给每个候选补上「自己填的参数」与通道备注，模型照抄时要看得懂缺什么 */
function hookup(entry, tokens) {
  const meta = CHANNELS[entry.id];
  const how = { tool: entry.how?.tool ?? meta.tool, args: { ...(entry.how?.args ?? meta.how.args) } };
  if (entry.id === 'launcher-pixel' && tokens?.aumid !== undefined) how.args.aumid = tokens.aumid;
  if (entry.id === 'cdp' && tokens?.url !== undefined) how.args.url = tokens.url;
  return {
    id: entry.id,
    label: entry.label,
    tool: entry.tool,
    score: Math.round(entry.score),
    blocked: entry.blocked,
    why: entry.why,
    how,
    note: meta.note,
    traps: entry.traps,
    history: entry.history,
  };
}

/** 记录配方：模型按建议跑通之后调这个，下次同一应用直接命中 */
export async function routeRecord(options, params = {}) {
  const channel = typeof params.channel === 'string' ? params.channel : '';
  if (CHANNELS[channel] === undefined) {
    const error = new Error(`未知通道：${channel || '(空)'}，可选 ${Object.keys(CHANNELS).join('/')}`);
    error.code = 'route_channel_invalid';
    throw error;
  }
  const target = typeof params.target === 'string' ? params.target : '';
  if (target === '') {
    const error = new Error('记录配方需要 target（应用名、exe、aumid 或窗口类名）');
    error.code = 'route_target_required';
    throw error;
  }
  const keys = [target, normalizeTarget(target).stem].filter((key) => key !== undefined && key !== '');
  const previous = await readRecipe(options, keys);
  const recipe = {
    app: previous?.app ?? params.app ?? target,
    target,
    channel,
    how: params.how ?? previous?.how,
    traps: Array.isArray(params.traps) ? params.traps : previous?.traps,
    hits: (previous?.hits ?? 0) + 1,
    fails: previous?.fails ?? 0,
    updatedAt: new Date().toISOString(),
  };
  const file = await writeRecipe(options, target, recipe);
  return { recorded: true, file, recipe };
}