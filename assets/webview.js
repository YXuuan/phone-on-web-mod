// webview.js — 镜像模式浏览器（静态界面 + 几何定位）
// 显示沿用手机投屏；CDP 常驻一条轻量会话用于：键盘转发、剪贴板同步、下载同步。
// 依赖 window.__pe（PhoneClient，由 index.js 暴露）

import { WebSocket, Cdp, listTargets, wsPathOf } from "./cdp-core.js";
import { createCompatMirror } from "./compat.js";
import { createFilePusher } from "./filepush.js";
import { ensureAdbKey, adbKeyStatus, resetAdbKey } from "./adbkey.js";

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";

// ---------- 可配置项（存在 chrome.storage.local，设置页可改） ----------
const DEFAULT_CFG = {
  dirs: "/sdcard/Download\n/sdcard/MiShare\n/sdcard/Pictures",
  clipboard: true,
  downloads: true,
  maxMB: 20,
  days: 2,
  scanSec: 4,
  browser: "auto",
  landscape: true,
  immersive: true,
  desktop: true,
  zoom: 50,
  compat: "auto",
  dir: "left", // 页面排布方向：left 居左（默认）/ right 居右（各窗格反向）
  imeOn: true, // 默认把手机切到 ADBKeyboard 并一直保持（设置项与工具条开关共用这一份状态）
};

const state = {
  open: false,
  target: false, // 用户想要的状态（开关串行排队时用它切换）
  busy: false,
  lastUrl: "",
  landscape: false,
  desktop: true,
  zoom: 0.5,
  fmWatch: 0,
  watchTimer: 0,
  clipTimer: 0,
  dlTimer: 0,
  lastUA: "",
  desktopApplied: new Set(),
  seen: new Set(),
  service: null,
  live: null,
  livePending: null,
  clipLast: "",
  clipPause: "",
  clipSkip: 0,
  clipBusy: false,
  clipWriteWarned: false,
  shellClipDead: false,
  pcLast: "", // 上次从电脑推给手机的那段（防止两边来回互推）
  shellClip: "", // 镜像模式里实测能用的读剪贴板命令（或 ADBCLIP）
  shellClipSet: 0, // 0 未探测 / 1 能写 / -1 写不了
  clipEmptyN: 0, // 连续读到空的轮数：用来发现"静默返回空串"的 ROM
  adbClipWhy: "", // adb-clip 最近一次失败原因（去重用）
  adbClipCrossAt: 0, // 上次拿 adb-clip 交叉验证的时间
  clipSvcWhy: "", // service call 被服务端拒绝的原因（去重用）
  clipWriteWhy: "", // 写剪贴板被 AppOps 拒绝的原因（去重用）
  lockHinted: false, // 锁屏提示只说一次
  dlSeen: new Map(),
  dlKey: "",
  dlSince: 0,
  dlBusy: false,
  dlSkip: 0,
  dlFail: 0,
  dlRounds: 0,
  dlPending: new Map(),
  dlSeeded: false,
  // 自己刚推进手机的路径 → { size, at }：下载监听必须跳过它们，
  // 否则"粘贴文件到手机"会被当成"手机新下载的文件"再取回电脑，来回翻倍。
  pushed: new Map(),
  bg: false,
  linkDown: false, // USB 已拔出：手机侧操作一律不再执行
  downDev: null, // 断开时的设备句柄，用来认出"重新插上的是另一次连接"
  cfg: { ...DEFAULT_CFG },
  svcAt: 0,
  pullingPath: "",
  busyAt: 0,
  rotPrev: null,
  immersivePrev: null,
  imePrev: null,
  compatSdk: 0,
  compatBusy: false,
  browserPkg: "", // 本次实际使用的手机浏览器包名（全屏策略 / 关闭时用）
  browserPref: "", // 上一次应用过的偏好，用来判断设置是否变了
  fmPath: "", // 文件管理器最近打开的目录（拖入/粘贴文件时用作目标）
};

// ---------- 诊断（发布版默认关闭；需要时在控制台执行 localStorage.wvbDebug="1" 后刷新）----------
const DEBUG = (() => {
  try {
    return localStorage.getItem("wvbDebug") === "1";
  } catch (e) {
    return false;
  }
})();

function probe(msg) {
  if (!DEBUG) return;
  try {
    fetch("http://127.0.0.1:8799/log?m=" + encodeURIComponent(String(msg)), { mode: "no-cors" }).catch(function () {});
  } catch (e) {}
}
window.addEventListener("unhandledrejection", (e) => probe("JS_REJECT " + String((e.reason && e.reason.message) || e.reason)));
window.addEventListener("error", (e) => probe("JS_ERROR " + (e && e.message)));
probe("panel-init debug=" + DEBUG);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const byId = (id) => document.getElementById(id);

// ---------- 手机侧命令 ----------
// ms 可选：只有"绝不能让界面一直等"的调用才传（切换浏览器模式的那几条）。
// 不传就保持原语义 —— 一直等到流结束（拉文件、base64 这类本来就慢的不能被砍）。
async function shell(cmd, ms) {
  const pe = window.__pe;
  if (state.linkDown) throw new Error("手机已断开");
  if (!pe || !pe.device) throw new Error("手机未连接");
  const run = (async () => {
    try {
      return String(await pe.device.createSocketAndWait("shell:" + cmd));
    } catch (e1) {
      return String(await pe.device.subprocess.spawnAndWaitLegacy(["sh", "-c", cmd]));
    }
  })();
  if (!ms) return run;
  return withTimeout(run, ms, "手机命令");
}

async function adbDuplex(service) {
  const pe = window.__pe;
  if (!pe || !pe.device) throw new Error("手机未连接");
  const sock = await pe.device.createSocket(service);
  const reader = sock.readable.getReader();
  const writer = sock.writable.getWriter();
  let done = false;
  return {
    async read() {
      if (done) return new Uint8Array(0);
      const { value, done: d } = await reader.read();
      if (d) {
        done = true;
        return new Uint8Array(0);
      }
      return value || new Uint8Array(0);
    },
    async write(bytes) {
      await writer.write(bytes);
    },
    close() {
      done = true;
      try {
        reader.cancel();
      } catch {}
      try {
        writer.close();
      } catch {}
      try {
        sock.close && sock.close();
      } catch {}
    },
  };
}

async function scanDevtools() {
  try {
    const text = await shell("cat /proc/net/unix");
    const names = new Set();
    for (const m of text.matchAll(/[A-Za-z0-9_.]*devtools_remote[A-Za-z0-9_]*/g)) names.add(m[0]);
    return [...names];
  } catch (e) {
    probe("scan fail " + (e && e.message));
    return [];
  }
}

// 手机浏览器：Edge 与 Chrome 并列支持（都是 Chromium，能连 CDP）
const EDGE_PKGS = ["com.microsoft.emmx", "com.microsoft.emmx.beta", "com.microsoft.emmx.canary", "com.microsoft.emmx.dev"];
const CHROME_PKGS = ["com.android.chrome", "com.chrome.beta", "com.chrome.dev", "com.chrome.canary"];
const BROWSER_PKGS = [...EDGE_PKGS, ...CHROME_PKGS];
const PRIMARY_PKGS = ["com.microsoft.emmx", "com.android.chrome"];

// 按设置排优先级：auto 就是 Edge→Chrome，指定了就把它排前面
function browserCandidates() {
  const pref = state.cfg.browser || "auto";
  if (pref === "chrome") return [...CHROME_PKGS, ...EDGE_PKGS];
  return [...BROWSER_PKGS];
}

// 谁在跑：先看两个主包，再看 beta/dev 通道
async function detectBrowserPkg(pkgs) {
  // 按调用方给的优先级查（已按设置排好），主包兜底
  const order = [...(pkgs && pkgs.length ? pkgs : BROWSER_PKGS), ...PRIMARY_PKGS];
  const seen = new Set();
  for (const pkg of order) {
    if (seen.has(pkg)) continue;
    seen.add(pkg);
    try {
      const out = String(await shell(`pidof ${pkg}`)).trim();
      if (/^\d+/.test(out)) return pkg;
    } catch (e) {}
  }
  return "";
}

// 只找手机上"已经存在"的调试端口：镜像模式的后台轮询走这里，
// 绝不去拉起手机浏览器（否则一进扩展手机就自己弹出浏览器）。
async function findService() {
  if (state.service) return state.service;
  if (Date.now() - state.svcAt < 2500) return null; // 刚扫过，别反复扫
  state.svcAt = Date.now();
  const names = await scanDevtools();
  if (!names.length) return null;
  const pick = names.find((n) => n === "chrome_devtools_remote") || names.find((n) => /devtools_remote/.test(n)) || names[0];
  state.service = "localabstract:" + pick;
  probe("service " + names[0]);
  return state.service;
}

// 只有进入浏览器模式才允许拉起手机浏览器
async function launchService() {
  const found = await findService();
  if (found) {
    // 端口是现成的：看看是哪个浏览器在跑，全屏策略要用它的包名
    state.browserPkg = (await detectBrowserPkg(browserCandidates())) || state.browserPkg || "";
    probe("browser in use " + (state.browserPkg || "?"))
    return found;
  }
  state.svcAt = 0;
  let launched = "";
  for (const pkg of browserCandidates()) {
    const out = await shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`).catch((e) => "ERR " + (e && e.message));
    if (!/No activities found|aborted|ERR/i.test(out)) {
      launched = pkg;
      probe("launched " + pkg);
      break;
    }
  }
  let names = [];
  for (let i = 0; i < 10 && !names.length; i++) {
    await sleep(600);
    names = await scanDevtools();
  }
  probe("discovered: " + (names.length ? names.join(",") : "(none)"));
  if (!names.length) return null;
  state.service = "localabstract:" + names[0];
  state.browserPkg = launched || (await detectBrowserPkg(browserCandidates())) || "";
  probe("browser in use " + (state.browserPkg || "?"));
  return state.service;
}

// ---------- UA / 缩放 ----------
async function readUA(cdp) {
  try {
    const r = await cdp.send("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true });
    state.lastUA = (r.result && r.result.value) || "";
  } catch (e) {}
  return state.lastUA;
}

const isDesktopUA = (ua) => /Windows NT|Macintosh|X11/.test(ua || "");

async function applyEmulation(cdp) {
  try {
    await cdp.send("Emulation.setUserAgentOverride", {
      userAgent: state.desktop ? DESKTOP_UA : MOBILE_UA,
      acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
      platform: state.desktop ? "Win32" : "Linux armv8l",
    });
  } catch (e) {
    probe("ua fail " + (e && e.message));
  }
  try {
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: state.zoom });
  } catch (e) {
    probe("zoom fail " + (e && e.message));
  }
}

// ---------- 一次性会话：按需连一次就断 ----------
async function withVisibleTab(fn) {
  const service = await findService();
  if (!service) throw new Error("手机上还没打开浏览器（进入浏览器模式后会自动打开）");
  let targets;
  try {
    targets = await listTargets(() => adbDuplex(service));
  } catch (e) {
    state.service = null;
    state.svcAt = 0;
    const again = await findService();
    if (!again) throw e;
    targets = await listTargets(() => adbDuplex(again));
  }
  const pages = targets.filter((t) => t.type === "page" && /^https?:|^about:|^data:|^file:/.test(t.url || ""));
  if (!pages.length) throw new Error("没有可用的页面目标");
  pages.sort((a, b) => (b.url === state.lastUrl ? 1 : 0) - (a.url === state.lastUrl ? 1 : 0));

  for (const page of pages.slice(0, 8)) {
    let ws = null;
    try {
      ws = await WebSocket.connect(await adbDuplex(service), wsPathOf(page));
      const cdp = new Cdp(ws);
      const v = await cdp.send("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true });
      if (v && v.result && v.result.value === "visible") {
        state.lastUrl = page.url || "";
        await readUA(cdp);
        await applyEmulation(cdp);
        probe("visible tab " + page.id + " " + (page.url || "").slice(0, 50));
        return await fn(cdp, page);
      }
    } catch (e) {
      probe("probe tab fail " + (e && e.message));
    } finally {
      try {
        ws && ws.close();
      } catch {}
    }
  }
  const page = pages[0];
  const ws = await WebSocket.connect(await adbDuplex(service), wsPathOf(page));
  try {
    state.lastUrl = page.url || "";
    const cdp = new Cdp(ws);
    await readUA(cdp);
    await applyEmulation(cdp);
    return await fn(cdp, page);
  } finally {
    try {
      ws.close();
    } catch {}
  }
}

// ---------- 常驻会话：键盘、剪贴板这类高频动作走它 ----------
function dropLive() {
  if (state.live) {
    try {
      state.live.ws && state.live.ws.close();
    } catch {}
    state.live = null;
  }
}

async function liveCdp() {
  if (state.live && state.live.cdp && state.live.ws && !state.live.ws.closed) return state.live.cdp;
  if (state.livePending) return state.livePending;
  state.livePending = openLive().finally(() => {
    state.livePending = null;
  });
  return state.livePending;
}

async function openLive() {
  const service = await findService();
  if (!service) throw new Error("手机上还没打开浏览器");
  const targets = await listTargets(() => adbDuplex(service));
  const pages = targets.filter((t) => t.type === "page" && /^https?:|^about:|^data:|^file:/.test(t.url || ""));
  for (const page of pages.slice(0, 8)) {
    let ws = null;
    try {
      ws = await WebSocket.connect(await adbDuplex(service), wsPathOf(page));
      const cdp = new Cdp(ws);
      const v = await cdp.send("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true });
      if (!v || !v.result || v.result.value !== "visible") {
        ws.close();
        continue;
      }
      cdp.onClose(() => {
        if (state.live && state.live.ws === ws) state.live = null;
      });
      state.live = { cdp, ws, pageId: page.id, url: page.url || "" };
      state.lastUrl = page.url || "";
      // 剪贴板读权限：先按页面 origin 授权，不行再不指定 origin 授权
      const perms = ["clipboardReadWrite", "clipboardSanitizedWrite"];
      let origin = "";
      try {
        origin = new URL(page.url || "").origin;
      } catch (e) {}
      if (origin && origin !== "null") {
        await cdp.send("Browser.grantPermissions", { permissions: perms, origin }).catch(() => {});
      }
      await cdp.send("Browser.grantPermissions", { permissions: perms }).catch(() => {});
      // 让页面认为自己处于焦点（手机切到别的 App 时也能读剪贴板）
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
      probe("live session " + page.id);
      return cdp;
    } catch (e) {
      try {
        ws && ws.close();
      } catch {}
    }
  }
  throw new Error("没有可见的网页");
}

// ---------- 文本注入：先判断是不是纯 ASCII ----------
// scrcpy 1.24 的文本注入走 KeyCharacterMap，只能映射 ASCII；
// 中文/emoji 只有 CDP 的 Input.insertText 或 ADBKeyboard 广播能送进去。
const isAscii = (s) => /^[\t\n\r\x20-\x7E]*$/.test(s);

// ---------- ADBKeyboard：镜像模式下中文/emoji 的唯一通道 ----------
// 三条硬约束（决定了这里的检测方式）：
//  ① 必须是「当前输入法」：那串广播最终走 InputConnection.commitText，
//     只装不切（甚至只 enable 不 set）都不会有输入连接，文字无处可去；
//  ② Android 16（API 36）上 v2.4-dev 收不到广播：它的接收器注册在
//     onCreateInputView 里且没带 RECEIVER_EXPORTED，shell（另一个 UID）
//     发的广播直接被拦掉；v2.5-dev 才把它挪到 onCreate + RECEIVER_EXPORTED；
//  ③ 参数只能走 base64：O/P 之后 am 不再可靠地传 UTF-8 文本。
const IME_ID = "com.android.adbkeyboard/.AdbIME";
const IME_PKG = "com.android.adbkeyboard";

// {installed,def,active,version,sdk,broken}
let imeInfo = null;
// 通道能力的指纹：变了才去刷新操作栏，避免每次探测都动 DOM
let imeSig = "";
// 切到 ADBKeyboard 之前用户用的那个输入法（非空表示"是我们换的"，关开关时还回去）
let imeFrom = "";
// 当前是否已经把它设为「当前输入法」（广播/组合键都依赖这个）
let imeReady = false;
// 切换动作串行化：连点开关不会并发执行 ime set
let imeBusy = false;
// 上次真正跑 probeIme() 的时间：探测结果是"慢变量"（装没装、版本、当前输入法），
// 没必要每敲一个键都去手机上问一遍。输入热路径统一走 imeInfoFresh()。
let imeProbeAt = 0;
const IME_PROBE_TTL = 30000;
// 上次确认"手机上有输入框在等输入"的时间（毫秒）。上一次广播刚成功过就说明输入连接
// 还在，2.5s 内不再花一次 shell 往返去 dumpsys input_method。
let fieldOkAt = 0;
const FIELD_TTL = 2500;

// 一次 shell 往返拿全：装没装、默认输入法、真正在用的输入法、版本、SDK
async function probeIme() {
  let raw = "";
  try {
    raw = await shell(
      "echo @pkg; pm list packages " + IME_PKG +
      "; echo @def; settings get secure default_input_method" +
      "; echo @cur; dumpsys input_method | grep -m1 mCurMethodId" +
      "; echo @ver; dumpsys package " + IME_PKG + " | grep -m1 versionName" +
      "; echo @sdk; getprop ro.build.version.sdk"
    );
  } catch (e) {
    imeProbeAt = Date.now();
    imeAt = 0; // 允许下一拍立刻重试（这一拍多半是设备还没就绪）
    imeInfo = { installed: false, def: "", active: false, version: "", sdk: 0, broken: false, probeFailed: true };
    probe("ime probe fail " + (e && e.message));
    return imeInfo;
  }
  const seg = (tag, next) => {
    const i = raw.indexOf("@" + tag);
    if (i < 0) return "";
    const from = raw.indexOf("\n", i);
    if (from < 0) return "";
    const to = next ? raw.indexOf("@" + next, from) : -1;
    return raw.slice(from + 1, to < 0 ? raw.length : to).trim();
  };
  const isOurs = (s) => /com\.android\.adbkeyboard/i.test(s || "");
  const pkg = seg("pkg", "def");
  const def = seg("def", "cur");
  const cur = seg("cur", "ver");
  const version = seg("ver", "sdk").replace(/^versionName=/, "").trim();
  const sdk = parseInt(seg("sdk", ""), 10) || 0;
  const vnum = parseFloat((version.match(/\d+(\.\d+)?/) || [0])[0]) || 0;
  imeInfo = {
    installed: isOurs(pkg) || isOurs(version),
    def: def === "null" ? "" : def,
    // dumpsys 才是真正在用的那个；查不到时退回默认输入法
    active: isOurs(cur) || isOurs(def),
    version,
    sdk,
    // 2.4 及更早的版本在 API 36 上收不到广播
    broken: sdk >= 36 && vnum > 0 && vnum < 2.5,
    probeFailed: false,
  };
  probe(`ime installed=${imeInfo.installed} active=${imeInfo.active} ver=${version} sdk=${sdk} broken=${imeInfo.broken}`);
  imeProbeAt = Date.now();
  imeReady = !!imeInfo.active;
  // 通道能力变了（刚装/刚升级键盘、开关变了）：操作栏要立刻跟上
  const sig = `${imeInfo.installed}|${imeInfo.broken}|${imeInfo.active}|${state.cfg.imeOn ? 1 : 0}|${imeReady ? 1 : 0}`;
  if (sig !== imeSig) {
    imeSig = sig;
    try {
      syncChrome();
    } catch (e) {}
  }
  return imeInfo;
}

// 输入热路径专用：TTL 内直接返回上次结果，不再往手机发一串 shell。
// 但"不可用"的结论不能长期作数（可能探测时手机还没就绪 / 用户刚装上键盘）：
// 命中缓存时如果结论是"不能用"，后台最多每 3 秒复查一次，不阻塞这次输入。
let imeRecheckAt = 0;
async function imeInfoFresh(maxAge = IME_PROBE_TTL) {
  if (imeInfo && Date.now() - imeProbeAt < maxAge) {
    if (!imeUsable() && Date.now() - imeRecheckAt > 3000) {
      imeRecheckAt = Date.now();
      probeIme().catch(() => {});
    }
    return imeInfo;
  }
  return probeIme();
}

// 输入连接是否还在等输入。上一次广播成功后 2.5s 内直接认为"在"：
// 连续打字时每个字都要一次 dumpsys 是纯浪费（而且 dumpsys input_method 也不便宜）。
async function imeFieldReady() {
  if (Date.now() - fieldOkAt < FIELD_TTL) return true;
  const ok = await imeHasField();
  if (ok) fieldOkAt = Date.now();
  return ok;
}

// 键盘能不能用（装了、且不是 A16 上那个收不到广播的旧版）
function imeUsable() {
  const i = imeInfo;
  return !!(i && i.installed && !i.broken);
}

// 现在是否应该让手机一直用 ADBKeyboard：开关开着 + 键盘可用
function imeOn() {
  return !!state.cfg.imeOn && imeUsable();
}

// 能不能往手机里送文字：浏览器模式有 CDP 兜底；镜像模式只有 ADBKeyboard
function zhInputReady() {
  if (state.open) return true;
  return imeOn();
}

// 定时确认一次（用户可能在手机上换了输入法 / 升级了键盘），两种模式都探：
// 工具条上的开关要靠它判断"装了没、是不是 A16 上收不到广播的旧版"。
let imeAt = 0;
let imeProbeBusy = false;
async function refreshImeGate() {
  if (imeProbeBusy || imeBusy || !deviceReady()) return;
  if (Date.now() - imeAt < 30000) return;
  imeAt = Date.now();
  imeProbeBusy = true;
  try {
    await probeIme();
    // 上次因为"问不到"没切成功：这次探到了就补一次（否则开关亮着、输入法却没换）
    if (state.cfg.imeOn && !imeReady && imeUsable() && !imeTurnP) applyImeMode("retry").catch(() => {});
  } catch (e) {
    imeInfo = imeInfo || { installed: false, def: "", active: false, version: "", sdk: 0, broken: false };
  } finally {
    imeProbeBusy = false;
    try {
      syncChrome();
    } catch (e) {}
  }
}

function b64utf8(text) {
  const bytes = new TextEncoder().encode(String(text));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function inputTextByShell(text) {
  await shell(`input text '${String(text).replace(/'/g, "'\\''")}'`);
}

// 按码点切块：单条广播别太长，emoji/代理对也不会被切断
function chunkText(text, max) {
  const out = [];
  let cur = "";
  for (const ch of String(text)) {
    if (cur && cur.length + ch.length > max) {
      out.push(cur);
      cur = "";
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

// 有没有输入框在等输入：mServedInputConnection=null 时 commitText 无处可去
async function imeHasField() {
  try {
    const out = String(await shell("dumpsys input_method | grep -m1 mServedInputConnection")).trim();
    if (!out) return true; // ROM 不输出这一行：不拦，交给广播结果
    return !/mServedInputConnection\s*=\s*null/i.test(out);
  } catch (e) {
    return true;
  }
}

// 一条文本：B64 为主，CHARS（码点数组）与纯文本各兜一次
async function imeBroadcast(part) {
  try {
    const out = await shell(`am broadcast -a ADB_INPUT_B64 --es msg ${b64utf8(part)}`);
    if (/Broadcast completed/i.test(out)) return true;
  } catch (e) {
    probe("ime b64 fail " + (e && e.message));
  }
  try {
    const cps = [...part].map((c) => c.codePointAt(0)).join(",");
    const out = await shell(`am broadcast -a ADB_INPUT_CHARS --eia chars ${cps}`);
    if (/Broadcast completed/i.test(out)) return true;
  } catch (e) {
    probe("ime chars fail " + (e && e.message));
  }
  try {
    const quoted = String(part).replace(/'/g, "'\\''");
    const out = await shell(`am broadcast -a ADB_INPUT_TEXT --es msg '${quoted}'`);
    return /Broadcast completed/i.test(out);
  } catch (e) {
    probe("ime text fail " + (e && e.message));
    return false;
  }
}

// 把手机切到 ADBKeyboard 并一直保持（开关开着时的常态）。
// 只记一次"用户原来那个输入法"，关开关时原样还回去；用户本来就把它当默认输入法时不用记。
// 并发调用要排队等这一次的结果：直接返回 imeReady 会把"正在进行"误判成"失败"，
// 上层（applyImeMode）就会把用户的开关关掉。
let imeTurnP = null;
async function imeTurnOn() {
  if (!deviceReady()) return false;
  if (imeTurnP) {
    try {
      await imeTurnP;
    } catch (e) {}
    return imeReady;
  }
  imeTurnP = imeTurnOnOnce();
  try {
    return await imeTurnP;
  } finally {
    imeTurnP = null;
  }
}

async function imeTurnOnOnce() {
  imeBusy = true;
  try {
    // 每次都要新结果：上次的 active 可能已经被"关开关"改掉了，用旧值会跳过 ime set
    const info = await imeInfoFresh(0);
    if (!info.installed) {
      say("手机上没装 ADBKeyboard：装 v2.5-dev 后才能用它输入", "err");
      return false;
    }
    if (info.broken) {
      say(`ADBKeyboard ${info.version} 在 Android ${info.sdk} 上收不到广播：请换 v2.5-dev`, "err");
      return false;
    }
    if (!imeFrom && info.def && !/com\.android\.adbkeyboard/i.test(info.def)) imeFrom = info.def;
    if (!info.active) {
      await shell(`ime enable ${IME_ID}`);
      await shell(`ime set ${IME_ID}`);
      await sleep(180);
    }
    const now = await imeInfoFresh(0);
    imeReady = !!now.active;
    fieldOkAt = 0; // 换了输入法，输入连接是新的，需要重新确认
    if (!imeReady) say("切换输入法失败：请在手机「设置 → 输入法」里启用 ADBKeyboard", "err");
    probe("ime turn on " + (imeReady ? "ok" : "fail"));
    return imeReady;
  } catch (e) {
    probe("ime turn on fail " + (e && e.message));
    return false;
  } finally {
    imeBusy = false;
    try {
      syncChrome();
    } catch (e) {}
  }
}

// 关开关：把我们换上去的输入法还回去（用户自己设的 ADBKeyboard 则不动）
async function imeTurnOff() {
  const back = imeFrom;
  imeFrom = "";
  const was = imeReady;
  imeReady = false;
  fieldOkAt = 0; // 输入法换了，之前的"有输入框"结论作废
  if (!was && !back) return;
  if (!back) {
    probe("ime off (nothing to restore)");
    return;
  }
  try {
    await shell(`ime set ${back}`);
    probe("ime turn off -> " + back);
  } catch (e) {
    probe("ime turn off fail " + (e && e.message));
  }
}

// 开关变化、连上手机、改设置都走这里：按 cfg.imeOn 决定切过去还是还回去
async function applyImeMode(reason) {
  if (!deviceReady()) return;
  // 连接/切开关这一刻必须用"新"结果：缓存里可能是上一次"没装 / 没切好"的结论，
  // 拿它做决定会把用户开着的开关直接关掉（设备刚连上时探针也常常来得太早）。
  await imeInfoFresh(0).catch(() => {});
  if (imeInfo && imeInfo.probeFailed) {
    // "问不到"不等于"没装"：刚连上/正在重连时 dumpsys 常常还没就绪。
    // 这时候把开关关掉是最烦人的那种 bug，交给下一拍重试。
    probe("ime probe failed, keep switch (" + reason + ")");
    return;
  }
  if (state.cfg.imeOn) {
    if (!imeUsable()) {
      // 装了旧版 / 没装：开关回到关，并把原因说清楚
      state.cfg.imeOn = false;
      persistCfg();
      const i = imeInfo;
      say(
        i && i.broken
          ? `ADBKeyboard ${i.version} 在 Android ${i.sdk} 上收不到广播：请换 v2.5-dev`
          : "手机上没装 ADBKeyboard：装好后再打开「ADB 键盘」开关",
        "err"
      );
    } else {
      const ok = await imeTurnOn();
      if (!ok) {
        state.cfg.imeOn = false;
        persistCfg();
      }
    }
  } else {
    await imeTurnOff();
  }
  probe("ime mode " + (state.cfg.imeOn ? "on" : "off") + " (" + reason + ")");
  try {
    syncChrome();
  } catch (e) {}
}

// 返回 {ok, why}：why 是给用户看的一句话，直接进状态行
// 注意：这里一个字符都不该多做一次"探测"。每敲一个字母就跑 probeIme（5 条 shell 命令，
// 其中 dumpsys package 在手机上要几十毫秒）+ imeHasField（又一条）是输入卡顿的主因。
async function sendTextViaIme(text) {
  const info = await imeInfoFresh();
  if (!info.installed) {
    return { ok: false, why: "手机上没装 ADBKeyboard：装 v2.5-dev 后才能把中文送进原生 App" };
  }
  if (info.broken) {
    return {
      ok: false,
      why: `ADBKeyboard ${info.version} 在 Android ${info.sdk} 上收不到广播：请换 v2.5-dev（A16 修复版）`,
    };
  }
  if (!info.active) {
    if (!imeOn()) {
      return { ok: false, why: "中文需要 ADBKeyboard：打开工具条上的「ADB 键盘」开关" };
    }
    if (!(await imeTurnOn())) {
      return { ok: false, why: "切换输入法失败：请在手机「设置 → 输入法」里启用 ADBKeyboard" };
    }
  }
  // 有输入框在等输入时文本才有地方落；没有就提前给出可操作的提示。
  // 这条同样不能每字都问：上一次刚成功过就说明输入连接还在（见 imeFieldReady）。
  if (!(await imeFieldReady())) {
    return { ok: false, why: "手机上还没有输入框获得焦点：先点一下要输入的框" };
  }
  for (const part of chunkText(text, 200)) {
    if (!(await imeBroadcast(part))) {
      fieldOkAt = 0; // 广播没成功，下次重新确认输入连接
      return { ok: false, why: "广播没送达手机输入法（检查 ADBKeyboard 是否被系统停用）" };
    }
    fieldOkAt = Date.now();
  }
  return { ok: true };
}

// ---------- 文字注入的通道选择 ----------
// 延迟差距是数量级的，别随便调换顺序：
//   ① 投屏控制流 injectText：长连接上写一帧就完事，**零 adb 往返**（约 1–3ms）
//   ② ADBKeyboard 广播：am broadcast 要等广播结果，一次 60–150ms；中文唯一可选
//   ③ CDP Input.insertText：一次 CDP 往返，10–30ms（仅浏览器模式）
//   ④ input text：起一个 shell，ASCII 专用，最慢的兜底
// 以前英文/数字也走 ②，每个字符还要额外跑 probeIme + dumpsys 两条 shell，
// 于是"打一个字母等半秒"。现在 ASCII 直接走 ①。
async function typeByControl(text) {
  const c = window.__pe && window.__pe.client;
  if (!c || typeof c.injectText !== "function") return false;
  try {
    await c.injectText(text);
    return true;
  } catch (e) {
    probe("injectText fail " + (e && e.message));
    return false;
  }
}

// 页面级文字注入（只有浏览器模式能用：CDP 打到的是"我们连上的那个标签页"，
// 镜像模式下手机上可能还挂着一个看不见的浏览器，文字会落进那个页面）
async function sendTextByPage(text) {
  if (!state.open) return false;
  try {
    const cdp = await liveCdp();
    await cdp.send("Input.insertText", { text });
    return true;
  } catch (e) {
    dropLive();
    probe("insertText cdp fail " + (e && e.message));
    return false;
  }
}

// 设备级文字注入兜底：scrcpy 的 injectText 打给手机当前焦点，兼容投屏用 input text。
// 两种模式都安全，但只认 ASCII。
async function sendTextByMirror(text) {
  if (!isAscii(text)) return false;
  if (await typeByControl(text)) return true;
  try {
    await inputTextByShell(text);
    return true;
  } catch (e) {
    probe("input text fail " + (e && e.message));
    return false;
  }
}

async function sendText(text) {
  if (!text) return false;
  // 0) 纯 ASCII（英文、数字、常见符号）：投屏控制流直写，不碰 adb、不碰广播。
  //    只在 ADBKeyboard 确实是当前输入法时走这条路：这时按键会原样穿过去，
  //    不会喂给别的输入法去组词（中文输入法开着时，字母会被当成拼音吃掉）。
  //    这条通道很快但没有回执，所以每 8 秒最多补一次"手机上有没有输入框"的确认，
  //    免得在完全没有落点的时候还在闷头打字、状态行却一句话都不说。
  if (isAscii(text) && imeReady) {
    if (Date.now() - fieldOkAt > 8000 && !(await imeFieldReady())) {
      say("手机上还没有输入框获得焦点：先点一下要输入的框", "err");
    }
    if (await typeByControl(text)) {
      fieldOkAt = Date.now();
      // 单字符是打字场景（每字一条），多字符是粘贴/整段上屏；只在多字符时报状态，
      // 免得每敲一个字母都去改一次状态行 DOM。
      if (text.length > 1) say("已输入 " + text.length + " 字（真按键）", "ok");
      return true;
    }
  }
  if (!imeInfo) await imeInfoFresh().catch(() => {});
  // 1) 开关开着：中文/emoji 走 ADBKeyboard（ASCII 已经在上面的快路径里发掉了）
  if (imeOn() || (imeReady && imeInfo && imeInfo.active)) {
    const r = await sendTextViaIme(text);
    if (r.ok) {
      say("已输入 " + text.length + " 字（ADB 键盘）", "ok");
      return true;
    }
    if (state.cfg.imeOn) {
      // 开关开着却送不进去：原因照实说，但纯 ASCII 还有页面/镜像通道兜底 ——
      // 输入框常驻焦点之后所有按键都从这里过，不能让"键盘没就绪"把英文也一起打死。
      if (isAscii(text) && ((await sendTextByPage(text)) || (await sendTextByMirror(text)))) {
        say(r.why + "；已改用" + (state.open ? "页面" : "镜像") + "通道输入", "warn");
        return true;
      }
      say(r.why, "err");
      return false;
    }
    probe("ime send fail, fallback " + r.why);
  }
  // 1) 浏览器模式：页面注入，任意 Unicode 都能进
  if (await sendTextByPage(text)) {
    say("已输入 " + text.length + " 字", "ok");
    return true;
  }
  // 2) 镜像通道：
  if (await sendTextByMirror(text)) {
    say("已输入 " + text.length + " 字（镜像通道）", "ok");
    return true;
  }
  // 3) 开关刚被关掉、或键盘状态未知：中文仍然试一次广播
  if (!isAscii(text)) {
    const r = await sendTextViaIme(text);
    if (r.ok) {
      say("已输入 " + text.length + " 字（ADB 输入法）", "ok");
      return true;
    }
    say(r.why, "err");
    return false;
  }
  say("输入失败：手机上还没有能接收输入的输入框（先在手机上点一下输入框）", "err");
  return false;
}

const KEYMAP = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  Delete: { code: "Delete", vk: 46 },
};

// 对应的 Android KeyEvent 编号（镜像模式没有 CDP 时用）。
// Android 没有 ESC 键，按原版键盘桥的做法把 Escape 映射成"返回"。
const KEYCODE = {
  Enter: 66,
  Backspace: 67,
  Tab: 61,
  Escape: 4,
  ArrowLeft: 21,
  ArrowRight: 22,
  ArrowUp: 19,
  ArrowDown: 20,
  Delete: 112,
  Back: 4,
  Home: 3,
};

const sendKeyViaIme = async (code) => {
  try {
    const out = await shell(`am broadcast -a ADB_INPUT_CODE --ei code ${code}`);
    return /Broadcast completed/i.test(out);
  } catch (e) {
    probe("key ime fail " + (e && e.message));
    return false;
  }
};

// HOME 有一条不依赖输入注入的走法：把桌面的 MAIN/HOME Activity 直接拉到前台。
// MIUI 没开「USB 调试（安全设置）」时会静默丢弃 input keyevent，am start 不受影响。
async function homeByAm() {
  try {
    const out = String(await shell("am start -a android.intent.action.MAIN -c android.intent.category.HOME"));
    if (/Error|Exception|Permission Denial|not found/i.test(out)) {
      probe("home am fail " + out.trim().slice(0, 120));
      return false;
    }
    probe("home by am");
    return true;
  } catch (e) {
    probe("home am fail " + (e && e.message));
    return false;
  }
}

// ---------- 按键：一条候选链，两种模式共用 ----------
// 以前按键通道是按模式写死的（浏览器模式只走 CDP，镜像模式只走 scrcpy），于是同一个
// Backspace 在两种模式下并不等价：CDP 的按键只打到"我们连上的那个标签页"，而手机上
// 真正有焦点的可能是另一个标签页 / 另一个窗口，字就删不掉；文字却是走 ADBKeyboard
// 直接进"当前输入框"的 —— 于是出现"中文能打、退格删不掉"。
// 现在统一成一条按可靠性排序的链，模式只决定先试谁：
//   ① scrcpy 控制流：设备级真按键（等价按实体键盘），手机前台谁有焦点就作用于谁
//   ② ADBKeyboard 编辑键：和文字共用一条 InputConnection，"文字能进 ⇒ 退格能删"
//   ③ 浏览器模式 CDP：页面语义（Enter 要带 text 才会提交表单、Esc 是页面里的 Esc）
//   ④ am start（HOME）/ input keyevent：最后的兜底

// ① 设备级真按键
async function keyByScrcpy(key) {
  const code = KEYCODE[key];
  if (!code) return false;
  const c = window.__pe && window.__pe.client;
  if (!c || typeof c.injectKeyCode !== "function") return false;
  try {
    await c.injectKeyCode({ action: 0, keyCode: code, metaState: 0, repeat: 0 });
    await c.injectKeyCode({ action: 1, keyCode: code, metaState: 0, repeat: 0 });
    return true;
  } catch (e) {
    probe("key inject fail " + (e && e.message));
    return false;
  }
}

// ② ADBKeyboard：编辑键走当前输入框的 InputConnection（小米没开「USB 调试（安全设置）」
//    时 input keyevent 会被静默丢弃，这条更可靠）
async function keyByIme(key) {
  const code = KEYCODE[key];
  if (!code) return false;
  // 系统键（返回 / 主页）不能走 InputConnection：它只把按键交给当前输入框所在的窗口，
  // 到不了 Activity 的按键分发，广播出去也是白发，还会因为"Broadcast completed"
  // 让我们误以为成功、把后面真正生效的通道跳过去。所以这两键只走真按键。
  if (code === KEYCODE.Home || code === KEYCODE.Back) return false;
  if (!(imeReady && imeInfo && imeInfo.active)) return false;
  return await sendKeyViaIme(code);
}

// ③ 页面级（浏览器模式）：需要 CDP 会话
async function keyByCdp(key) {
  const k = KEYMAP[key];
  if (!k) return false;
  const base = { key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  try {
    const cdp = await liveCdp();
    await cdp.send("Input.dispatchKeyEvent", k.text ? { type: "keyDown", text: k.text, ...base } : { type: "rawKeyDown", ...base });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return true;
  } catch (e) {
    dropLive();
    probe("key cdp fail " + (e && e.message));
    return false;
  }
}

// ④ HOME 用 am start 拉起桌面（不依赖输入注入）；其余 input keyevent 兜底
async function keyByShell(key) {
  const code = KEYCODE[key];
  if (!code) return false;
  if (code === KEYCODE.Home && (await homeByAm())) return true;
  try {
    await shell(`input keyevent ${code}`);
    return true;
  } catch (e) {
    probe("key shell fail " + (e && e.message));
    return false;
  }
}

// 手势 / 工具条按钮用：只要设备级通道，不要页面级（否则按键会落进看不见的页面）
async function keyByPhone(key) {
  if (await keyByScrcpy(key)) return true;
  if (await keyByIme(key)) return true;
  if (await keyByShell(key)) return true;
  return false;
}

// 手势 / 快捷按键用：失败给一句提示就够了，不必抛错
async function phoneKey(key) {
  const ok = await keyByPhone(key);
  if (!ok) say("按键没送出去：手机可能已断开", "err");
  return ok;
}

// 统一入口：两种模式同一套顺序，只有"页面语义更重要"的几个键在浏览器模式下先走 CDP。
// 返回是否真的送出去了（输入框用它决定要不要回滚本地内容）。
async function sendKey(key) {
  const k = KEYMAP[key];
  if (!k) return false;
  // 这几个键在浏览器模式里必须按页面语义走：Enter 要带 text 才会提交表单，
  // Esc 在 Android 上是"返回"（会把页面退走），方向键要滚的是页面。
  const pageFirst = state.open && (key === "Enter" || key === "Escape" || key === "Tab" || /^Arrow/.test(key));
  if (pageFirst && (await keyByCdp(key))) return true;
  // 其余键（Backspace / Delete 最典型）：先用设备级真按键，删的就是手机上真正有焦点的框
  if (await keyByScrcpy(key)) return true;
  if (await keyByIme(key)) return true;
  if (state.open && !pageFirst && (await keyByCdp(key))) return true;
  if (await keyByShell(key)) return true;
  say("按键没送出去：检查手机是否已断开，小米还需打开「USB 调试（安全设置）」", "err");
  return false;
}

// 注意：这里以前有个 hidePhoneIme()，在输入框获得焦点时给手机发 ESC（111）收软键盘。
// ESC 在 Android 上等于"返回"，而且会让手机侧正在编辑的输入框丢掉焦点 —— 焦点一丢，
// 后面打的字和退格就都没了落点（表现正是"有焦点时退格删不掉"）。现在不再主动发：
// 手机软键盘由浏览器模式进/出时改的 show_ime_with_hard_keyboard 控制，打字时不动它。

// ---------- 手机侧状态：横竖屏、全屏、软键盘 ----------
async function setLandscape(on) {
  if (state.landscape === on) return;
  try {
    if (on) {
      if (state.rotPrev === null) {
        const acc = String(await shell("settings get system accelerometer_rotation", SWITCH_CMD_MS)).trim();
        const rot = String(await shell("settings get system user_rotation", SWITCH_CMD_MS)).trim();
        state.rotPrev = { acc, rot };
      }
      await shell("settings put system accelerometer_rotation 0", SWITCH_CMD_MS);
      await shell("settings put system user_rotation 1", SWITCH_CMD_MS);
    } else {
      // 无论有没有记录到原值都要恢复：横屏是我们改的，退出时必须还回去
      const prev = state.rotPrev;
      state.rotPrev = null;
      await restoreRotation(prev);
    }
    state.landscape = on;
    probe("landscape=" + on);
  } catch (e) {
    probe("rotate fail " + (e && e.message));
  }
}

// 恢复手机原本的旋转设置：没有记录时回到"跟随系统 + 竖屏"（多数机器的默认值）
async function restoreRotation(prev) {
  const acc = prev && prev.acc && prev.acc !== "null" ? prev.acc : "1";
  const rot = prev && prev.rot && prev.rot !== "null" ? prev.rot : "0";
  try {
    await shell("settings put system user_rotation " + rot, SWITCH_CMD_MS);
  } catch (e) {}
  try {
    await shell("settings put system accelerometer_rotation " + acc, SWITCH_CMD_MS);
  } catch (e) {}
  probe("rotation restored acc=" + acc + " rot=" + rot);
}

async function setImmersive(on) {
  try {
    if (on) {
      if (state.immersivePrev === null) {
        state.immersivePrev = String(await shell("settings get global policy_control", SWITCH_CMD_MS)).trim();
      }
      // 全屏策略必须写实际在用的包名：Edge 与 Chrome 是两个包，写死任何一个另一个都不生效
      const pkg = state.browserPkg || PRIMARY_PKGS.join(":");
      await shell("settings put global policy_control immersive.full=" + pkg, SWITCH_CMD_MS);
      probe("immersive target " + pkg);
    } else if (state.immersivePrev !== null) {
      const prev = state.immersivePrev;
      state.immersivePrev = null;
      if (!prev || prev === "null") await shell("settings delete global policy_control", SWITCH_CMD_MS);
      else await shell("settings put global policy_control " + prev, SWITCH_CMD_MS);
    }
    probe("immersive=" + on);
  } catch (e) {
    probe("immersive fail " + (e && e.message));
  }
}

// 让软键盘不要因为"有硬件键盘"而弹出来（输入法状态栏也就不会顶起页面）
async function setImeSuppress(on) {
  try {
    if (on) {
      if (state.imePrev === null) {
        const prev = String(await shell("settings get secure show_ime_with_hard_keyboard", SWITCH_CMD_MS)).trim();
        state.imePrev = prev;
      }
      await shell("settings put secure show_ime_with_hard_keyboard 0", SWITCH_CMD_MS);
    } else if (state.imePrev !== null) {
      const prev = state.imePrev;
      state.imePrev = null;
      if (!prev || prev === "null") await shell("settings delete secure show_ime_with_hard_keyboard", SWITCH_CMD_MS);
      else await shell("settings put secure show_ime_with_hard_keyboard " + prev, SWITCH_CMD_MS);
    }
    probe("ime suppress=" + on);
  } catch (e) {
    probe("ime suppress fail " + (e && e.message));
  }
}

// ---------- 画面区域：扩展界面的定位基准 ----------
// 只认内置投屏自己那块画布；兼容投屏的浮层画布要排除，否则会自己对齐自己
function mirrorCanvas() {
  return (
    [...document.querySelectorAll("canvas")].find(
      (c) => c.id !== "wvb-compat-canvas" && c.width > 80 && c.height > 80 && c.offsetParent !== null
    ) || null
  );
}

// 原版放画面的那一列（内置投屏还没建出画布时用它兜底）
function screenColumn(c) {
  for (const aside of document.querySelectorAll("aside")) {
    const p = aside.parentElement;
    if (!p) continue;
    const cols = [...p.children].filter((el) => el.tagName === "DIV" && el !== aside);
    const withCanvas = c ? cols.find((el) => el.contains(c)) : null;
    if (withCanvas) return withCanvas;
    if (cols.length) return cols[0];
  }
  return null;
}

// 画面的矩形：画布优先，其次它所在的那一列
function stageRect() {
  const c = mirrorCanvas();
  if (c) {
    const r = c.getBoundingClientRect();
    if (r.width >= 40 && r.height >= 40) return r;
  }
  const col = screenColumn(c);
  if (col) {
    const r = col.getBoundingClientRect();
    if (r.width >= 40) return r;
  }
  return null;
}

// ---------- 扩展界面的停靠 ----------
// 位置不再由这里算：原版 index.js 的画面列里已经留好了停靠位
//   <div class="min-w-max"> 画面块 + <div id="wvb-dock"> 操作栏 / 状态行 </div>
// 侧栏按钮列不另建容器：「网页浏览」「设置」就是 ae 数组里的两项，和原生按钮同级。
// 也就是说"操作栏在屏幕底边、状态行紧贴它下面"是原版渲染出来的结构，
// 这里只负责把 index.html 里那两个静态节点放进去 —— 不做位置计算，也不用观察 DOM：
// 节点一旦进了原版自己渲染的容器，Vue 重渲染也不会把它冲掉。
function dockHost() {
  const host = byId("wvb-dock");
  return host && host.isConnected ? host : null;
}

function dockBars() {
  const host = dockHost();
  if (!host) return false; // 原版还没渲染出停靠位（页面刚起来的极短窗口）
  // 先操作栏、再状态行：追加顺序就是上下顺序，状态行永远在操作栏下面
  if (ui.bar.parentNode !== host || ui.bar.nextElementSibling !== ui.status) {
    host.appendChild(ui.bar);
    host.appendChild(ui.status);
  }
  return true;
}

// 操作栏在"镜像模式"下排成一行需要多宽 —— 也就是竖屏画面的目标宽度。
// 原版把竖屏宽度写死成 320px，而这条栏（输入框 + 复制 / 粘贴 / ADB 键盘）需要
// 332.768px；画面列是 min-w-max，被栏撑宽之后画面就比栏窄一条缝。
// 这里量出真实需求，交给原版当竖屏宽度上限（index.js 里的 window.__wvbPortraitW）。
// 量的时候临时把浏览器模式的控件藏掉、输入组放出来，量完原样还原（同一个任务内，不绘制）。
function barNeedWidth() {
  const all = [...BROWSER_ONLY(), ...INPUT_ONLY(), ui.bar];
  const prev = all.map((el) => el.getAttribute("style"));
  try {
    for (const el of BROWSER_ONLY()) el.style.display = "none";
    for (const el of INPUT_ONLY()) el.style.display = "";
    ui.bar.style.display = "flex";
    ui.bar.style.flexWrap = "nowrap";
    ui.bar.style.width = "max-content";
    const w = ui.bar.getBoundingClientRect().width;
    return w >= 120 ? Math.round(w * 1000) / 1000 : 0;
  } finally {
    all.forEach((el, i) => {
      if (prev[i] === null) el.removeAttribute("style");
      else el.setAttribute("style", prev[i]);
    });
  }
}

// 让原版按新的宽度上限重算画面尺寸（等价于"视频分辨率变了一次"）。
// 原版 Scrcpy 组件把 onVideoResize 挂在 pe 上，直接用同一个入口，不碰它的私有 DOM。
function refreshStage() {
  const pe = window.__pe;
  if (!pe || typeof pe.onVideoResize !== "function") return false;
  if (!(pe.width > 0) || !(pe.height > 0)) return false;
  try {
    pe.onVideoResize(pe.width, pe.height);
    return true;
  } catch (e) {
    probe("stage refresh fail " + (e && e.message));
    return false;
  }
}

// ---------- 画面可用空间：横向自适应 + 不出滚动条 ----------
// 原版画面列是 `.min-w-max.max-w-7xl`，宽度由内容撑开（max-content），
// 所以不能读它自己的宽度（会自我循环）。这里读它的父级 flex 容器，
// 减去同行的其他窗格（侧栏 / 拖拽条 / 使用说明 / 文件面板）与间距，剩下的才是画面能用的宽度。
// 高度同理：画面列顶部到视口底部，再扣掉停靠位（操作栏 + 状态行）与余量。
// 这两个值交给 index.js 的尺寸函数当上限（window.__wvbAvailW / __wvbAvailH），
// 无论居左还是居右都只影响排列方向，不影响可用空间的计算结果。
let availW = 0;
let availH = 0;

function availBox() {
  const col = document.querySelector(".min-w-max.max-w-7xl");
  if (!col) return null;
  // 原版是两层 flex：
  //   outer（画面组 / 文件面板）
  //     └ inner（侧栏 + 画面列 + 拖拽条）
  // 关键：inner 的宽度是**被画面列撑开的**（画面列 min-w-max），拿 inner 的宽度去算可用空间
  // 会自乘成"可用 = 现在的宽度"，拖动和自适应都会失效。所以只从 outer 的宽度里，
  // 减掉除画面列以外的每一个窗格（文件面板 / 侧栏 / 拖拽条 + 它们的外边距）。
  const inner = col.parentElement;
  const outer = inner && inner.parentElement;
  if (!outer || !inner) return null;
  const ocs = getComputedStyle(outer);
  if (ocs.display !== "flex") return null; // 原版布局换了就别乱算

  // 一个元素真实占掉的横向空间（隐藏 / 脱流的不算）
  const used = (el) => {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") return 0;
    if (st.position === "absolute" || st.position === "fixed") return 0;
    const r = el.getBoundingClientRect();
    if (!r.width) return 0;
    return r.width + (parseFloat(st.marginLeft) || 0) + (parseFloat(st.marginRight) || 0);
  };

  let w = outer.clientWidth - (parseFloat(ocs.paddingLeft) || 0) - (parseFloat(ocs.paddingRight) || 0);
  for (const ch of outer.children) if (ch !== inner) w -= used(ch);
  for (const ch of inner.children) if (ch !== col) w -= used(ch);

  const top = Math.max(0, col.getBoundingClientRect().top);
  const dock = byId("wvb-dock");
  const dockH = dock && dock.offsetParent ? dock.getBoundingClientRect().height : 0;
  const h = window.innerHeight - top - dockH - 20;
  return { w: Math.max(0, Math.floor(w)), h: Math.max(0, Math.floor(h)) };
}

// 变了才下发（并触发原版重算），避免每帧都量
function syncAvail() {
  const box = availBox();
  if (!box) return false;
  if (Math.abs(box.w - availW) < 1 && Math.abs(box.h - availH) < 1) return false;
  availW = box.w;
  availH = box.h;
  window.__wvbAvailW = availW;
  window.__wvbAvailH = availH;
  probe("avail = " + availW + "x" + availH);
  return true;
}

// 栏宽变了（换了字体 / 缩放 / 输入组刚显示）才重新下发，避免每次都触发原版重算
let portraitW = 0;
let lastAspect = 0; // 上次见到的视频宽高比：手机自己转了向就作废手拖尺寸
// 用户手拖过画面宽度后（原版拖拽会写 window.__wvbManualSize），自动适配必须让位：
// 否则每 1.2 秒一次的 syncPortraitWidth 都会把拖出来的尺寸弹回去，看起来就是"拖不动"。
// 只有方向切换 / 进浏览器模式 / 窗口尺寸变化才清掉它，重新按可用空间排。
function manualSizeOn() {
  return !!window.__wvbManualSize;
}
function clearManualSize() {
  window.__wvbManualSize = 0;
}
function syncPortraitWidth() {
  let dirty = false;
  if (!state.open) {
    // 浏览器模式画面是横的，用不到"操作栏一行需要多宽"这个下限
    const w = barNeedWidth();
    if (w && Math.abs(w - portraitW) >= 0.5) {
      portraitW = w;
      window.__wvbPortraitW = w;
      probe("portrait width = " + w);
      dirty = true;
    }
  }
  if (syncAvail()) dirty = true;
  // 手机自己转屏（或旋转动画结束）时视频宽高比会变：这时候手拖的尺寸已经不成立，交回自动适配
  const pe = window.__pe;
  if (pe && pe.width > 0 && pe.height > 0) {
    const asp = pe.width / pe.height;
    if (lastAspect && Math.abs(asp - lastAspect) > 0.02) {
      if (manualSizeOn()) clearManualSize();
      dirty = true;
    }
    lastAspect = asp;
  }
  // 拖拽尺寸优先：可用空间仍然照常更新（那是拖拽的上限），但不重排画面
  if (dirty && !manualSizeOn()) refreshStage();
}

// ---------- 原版「File Manager」：开没开、停在哪一级 ----------
// 按钮文字里带 "File Manager"，展开时类名会变成 bg-gray-300 text-gray-800
function sideButton(label) {
  return [...document.querySelectorAll("aside button")].find(
    (b) => !b.hasAttribute("data-wvb-btn") && (b.textContent || "").indexOf(label) >= 0
  );
}

function fmOpen() {
  const b = sideButton("File Manager");
  return !!b && /bg-gray-300|text-gray-800/.test(b.className || "");
}

// 文件管理器每换一次目录都会调用 sync 层的 openDir()。它是 `pe.getFileManager()`
// 每次新建的同一个小类的实例，所以只要改一次原型，组件里那个实例也跟着生效。
// 这样不用猜 DOM、也不用猜面包屑，直接拿到它真正打开的绝对路径。
let fmHooked = false;
function hookFileManager() {
  if (fmHooked) return true;
  const pe = window.__pe;
  if (!pe || typeof pe.getFileManager !== "function") return false;
  let fm = null;
  try {
    fm = pe.getFileManager(); // 没连 scrcpy 时返回 undefined
  } catch (e) {
    return false;
  }
  if (!fm) return false;
  const proto = Object.getPrototypeOf(fm);
  if (!proto) return false;
  const orig = proto.openDir;
  if (typeof orig !== "function") return false;
  proto.openDir = async function (p) {
    const r = await orig.call(this, p); // 先在手机上真的打开，成功了才记
    if (p && String(p).startsWith("/")) state.fmPath = String(p).replace(/\/+$/, "") || "/";
    return r;
  };
  proto.__wvbFmHook = true;
  fmHooked = true;
  probe("fm hook ready");
  return true;
}

// ---------- 侧栏按钮：选中态 / 切换中 ----------
// 「网页浏览」「设置」和原生 6 个按钮同属 index.js 的 ae 数组，没有额外容器。
// 选中态就是该项的 on ref：原版渲染函数直接读它决定 bg-gray-300 / text-gray-500，
// 这里只改值，不碰结构，也不和 Vue 争 DOM。
function sideItem(name) {
  const list = window.__wvbAe;
  return (Array.isArray(list) ? list : []).find((x) => x && x.name === name) || null;
}

function syncSideState(on) {
  const item = sideItem("Web Browser");
  if (item && item.on) item.on.value = !!on;
}

// ---------- 鼠标手势：右键返回、中键回到桌面 ----------
// 原版给画布挂的是 pointerdown / pointerup，而且**不区分按键**：
//   handlePointerDown(t){ ... await this.injectTouch(Et.Down, t) }
// injectTouch 会把 event.buttons 原样发给手机（右键 = 2 = 次要键，中键 = 4 = 第三键）。
// 于是右键在手机上就是一记"次要键按下"，Android 直接弹出上下文菜单；中键则是一记
// "第三键按下"，还会跟 pointerup 配成一次怪异的点击。
// 关键点：pointerdown 与 mousedown 是两条独立的事件流，拦 mousedown 拦不住原版。
// 所以非左键的整条链（pointer → mouse → click → contextmenu）必须在文档捕获阶段
// 一起掐掉，原版一个都收不到，右键/中键就只剩我们自己的手势。
function isMirrorSurface(t) {
  if (!deviceReady() || !t || t.tagName !== "CANVAS") return false;
  return t.id === "wvb-compat-canvas" || t === mirrorCanvas();
}

// 只管非左键：0 是左键，留给原版做点击/拖动
const GESTURE_BUTTONS = new Set([1, 2]);
const GESTURE_EVENTS = ["pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "auxclick", "click", "contextmenu"];

// 真正下发按键的事件：指针事件优先（Chrome/Edge 都有），没有就走 mousedown
const GESTURE_TRIGGER = typeof window.PointerEvent === "function" ? "pointerdown" : "mousedown";

for (const type of GESTURE_EVENTS) {
  document.addEventListener(
    type,
    (ev) => {
      // 右键/中键按住拖动：原版会把这些 Move 也发给手机，一并掐掉。
      // （pointermove 的 button 恒为 -1，只能看 buttons 位掩码：2 = 右键，4 = 中键）
      if (type === "pointermove") {
        if (!(ev.buttons & 6) || !isMirrorSurface(ev.target)) return;
        ev.stopImmediatePropagation();
        return;
      }
      // contextmenu 的 button 在部分平台是 0，统一按右键处理
      const btn = type === "contextmenu" ? 2 : ev.button;
      if (!GESTURE_BUTTONS.has(btn)) return;
      if (!isMirrorSurface(ev.target)) return;
      ev.preventDefault(); // 挡掉浏览器右键菜单与中键自动滚动
      ev.stopImmediatePropagation(); // 原版的 pointerdown/up 一个都别收到
      if (type !== GESTURE_TRIGGER) return;
      phoneKey(btn === 2 ? "Back" : "Home");
    },
    true
  );
}

// ---------- 文件投递：Ctrl+V（剪贴板是文件）/ 拖入窗口 ----------
// 目标目录由 filepush 判定：文件管理器开着就用它当前目录，否则 /sdcard/Download。
// 传完再刷媒体库，顺序写在 filepush.js 里。
let pasteToken = 0; // 每次 Ctrl+V 一个号；文件粘贴会把它加一，作废文字粘贴
const filePush = createFilePusher({
  shell,
  say,
  probe,
  ready: deviceReady,
  device: () => (window.__pe && window.__pe.device) || null,
  fmOpen,
  fmPath: () => state.fmPath,
  onFilePaste: () => {
    pasteToken++; // 这一次 Ctrl+V 是文件，作废排队中的"文字粘贴"
  },
  // 推送成功的路径登记下来，下载监听会跳过（避免"推上去 → 又被下载回来"）
  onPushed: (items) => {
    const now = Date.now();
    for (const it of items) state.pushed.set(it.path, { size: it.size, at: now });
    // 顺手清掉过期记录，别让这个表无限长
    for (const [p, v] of state.pushed) if (now - v.at > 10 * 60 * 1000) state.pushed.delete(p);
    probe("pushed mark n=" + items.length + " total=" + state.pushed.size);
  },
});
filePush.install();

// ---------- 界面节点：一次绑定；节点位置会被搬动，但引用不变 ----------
// 侧栏的「网页浏览」「设置」两个按钮不在这里创建：它们是 index.js 里 ae 数组的两项，
// 由原版同一个 button 循环渲染，和原生 6 个按钮同级并列。这里只把动作交出去。
function bindChrome() {
  window.__wvbSide = {
    browser: () => setOpen(!state.target),
    settings: () => openSettings(),
    pending: () => switchBusy,
    opened: () => state.open === true,
  };
}

function bindMenu() {
  return {
    bar: byId("wvb-bar"),
    url: byId("wvb-url"),
    kbd: byId("wvb-kbd"),
    status: byId("wvb-status"),
    cp: byId("wvb-cp"),
    ps: byId("wvb-ps"),
    ime: byId("wvb-ime"),
    back: byId("wvb-back"),
    fwd: byId("wvb-fwd"),
    reload: byId("wvb-reload"),
    go: byId("wvb-go"),
    mode: byId("wvb-mode"),
    orient: byId("wvb-orient"),
    zout: byId("wvb-zout"),
    zval: byId("wvb-zval"),
    zin: byId("wvb-zin"),
    copy: byId("wvb-copy"),
    close: byId("wvb-close"),
    rot: byId("wvb-rot"),
  };
}

const ui = bindMenu();
bindChrome();

// ---------- 阻断扩展自带的全局键盘桥 ----------
// index.js 在 body 上以捕获方式监听 keydown：鼠标停在镜像画面上时，每个按键都被
// 当成"文本"注入手机。中文输入法组合期间会发 key === "Process"（keyCode 229）
// 和拼音字母，于是手机上出现 "Process"、"pppppp" 这种垃圾。这里在源头掐掉：
// 组合中的按键、以及目标是我们自己输入框的按键，一律不转发。
//
// 另外：原版 handleKey 只认单个字符，先把修饰键丢掉再 injectText(key)，
// 所以 Ctrl+V 会先被当成普通文字 "v" 打进手机（现象：输入框里先多一个 v，
// 紧接着才贴上电脑剪贴板的内容）。所有带 Ctrl/⌘/Alt 的组合键在这里就不再
// 下发给手机：这些组合键由本文件的 Ctrl+A/C/V 处理（走 keyCombo，带 metaState），
// 不归原版桥管。
function muteAppKeyBridge() {
  const pe = window.__pe;
  if (!pe || pe.__wvbMuted) return;
  const orig = pe.handleKey;
  if (typeof orig !== "function") return;
  pe.__wvbMuted = true;
  pe.handleKey = function (ev) {
    if (!ev) return;
    if (ev.isComposing || ev.key === "Process" || ev.keyCode === 229) return;
    // 组合键整条丢弃：绝不能把 "v"/"a"/"c" 当成裸字符注入手机
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const t = ev.target;
    if (t && t.closest && (t.closest("#wvb-kbd") || t.closest("#wvb-url") || t.closest("#wvb-settings"))) return;
    return orig.call(this, ev);
  };
  probe("key bridge muted");
}
muteAppKeyBridge();
setTimeout(muteAppKeyBridge, 500);

// ---------- 焦点：输入框是我们的，原版不许抢 ----------
// 原版在鼠标进入画面时执行 canvas.focus()，顺手把焦点从输入框拿走。焦点一走，
// Windows 输入法就没有可组合的宿主（body 是不可编辑的），于是"鼠标移到画面上就
// 打不出中文"。这里在原版绑定键盘的那一刻把焦点收回来：打字仍然走输入框，
// 画面上的点击/滚动完全不受影响（pointer 事件跟焦点无关）。
function keepKbdFocus() {
  const pe = window.__pe;
  if (!pe || pe.__wvbFocus) return;
  const orig = pe.bindKeyEvents;
  if (typeof orig !== "function") return;
  pe.__wvbFocus = true;
  pe.bindKeyEvents = function () {
    const r = orig.call(this);
    focusKbd("canvas");
    return r;
  };
  probe("canvas focus kept");
}
keepKbdFocus();
setTimeout(keepKbdFocus, 500);
// 从别的窗口切回来（点了手机、点了别的程序）也要把焦点还给输入框
window.addEventListener("focus", () => focusKbd("window"));

// 直接在画面上用输入法（不走输入框）时：组合结束把整段文字发过去，
// 组合过程中的按键已经在上面被忽略了，不会再出现 "Process"/"pppppp"
window.addEventListener(
  "compositionend",
  (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest("#wvb-kbd") || t.closest("#wvb-url") || t.closest("#wvb-settings")) return;
    const text = e.data || "";
    if (text) sendText(text);
  },
  true
);

let sayTimer = 0;
let sayAt = 0;
let sayTone = "";
let statusMsg = "";
let statusTone = "";

// 空闲时这一行也不是空的：画面下方始终有一条固定高度的信息栏，
// 提示来去只换文字，不改变任何尺寸，所以手机画面不会跳。
function idleText() {
  if (!deviceReady()) return "";
  const i = imeInfo;
  const imeNote = imeReady ? " · ADB 键盘" : imeOn() ? " · ADB 键盘未就绪" : "";
  if (state.open) {
    const b = /emmx/i.test(state.browserPkg) ? "Edge" : /chrome/i.test(state.browserPkg) ? "Chrome" : "浏览器";
    return `浏览器模式 · ${b}${imeNote}`;
  }
  if (imeReady) return "镜像模式 · 手机上操作，这里同步显示 · ADB 键盘";
  if (i && i.broken) {
    return `镜像模式 · ADBKeyboard ${i.version} 不支持 Android ${i.sdk}，请换 v2.5-dev`;
  }
  if (i && !i.installed) return "镜像模式 · 装 ADBKeyboard（v2.5-dev）后可输入文字";
  return "镜像模式 · ADB 键盘未开启（工具条上的开关）";
}

function setStatus(text, tone) {
  statusMsg = text || "";
  statusTone = text ? tone || "" : "";
  const el = ui.status;
  if (!el) return;
  const out = statusMsg || idleText();
  if (el.textContent !== out) el.textContent = out;
  if (el.dataset.tone !== statusTone) el.dataset.tone = statusTone;
  el.title = out;
}

function say(text, tone) {
  const now = Date.now();
  if (tone === "ok" || tone === "err" || tone === "warn") {
    sayTone = tone;
    sayAt = now;
  } else if (!tone && sayTone && now - sayAt < 2500) {
    return; // 刚出结果，别被"待机"之类的普通提示顶掉
  }
  clearTimeout(sayTimer);
  setStatus(String(text || ""), tone || "");
  if (!text) return;
  // 提示几秒后回到常驻文字（错误停留久一点，但不会一直挂着）
  sayTimer = setTimeout(() => setStatus("", ""), tone === "err" ? 8000 : 4000);
}

// ---------- 操作栏控件：浏览器模式全量；镜像模式只留有可用通道的部分 ----------
const BROWSER_ONLY = () => [ui.back, ui.fwd, ui.reload, ui.url, ui.go, ui.mode, ui.orient, ui.zout, ui.zval, ui.zin, ui.copy, ui.close];
// 输入框 + 复制 / 粘贴：只有"中文真的能送进手机"时才显示。
// 镜像模式下 scrcpy 1.24 的文本注入与 input text 都只认 ASCII，中文没有通道，
// 留着这几个控件只会让人输入失败，所以整组隐藏（装了 ADBKeyboard 再放出来）。
const INPUT_ONLY = () => [ui.kbd, ui.cp, ui.ps];
// 只给镜像（普通）模式用：横竖屏切换。浏览器模式下有自己的 #wvb-orient，不重复放。
const MIRROR_ONLY = () => [ui.rot];

function barVisible() {
  return state.open || deviceReady();
}

let barSig = "";
let kbdWasShown = false;
function syncChrome() {
  const vis = barVisible();
  const zhOk = zhInputReady();
  // 操作栏上永远有「ADB 键盘」这个开关，所以只要连着手机/在浏览器模式就显示整条
  const wantBar = vis;
  // 先停靠再显示：搬进原版渲染的停靠位与显示在同一个任务里完成，中间不会有一次绘制
  if (vis) dockBars();
  const imeBtn = !!state.cfg.imeOn;
  const sig =
    (vis ? "1" : "0") +
    (state.open ? "1" : "0") +
    (zhOk ? "1" : "0") +
    (imeBtn ? "1" : "0") +
    (imeReady ? "1" : "0");
  if (sig !== barSig) {
    barSig = sig;
    for (const el of BROWSER_ONLY()) el.style.display = state.open ? "" : "none";
    for (const el of INPUT_ONLY()) el.style.display = zhOk ? "" : "none";
    // 横竖屏按钮只在镜像模式下出现（浏览器模式已经有 #wvb-orient）
    for (const el of MIRROR_ONLY()) el.style.display = state.open ? "none" : "";
    ui.ime.dataset.on = imeBtn ? "1" : "0";
    ui.ime.title = imeBtn
      ? "ADBKeyboard 已常驻（点一下关掉，还回原输入法）"
      : "点一下把手机切到 ADBKeyboard 并一直保持";
    syncSideState(state.open);
    setStatus(statusMsg, statusTone);
    // 栏宽就是竖屏画面的目标宽度：模式 / 输入组一变就重量一次（只在变化时量，不每帧量）
    syncPortraitWidth();
  }
  ui.bar.style.display = wantBar ? "flex" : "none";
  ui.status.dataset.on = vis ? "1" : "0";
  // 输入框"刚刚变得可用"时把焦点放进去：页面加载、连上手机、切到浏览器模式、
  // 以及探测到 ADBKeyboard 之后（镜像模式下输入框是探测通过才显示的）。
  // 没有焦点就没有输入法宿主，中文根本打不出去。
  const kbdShown = wantBar && zhOk;
  if (kbdShown && !kbdWasShown) setTimeout(() => focusKbd("bar"), 0);
  kbdWasShown = kbdShown;
}

// ---------- 后台服务：剪贴板同步 + 下载同步（两种模式都跑） ----------
// 重建基线：基线里已有的文件一律视为"连接前就存在"，永不回传。
// 起点用手机自己的时钟（date +%s）记，避免电脑与手机时钟不一致。
function resetDlBaseline(why) {
  state.dlKey = cfgDirs().join("|");
  state.dlSeeded = false;
  state.dlSeen.clear();
  state.dlPending.clear();
  state.dlRounds = 0;
  state.dlSince = 0;
  probe("dl baseline reset (" + why + ") dirs=" + state.dlKey);
  shell("date +%s")
    .then((out) => {
      const t = parseInt(String(out).trim(), 10);
      if (t > 1000000000) {
        state.dlSince = t;
        probe("dl since=" + t);
      }
    })
    .catch((e) => probe("dl since fail " + (e && e.message)));
}

// fresh=true：刚连上手机，之前残留的基线全部作废（只同步本次连接新增的文件）
function startBackground(fresh) {
  // 通道能力要重新确认（可能刚换了输入法 / 升级了键盘）：保留上一次的结论当占位，
  // 立刻异步再探一次，操作栏不会先缩回去再出来
  imeAt = 0;
  // 换连接/换模式后探测结果与"输入框还在"都不可信，把缓存打掉重来（只是一次性开销）
  imeProbeAt = 0;
  fieldOkAt = 0;
  if (deviceReady()) {
    refreshImeGate().catch(() => {});
    if (fresh) applyImeMode("connect").catch(() => {});
  }
  clearInterval(state.clipTimer);
  clearInterval(state.dlTimer);
  // fresh 之外，只有监听目录真的变了才重建基线：否则进浏览器模式、保存设置
  // 都会把刚下好的文件当成"旧文件"吞掉。
  if (fresh || state.dlKey !== cfgDirs().join("|")) {
    resetDlBaseline(fresh ? "connect" : "dirs");
  }

  if (state.cfg.clipboard) {
    // 两种模式同一条读通道（每次约 0.4~1s 的 shell），间隔统一，不再按模式区分
    const clipMs = 1600;
    state.clipTimer = setInterval(() => syncClipboard().catch(() => {}), clipMs);
    syncClipboard().catch(() => {});
  } else {
    state.clipTimer = 0;
  }

  const scanMs = Math.max(1500, (Number(state.cfg.scanSec) || 4) * 1000);
  if (state.cfg.downloads) {
    state.dlTimer = setInterval(() => pollDownloads().catch(() => {}), scanMs);
    // 立刻建一次基线：之后新增的文件才会被判定为"新"
    pollDownloads().catch(() => {});
  } else {
    state.dlTimer = 0;
  }
  probe(`background on clip=${state.cfg.clipboard} dl=${state.cfg.downloads} scan=${scanMs}`);
}

function stopBackground() {
  clearInterval(state.clipTimer);
  state.clipTimer = 0;
  clearInterval(state.dlTimer);
  state.dlTimer = 0;
  // 断开前把我们换上去的输入法还回去（此时设备还在）
  imeReady = false;
  imeTurnOff().catch(() => {});
  // 断开后基线作废：下次连上时只认"那一次连接之后"新增的文件
  state.dlKey = "";
  state.dlSeeded = false;
  state.dlSeen.clear();
  state.dlPending.clear();
  state.dlSince = 0;
  // 剪贴板通道的探测结果与去重状态都只属于这次连接
  state.shellClip = "";
  state.shellClipDead = false;
  state.shellClipSet = 0;
  state.clipEmptyN = 0;
  state.adbClipWhy = "";
  state.adbClipCrossAt = 0;
  state.lockHinted = false;
  // 换手机后 /data/local/tmp 里那份 jar 不一定还在，缓存结论要一起作废
  if (window.__wvbClip) window.__wvbClip.reset();
  state.clipLast = "";
  state.pcLast = "";
  state.clipWriteWarned = false;
  state.clipSkip = 0;
  dropLive();
  probe("background off");
}

// ---------- 收起 File Manager ----------
function fileManagerOpen() {
  return [...document.querySelectorAll("table")].some(
    (t) => (t.textContent || "").indexOf("Modify Time") >= 0 && t.offsetParent !== null
  );
}

function collapseFileManager() {
  if (!fileManagerOpen()) return false;
  const btn = [...document.querySelectorAll("aside button")].find(
    (b) => (b.textContent || "").indexOf("File Manager") >= 0
  );
  if (!btn) return false;
  btn.click();
  probe("collapsed file manager");
  return true;
}

function deviceReady() {
  const pe = window.__pe;
  if (!pe || !pe.device) return false;
  if (state.linkDown) return false;
  // 拔线后句柄还在，但 USB 通道已经关了：有控制流时用它判最准
  // （连接中的一瞬间 opened 也是 false，所以只在 client 已建立时才看）
  if (pe.client && pe.device.opened === false) return false;
  return true;
}

// 进入浏览器模式时只收起 File Manager（文件表格会盖住画面）。
// Toggle Home Bar 是用户自己的显示偏好，扩展不再替用户改动它。
function collapseSidePanels() {
  collapseFileManager();
  for (const ms of [700, 1600, 3000]) {
    setTimeout(() => {
      if (!state.open) return;
      collapseFileManager();
    }, ms);
  }
  clearInterval(state.fmWatch);
  let lastDev = deviceReady();
  let ticks = 0;
  state.fmWatch = setInterval(() => {
    if (!state.open || ++ticks > 40) {
      clearInterval(state.fmWatch);
      state.fmWatch = 0;
      return;
    }
    const dev = deviceReady();
    if (dev && !lastDev) {
      lastDev = dev;
      collapseFileManager();
      for (const ms of [800, 2000]) {
        setTimeout(() => {
          if (!state.open) return;
          collapseFileManager();
        }, ms);
      }
      return;
    }
    lastDev = dev;
  }, 800);
}

// ---------- 剪贴板：手机 → 电脑自动同步（两种模式同一套实现） ----------
// 手机 → 电脑
//   只走系统通道，不再区分模式：读取剪贴板这件事跟"当前是不是浏览器模式"无关，
//   浏览器模式原先那套 CDP 读页面 navigator.clipboard 的实现读的也是同一个系统剪贴板，
//   条件更苛刻（要求手机页面可见 + 有 clipboard 读权限）却能少走一次 shell —— 已删除，
//   两种模式统一用下面三级通道：
//     ① `cmd clipboard get-text`（最快）
//     ② `service call clipboard 1`（从 Parcel 输出里取正文）
//     ③ adb-clip（assets/adbclip.js）：app_process 以 shell 身份读，Android 10–17 通用。
//        MIUI 这类 ROM 会把 ① 变成一句错误文案、② 变成 "No items"，只有它能读到。
// 电脑 → 手机
//   系统剪贴板写不进去（Android 10 起 WRITE_CLIPBOARD 是 AppOps 保护操作，电脑侧无权限），
//   所以这里只是"能写就写"的尽力而为：真写成功了会回读校验；写不进去就走 Ctrl+V /
//   「粘贴」按钮，把文字直接打进手机输入框（等同打字）。
const shq = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
const short = (t) => (String(t).length > 24 ? String(t).slice(0, 24) + "…" : String(t));

const CLIP_GET = ["cmd clipboard get-text", "service call clipboard 1", "service call clipboard2 1"];
// 第三级通道的标记值：state.shellClip 记的是"本轮实测能用的读法"，
// 内置命令记命令原文，adb-clip 记这个字符串
const ADBCLIP = "adb-clip";
// 命令层面的失败文案。真机（MIUI/Android 10）实测的三条：
//   cmd clipboard get-text        → "No shell command implementation."（注意 rc 还是 0）
//   service call clipboard 2 ...  → "from uid N not allowed to perform WRITE_CLIPBOARD"
//   老 ROM / 精简 ROM             → "Unknown command" / "Can't find service"
const CLIP_BAD =
  /Unknown command|Can't find service|not found|Exception|Permission Denial|inaccessible|Error|No shell command implementation|WRITE_CLIPBOARD|not allowed to perform/i;

// `service call` 的输出是 Parcel 的 hexdump：每行最多 4 个 32 位字（小端）+ 一列 ASCII。
// 关键点：调用失败时 Parcel 以「负的异常码 + String16 描述」开头，而这些文字只在 ASCII
// 列里露几个字母（"N.o. .i.t.e.m.s"），所以正则在原文上抓不到 "Exception" ——
// 必须把 hexdump 还原成字节流才能判断这次调用到底成没成功。
function parcelBytes(out) {
  const bytes = [];
  const re = /0x[0-9a-fA-F]{8}:\s*((?:[0-9a-fA-F]{8}[ \t]+)+)/g;
  let m;
  while ((m = re.exec(String(out)))) {
    for (const w of m[1].trim().split(/[ \t]+/)) {
      const v = parseInt(w, 16);
      bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    }
  }
  return bytes;
}

// null = 服务端正常返回；字符串 = 服务端抛出的异常描述（= 这条路在本机走不通）
function parcelError(out) {
  const b = parcelBytes(out);
  if (b.length < 8) return null;
  const rd = (i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  if (rd(0) < 0x80000000) return null; // 非负 = 正常
  const n = rd(4);
  if (n > 400) return "调用失败";
  let s = "";
  for (let i = 0; i < n && 9 + i * 2 < b.length; i++) s += String.fromCharCode(b[8 + i * 2] | (b[9 + i * 2] << 8));
  return s || "调用失败";
}

// 正常返回时，正文在 Parcel 里是 String16：按 UTF-16LE 扫出最长的可打印区间。
// （旧实现取 hexdump 的 ASCII 列，那列是乱码，永远得不到正文。）
function parseClipParcel(out) {
  const b = parcelBytes(out);
  if (!b.length) return null;
  let best = "";
  let cur = "";
  for (let i = 0; i + 1 < b.length; i += 2) {
    const c = b[i] | (b[i + 1] << 8);
    const ok = c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 0x7f && (c < 0xd800 || c > 0xdfff) && c < 0xfffe);
    if (ok) cur += String.fromCharCode(c);
    else {
      if (cur.length > best.length) best = cur;
      cur = "";
    }
  }
  if (cur.length > best.length) best = cur;
  best = best.trim();
  return best.length ? best : null;
}

// 镜像模式：问系统要剪贴板
// ① 内置命令：一次 shell 就能出结果，能用就先用（省掉 app_process 的启动开销）
async function readBuiltinClip() {
  if (state.shellClipDead) return null; // null = 本机这两条都不行（不是"剪贴板空"）
  const order = state.shellClip && state.shellClip !== ADBCLIP ? [state.shellClip] : CLIP_GET;
  for (const cmd of order) {
    let out = "";
    try {
      out = String(await shell(cmd));
    } catch (e) {
      continue;
    }
    if (CLIP_BAD.test(out)) continue;
    // `cmd clipboard get-text` 没有输出 = 剪贴板是空的（命令本身可用）；
    // `service call` 只能靠解析 Parcel 判断，解析不出来就当这条不支持。
    const viaCmd = cmd.startsWith("cmd ");
    if (!viaCmd) {
      const err = parcelError(out);
      if (err) {
        if (state.clipSvcWhy !== err) {
          state.clipSvcWhy = err;
          probe("clip svc denied: " + err);
        }
        continue;
      }
    }
    const text = viaCmd ? out.replace(/\n$/, "") : parseClipParcel(out);
    if (text === null) continue;
    if (state.shellClip !== cmd) probe("phone clip via " + cmd);
    state.shellClip = cmd;
    return text;
  }
  state.shellClipDead = true; // 这一轮全失败：本轮连接不再尝试，省得每 1.5 秒开一次 socket
  probe("phone clip read unsupported");
  return null;
}

// ③ adb-clip：返回 null = 这条路走不通；返回字符串（可能为空）= 真实结果
async function readViaAdbClip() {
  const api = window.__wvbClip;
  if (!api) return null;
  const r = await api.read(shell);
  if (!r.ok) {
    if (state.adbClipWhy !== r.why) {
      state.adbClipWhy = r.why;
      probe("adb-clip: " + r.why);
    }
    return null;
  }
  if (state.adbClipWhy) state.adbClipWhy = "";
  return r.text;
}

// 内置通道读到空、且已经一分钟没交叉验证过，才值得多花一次 app_process 去问。
// 刚连上时会把 jar 装好（一次约 1 秒），之后就退到每分钟最多一次。
function shouldCrossCheck() {
  if (Date.now() - state.adbClipCrossAt < 60000) return false;
  state.adbClipCrossAt = Date.now();
  return true;
}

// 锁屏时读不到剪贴板是 Android 的规则（不是我们的 bug）。连续空 20 轮
// （约 30 秒）才查一次系统：每次连接最多问一次，读到内容后重新武装（见 finishClipText），
// 免得把状态行刷成流水账、也别每 1.6 秒去 dumpsys 一趟。
async function maybeLockedHint() {
  if (state.lockHinted || state.clipEmptyN < 20) return;
  state.lockHinted = true;
  try {
    const out = String(
      await shell("dumpsys window 2>/dev/null | grep -m1 -E 'mDreamingLockscreen|mShowingLockscreen'")
    );
    if (/true/i.test(out)) say("手机在锁屏：解锁后剪贴板才会同步过来", "warn");
  } catch (e) {}
}

async function finishClipText(text) {
  if (text) {
    state.clipEmptyN = 0;
    state.lockHinted = false;
  } else {
    state.clipEmptyN = (state.clipEmptyN || 0) + 1;
    await maybeLockedHint();
  }
  return text;
}

async function readPhoneClipShell() {
  // 本轮已确认 adb-clip 可用：它就是主通道，不必再白跑前两级
  if (state.shellClip === ADBCLIP) {
    const a = await readViaAdbClip();
    if (a !== null) return finishClipText(a);
    // jar 被清掉了 / 换了台没写过的设备：放弃这个标记，重新探一遍
    state.shellClip = "";
    state.shellClipDead = false;
    probe("adb-clip lost, re-probe");
  }

  const builtin = await readBuiltinClip();
  if (builtin) return finishClipText(builtin);

  // 内置命令读不出来：要么两条都不支持，要么"空"得可疑（MIUI 会静默返回空串）
  if (builtin === null || shouldCrossCheck()) {
    const a = await readViaAdbClip();
    // 内置通道本来就废了：adb-clip 只要能用就该接管（哪怕这次读到的是空），
    // 否则用户下一分钟复制的东西要等下一次交叉验证才看得到。
    // 内置通道还活着：只有 adb-clip 真读到内容才换，避免白白多跑一次 app_process。
    if (a !== null && (builtin === null || a)) {
      state.shellClip = ADBCLIP;
      probe("phone clip via adb-clip");
      return finishClipText(a);
    }
  }
  return finishClipText("");
}

// 两种模式共用：剪贴板是系统的，不是浏览器的，跟 mode 无关。
async function readPhoneClip() {
  return readPhoneClipShell();
}

// 电脑 → 手机：写手机剪贴板
// Android 10 起 `WRITE_CLIPBOARD` 是 AppOps 保护的操作，shell(2000) 默认不在白名单里，
// 所以这台机器上两条老路都会被服务端拒绝。绝不能用「命令没报错」当成功：
// 写进去以后必须回读一次比对，否则会骗用户说"已同步"。
async function writePhoneClip(text) {
  if (!text || state.shellClipSet < 0) return false;
  const tries = [
    `cmd clipboard set-text ${shq(text)}`,
    `service call clipboard 2 i32 1 s16 ${shq(text)}`,
    `service call clipboard2 2 i32 1 s16 ${shq(text)}`,
  ];
  for (const cmd of tries) {
    try {
      const out = String(await shell(cmd));
      if (CLIP_BAD.test(out)) continue;
      if (!cmd.startsWith("cmd ")) {
        const err = parcelError(out);
        if (err) {
          if (state.clipWriteWhy !== err) {
            state.clipWriteWhy = err;
            probe("clip write denied: " + err);
          }
          continue;
        }
      }
      // 回读校验：服务端"接受"了调用不等于内容真的换了
      let back = null;
      try {
        back = await readPhoneClipShell();
      } catch (e) {
        back = null;
      }
      if (back !== null && back !== text) {
        probe("clip write verify mismatch: " + short(back));
        continue;
      }
      state.shellClipSet = 1;
      return true;
    } catch (e) {}
  }
  state.shellClipSet = -1;
  probe("phone clip write unsupported");
  return false;
}

async function syncClipboard() {
  if (!deviceReady() || !state.cfg.clipboard) return;
  if (state.clipBusy) return;
  if (state.clipSkip > 0) {
    state.clipSkip--;
    return;
  }
  state.clipBusy = true;
  try {
    // ① 手机 → 电脑（两种模式同一条通道，失败只退避，不再区分"是否在浏览器界面"）
    let phone = "";
    try {
      phone = (await readPhoneClip()) || "";
      if (phone) state.clipSkip = 0;
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (state.clipPause !== msg) {
        state.clipPause = msg;
        probe("clip idle " + msg);
      }
      state.clipSkip = Math.min(40, Math.max(4, (state.clipSkip || 0) * 2));
    }
    if (phone && phone !== state.clipLast) {
      state.clipLast = phone;
      try {
        await navigator.clipboard.writeText(phone);
        state.pcLast = phone; // 别紧接着又把它当成"电脑新复制的"推回手机
        say("手机复制 → 电脑剪贴板：" + short(phone), "ok");
        probe("clip in " + phone.length);
      } catch (e) {
        probe("write PC clipboard fail " + (e && e.message));
        say("读到手机剪贴板，但写入电脑失败（窗口未聚焦）", "err");
      }
    }

    // ② 电脑 → 手机（读自己剪贴板需要窗口有焦点，否则浏览器直接拒绝）
    if (!document.hasFocus()) return;
    let pc = "";
    try {
      pc = (await navigator.clipboard.readText()) || "";
    } catch (e) {
      return;
    }
    if (!pc || pc === state.pcLast || pc === state.clipLast) return;
    state.pcLast = pc;
    if (await writePhoneClip(pc)) {
      say("电脑复制 → 手机剪贴板：" + short(pc), "ok");
      probe("clip out " + pc.length);
    } else if (state.shellClipSet < 0 && !state.clipWriteWarned) {
      state.clipWriteWarned = true;
      state.pcLast = ""; // 没写进去，下次还能再试（换了一台手机/换了 ROM 时）
      say("这台手机不允许写剪贴板：用 Ctrl+V 或「粘贴」按钮直接打进输入框", "err");
    }
  } finally {
    state.clipBusy = false;
  }
}

// ---------- 下载：手机常用接收目录（含子目录）→ 电脑 ----------
const DL_SKIP = /\.(crdownload|tmp|part|download|bin|pending)$/i;
const DL_LIST_MAX = 300;

// 监听目录：设置页里每行一个
function cfgDirs() {
  const list = String(state.cfg.dirs || "")
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter((x) => x.startsWith("/"));
  if (list.length) return [...new Set(list)];
  return DEFAULT_CFG.dirs.split("\n");
}

const dlMax = () => Math.max(1, Number(state.cfg.maxMB) || 20) * 1024 * 1024;
const dlWindowMin = () => Math.max(1, Number(state.cfg.days) || 2) * 1440;

const baseName = (p) => String(p || "").split("/").pop();

// 递归列出三个目录里最近改动过的文件（含子目录）
async function listRecentFiles() {
  const dirs = cfgDirs().map((d) => `"${d}"`).join(" ");
  const cmd =
    `for d in ${dirs}; do [ -d "$d" ] || continue; ` +
    `find "$d" -type f -mmin -${dlWindowMin()} -print 2>/dev/null; done`;
  const out = String(await shell(cmd));
  const paths = [...new Set(out.split("\n").map((x) => x.trim()).filter((x) => x.startsWith("/")))];
  probe("scan raw=" + paths.length);
  if (!paths.length) {
    probe("scan empty dirs=" + cfgDirs().join(","));
    return [];
  }
  // 分块 stat：一条命令塞几百个路径在部分设备上会超长/超时
  const raw = [];
  const CHUNK = 100;
  const CAP = 800; // 只处理前 800 个候选，避免超大目录把一轮扫描拖到几十秒
  for (let i = 0; i < paths.length && i < CAP; i += CHUNK) {
    const quoted = paths
      .slice(i, i + CHUNK)
      .map((x) => `"${x.replace(/"/g, '\\"')}"`)
      .join(" ");
    const stat = String(await shell(`stat -c '%s|%Y|%n' ${quoted} 2>/dev/null`));
    for (const line of stat.split("\n")) {
      const m = line.match(/^(\d+)\|(\d+)\|(.+)$/);
      if (m) raw.push({ size: +m[1], mtime: +m[2], path: m[3] });
    }
  }
  // 先按修改时间新→旧，再截断：find 的输出是目录顺序，直接截断会把最新文件切掉
  raw.sort((a, b) => b.mtime - a.mtime);
  const list = raw.slice(0, DL_LIST_MAX);
  probe("scan files=" + list.length + "/" + raw.length + (paths.length > CAP ? " cap=" + paths.length : ""));
  return list;
}

// 后缀 → MIME：Chrome 会按 MIME 决定要不要给文件名补后缀，
// 不指定类型（application/octet-stream）时容易被改成 .bin 之类的错误后缀。
const MIME = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  heic: "image/heic",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  zip: "application/zip",
  rar: "application/vnd.rar",
  "7z": "application/x-7z-compressed",
  apk: "application/vnd.android.package-archive",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mkv: "video/x-matroska",
  webm: "video/webm",
  mov: "video/quicktime",
  amr: "audio/amr",
  epub: "application/epub+zip",
};

function safeName(name) {
  let n = String(name || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!n) n = "phone-file-" + Date.now();
  return n.slice(0, 120);
}

async function saveToPC(name, bytes) {
  const fname = safeName(name);
  const ext = (fname.indexOf(".") > 0 ? fname.split(".").pop() : "").toLowerCase();
  const blob = new Blob([bytes], { type: MIME[ext] || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  try {
    if (window.chrome && chrome.downloads && chrome.downloads.download) {
      const id = await new Promise((res) =>
        chrome.downloads.download({ url, filename: fname, saveAs: false, conflictAction: "uniquify" }, (i) => res(i))
      );
      // 复查 Chrome 实际落盘的名字，名字被改动就在界面上说清楚
      if (id !== undefined && window.chrome.downloads.search) {
        setTimeout(() => {
          try {
            chrome.downloads.search({ id }, (items) => {
              const it = items && items[0];
              if (!it || !it.filename) return;
              const finalName = String(it.filename).split(/[\\/]/).pop();
              probe("dl saved as=" + finalName + " want=" + fname + " mime=" + (it.mime || ""));
              if (finalName !== fname && finalName.indexOf(fname.split(".").slice(0, -1).join(".")) !== 0) {
                say("已下载，但 Chrome 另存名为 " + finalName, "err");
              }
            });
          } catch (e) {}
        }, 1200);
      }
    } else {
      const a = document.createElement("a");
      a.href = url;
      a.download = fname;
      a.click();
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 20000);
  }
}

async function pullFile(f) {
  const name = baseName(f.path);
  if (f.size > dlMax()) {
    say("文件过大，跳过：" + name, "err");
    return;
  }
  say("手机上完成下载，正在取回：" + name);
  try {
    const b64 = String(await shell(`base64 "${f.path}" | tr -d '\\n'`)).replace(/\s+/g, "");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await saveToPC(name, bytes);
    say("已下载到电脑：" + name, "ok");
    probe("downloaded " + name + " " + bytes.length);
  } catch (e) {
    say("取回失败：" + name, "err");
    probe("pull fail " + (e && e.message));
  }
}

// 串行取回：一次只拉一个文件，避免并发把通道挤爆
const pullQueue = [];
let pulling = false;

function enqueuePull(f) {
  if (state.pullingPath === f.path || pullQueue.some((x) => x.path === f.path)) return;
  pullQueue.push(f);
  drainPullQueue();
}

async function drainPullQueue() {
  if (pulling) return;
  pulling = true;
  try {
    while (pullQueue.length && state.cfg.downloads) {
      const f = pullQueue.shift();
      state.pullingPath = f.path;
      try {
        await pullFile(f);
      } catch (e) {
        probe("pull queue fail " + (e && e.message));
      }
      state.pullingPath = "";
    }
  } finally {
    pullQueue.length = 0;
    pulling = false;
  }
}

async function pollDownloads() {
  if (!deviceReady() || !state.cfg.downloads) return;
  // 上一轮还没回来就跳过：大目录扫描可能超过一个间隔，叠着跑会把 USB 通道挤爆
  if (state.dlBusy) {
    probe("dl skip busy");
    return;
  }
  state.dlBusy = true;
  let skippedOld = 0;
  let since = 0;
  let list;
  // 连续失败（USB 掉线、命令超时）时降频，恢复后自动回到正常间隔
  if (state.dlSkip > 0) {
    state.dlSkip--;
    state.dlBusy = false;
    return;
  }
  try {
    list = await listRecentFiles();
  } catch (e) {
    state.dlFail = (state.dlFail || 0) + 1;
    if (state.dlFail >= 2) state.dlSkip = Math.min(6, state.dlFail);
    probe("dl scan fail " + (e && e.message) + " fails=" + state.dlFail);
    state.dlBusy = false;
    return;
  }
  state.dlFail = 0;
  try {
  const now = Date.now() / 1000;
  since = state.dlSince; // 手机时钟的"本次连接起点"
  for (const f of list) {
    if (DL_SKIP.test(f.path) || !f.size) continue;
    // 自己刚推进手机的：登记成"已见"，不排队。
    // 不拦这一步的话，"粘贴文件到手机"（尤其在 Download 目录）会被当成手机新下载的
    // 文件立刻取回电脑，浏览器再弹一次下载 —— 推上去又下回来。
    const push = state.pushed.get(f.path);
    if (push) {
      const fresh = Date.now() - push.at < 10 * 60 * 1000;
      // 大小还对得上 = 还是我们推的那份；大小变了说明用户在手机上覆盖过，放行
      if (fresh && push.size === f.size) {
        state.dlSeen.set(f.path, f.size + ":" + f.mtime);
        state.dlPending.delete(f.path);
        continue;
      }
      state.pushed.delete(f.path);
    }
    // 连接之前就有的文件：只登记，永不排队（留 10 秒容差给秒级取整）
    if (since && f.mtime < since - 10) {
      state.dlSeen.set(f.path, f.size + ":" + f.mtime);
      skippedOld++;
      continue;
    }
    const sig = f.size + ":" + f.mtime;
    const prev = state.dlSeen.get(f.path);
    if (prev === undefined) {
      state.dlSeen.set(f.path, sig);
      // 第一次扫描只登记，不追溯旧文件
      if (state.dlSeeded) state.dlPending.set(f.path, { size: f.size, mtime: f.mtime });
      continue;
    }
    if (prev !== sig) {
      // 同一个路径被重新写入（覆盖下载）：重新排队，等它写完
      state.dlSeen.set(f.path, sig);
      state.dlPending.set(f.path, { size: f.size, mtime: f.mtime });
      continue;
    }
    const pend = state.dlPending.get(f.path);
    if (!pend) continue;
    // 只用"连续几轮完全没变化"来确认写完：不能拿手机 mtime 和电脑时钟比。
    // 手机时钟比电脑快几秒时 now - mtime < 2 会永远成立，文件就永远卡在 pending。
    if (f.size !== pend.size || f.mtime !== pend.mtime) {
      pend.size = f.size;
      pend.mtime = f.mtime;
      pend.age = 0; // 还在写，重新计数
      continue;
    }
    pend.age = (pend.age || 0) + 1;
    if (pend.age < 1) continue; // 下一轮再确认一次
    if (pend.age === 4) {
      probe(`pend slow ${baseName(f.path)} size=${f.size} skew=${Math.round(now - f.mtime)}`);
    }
    state.dlPending.delete(f.path);
    enqueuePull(f);
  }

  // 已经从目录里消失的待取文件不必再等（被删/改名）
  const live = new Set(list.map((x) => x.path));
  for (const p of [...state.dlPending.keys()]) if (!live.has(p)) state.dlPending.delete(p);
  if (state.dlSeen.size > 2000) {
    state.dlSeen.clear();
    for (const x of list) state.dlSeen.set(x.path, x.size + ":" + x.mtime);
  }
  state.dlSeeded = true;
  } finally {
    state.dlBusy = false;
  }
  state.dlRounds++;
  if (state.dlRounds % 5 === 1) {
    probe(`dl poll n=${list.length} seen=${state.dlSeen.size} pend=${state.dlPending.size} q=${pullQueue.length} seeded=${state.dlSeeded} old=${skippedOld} since=${since || 0}`);
  }
}

// ---------- 桌面模式 ----------
async function forceDesktop(reload) {
  try {
    let reloaded = false;
    await withVisibleTab(async (cdp, page) => {
      const id = (page && page.id) || "unknown";
      const first = !state.desktopApplied.has(id);
      await applyEmulation(cdp);
      if (reload && first) {
        state.desktopApplied.add(id);
        if (state.desktopApplied.size > 500) state.desktopApplied.clear();
        await cdp.send("Page.reload", { ignoreCache: false });
        reloaded = true;
      }
    });
    probe("desktop applied reload=" + reloaded);
    return reloaded;
  } catch (e) {
    probe("forceDesktop fail " + (e && e.message));
    return false;
  }
}

async function seedTargets() {
  try {
    const service = await findService();
    if (!service) return;
    const list = await listTargets(() => adbDuplex(service));
    for (const t of list) if (t.type === "page") state.seen.add(t.id);
    if (state.seen.size > 500) state.seen.clear();
    probe("seed targets=" + state.seen.size);
  } catch (e) {}
}

async function watchNewTargets() {
  if (!state.open) return;
  try {
    const service = await findService();
    if (!service) return;
    const list = await listTargets(() => adbDuplex(service));
    const fresh = list.filter((t) => t.type === "page" && /^https?:|^about:/.test(t.url || "") && !state.seen.has(t.id));
    for (const t of fresh) {
      state.seen.add(t.id);
      if (!state.desktop) continue;
      let ws = null;
      try {
        ws = await WebSocket.connect(await adbDuplex(service), wsPathOf(t));
        const cdp = new Cdp(ws);
        const v = await cdp.send("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true });
        if (!v || !v.result || v.result.value !== "visible") continue;
        if (isDesktopUA(await readUA(cdp))) continue;
        await applyEmulation(cdp);
        await cdp.send("Page.reload", { ignoreCache: false });
        probe("new tab -> desktop " + t.id);
      } catch (e) {
        probe("watch tab fail " + (e && e.message));
      } finally {
        try {
          ws && ws.close();
        } catch {}
      }
    }
  } catch (e) {}
}

// ---------- 打开 / 关闭浏览器模式 ----------
// 开、关都是一串"有先后依赖"的手机侧操作（横屏 → 拉起浏览器 → 全屏 → 抓页面），
// 顺利时几秒，手机反应慢时十几秒。队列方案（一个 Promise 链）有个致命问题：
// 链上每一环都记着自己那个 want，用户点 5 下就真的排 5 次完整开关，几分钟后才轮完，
// 期间界面毫无反应，轮完后手机连着开开关关 —— 正是"点了几分钟才反应、然后疯狂切换"。
// 现在改成单飞 + 最新意图收敛：同一时刻最多一个流程在跑，期间所有点击只更新
// switchWant（最终想去哪），跑完再看一眼最新意图，需要补一次才补一次。点 N 下最多两趟。
let switchBusy = false;
let switchWant = null; // null = 没有待办意图；true/false = 用户最后想要的状态

// 一次开关最多等多久。超时只是"不再等它"，不会中断已经发出去的手机命令；
// 作用是保证 switchBusy 一定会被释放，不然界面会永久卡在"切换中"。
const ENTER_LIMIT_MS = 90 * 1000;
const EXIT_LIMIT_MS = 30 * 1000;
// 切换流程里的单条命令：settings / am 都是秒回的，超过这个时间就是手机没响应
const SWITCH_CMD_MS = 8 * 1000;

function withTimeout(p, ms, label) {
  if (!ms) return Promise.resolve(p);
  let t = 0;
  const guard = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error((label || "操作") + "超时，手机没有响应")), ms);
  });
  return Promise.race([Promise.resolve(p), guard]).finally(() => clearTimeout(t));
}

// ---------- 屏幕显示 / 锁屏 ----------
// 「Toggle Screen Display」的语义是"只关手机屏幕"：显示面板断电/熄屏，设备仍是 Awake，
// 不锁屏、不睡眠，唤醒后停在原来的界面 —— 这正是原版 setScreenPowerMode 的意图。有两条通道：
//   ① 显示面板电源（scrcpy setScreenPowerMode，走控制流）：只切面板，Android 的
//      wakefulness 保持 Awake，keyguard 不会出现，唤醒即回原界面。首选。
//   ② 系统电源事件（SLEEP / WAKEUP）：只有 ① 不可用时（兼容投屏没有 scrcpy 控制流）才用。
//      它是真正的睡眠，锁屏策略由手机自己决定，属于兜底而不是主路径。
// ① 唯一的副作用：面板关掉的这段时间里，前台 Activity 会被 pause，MIUI 桌面的图标层
// 可能停在未重绘的状态，唤醒后是一屏空桌面。所以关屏前、唤醒后各补一次"如果前台是桌面
// 就发一次 HOME"—— HOME 是幂等的，launcher 只是重新 resume 重绘，不会重启、不会清数据。
// 「锁屏」是独立按钮，只发电源键，语义就是"锁定设备"。
async function displayIsOn() {
  try {
    const out = String(await shell("dumpsys power | grep -E 'Display Power|mWakefulness='", SWITCH_CMD_MS));
    const d = out.match(/Display Power:\s*state=(\w+)/i);
    if (d) return d[1].toUpperCase() === "ON";
    const w = out.match(/mWakefulness=(\w+)/);
    if (w) return /^(Awake|Waking)$/i.test(w[1]);
  } catch (e) {
    probe("display state fail " + (e && e.message));
  }
  return null; // null = 问不出来，由调用方按"当前是亮的"处理
}

// 面板通道：交给原版组件实例里的 wvbPanelPower（它持有 scrcpy 控制流）。
// 返回 true = 已下发；null = 这条通道不可用（没有控制流 / 写不出去），由调用方兜底。
async function panelPower(on) {
  const pe = window.__pe;
  if (!pe || typeof pe.wvbPanelPower !== "function") return null;
  try {
    return await pe.wvbPanelPower(!!on);
  } catch (e) {
    return null;
  }
}

// 前台是不是桌面。dumpsys 这一行同时覆盖 AOSP（com.android.launcher3）与 MIUI（com.miui.home）。
async function foregroundIsLauncher() {
  try {
    const out = String(
      await shell("dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity'", SWITCH_CMD_MS)
    );
    return /launcher|\.home\//i.test(out);
  } catch (e) {
    return false;
  }
}

// 在桌面时补一次 HOME：让 launcher 重新走 resume / 重绘图标。
// 不在桌面时什么都不做 —— 绝不把用户从正在用的界面踢回桌面。
async function homeIfLauncher() {
  if (!(await foregroundIsLauncher())) return false;
  try {
    await shell("input keyevent 3", SWITCH_CMD_MS);
    return true;
  } catch (e) {
    return false;
  }
}

async function setDisplay(on) {
  if (!deviceReady()) return null;
  const cur = await displayIsOn();
  if (cur === on) return cur;
  // ① 主路径：只切显示面板，不睡眠、不锁屏
  const panel = await panelPower(on);
  if (panel === true) {
    // 面板切换后前台会被 pause 一轮；在桌面时补一次 HOME，桌面图标正常重绘
    await homeIfLauncher();
    return await displayIsOn();
  }
  // ② 兜底：没有控制通道（兼容投屏）时才走系统电源事件
  if (!on) {
    // SLEEP 是"进入睡眠"，幂等；部分 ROM 会拦，拦了就补一次 POWER
    try {
      await shell("input keyevent 223", SWITCH_CMD_MS);
    } catch (e) {}
    if ((await displayIsOn()) !== false) await shell("input keyevent 26", SWITCH_CMD_MS);
  } else {
    try {
      await shell("input keyevent 224", SWITCH_CMD_MS);
    } catch (e) {}
    if ((await displayIsOn()) !== true) await shell("input keyevent 26", SWITCH_CMD_MS);
    await homeIfLauncher(); // 睡眠唤醒后同样补一次桌面重绘
  }
  return await displayIsOn();
}

async function toggleDisplay() {
  if (!deviceReady()) {
    say("先连上手机再切换屏幕", "warn");
    return null;
  }
  const cur = await displayIsOn();
  const next = cur === null ? false : !cur; // 读不到状态时按"当前亮着"处理，先关
  let got = null;
  try {
    got = await setDisplay(next);
  } catch (e) {
    say("切换屏幕失败：" + ((e && e.message) || e), "err");
    return null;
  }
  const on = got === null ? next : got;
  say(on ? "手机屏幕已点亮" : "手机屏幕已关闭", "ok");
  return on;
}

// 连上手机时对齐一次：只负责"点亮"，不动锁屏状态（等价于原版连上时发的 NORMAL）
async function ensureDisplayOn() {
  if (!deviceReady()) return null;
  if ((await displayIsOn()) === true) return true;
  try {
    await setDisplay(true);
  } catch (e) {}
  return await displayIsOn();
}

// 锁屏：只发电源键
async function lockPhone() {
  if (!deviceReady()) {
    say("先连上手机再锁屏", "warn");
    return false;
  }
  try {
    await shell("input keyevent 26", SWITCH_CMD_MS);
    say("已发送电源键：手机已锁屏", "ok");
    return true;
  } catch (e) {
    say("锁屏失败：" + ((e && e.message) || e), "err");
    return false;
  }
}

// 原版工具栏的屏幕开关与「锁屏」都通过这里下发
window.__wvbDisplay = {
  state: displayIsOn,
  set: setDisplay,
  toggle: toggleDisplay,
  ensureOn: ensureDisplayOn,
  lock: lockPhone,
};

// ---------- 连接状态：拔线即断开 ----------
// 原版只在 USB 传输层监听 disconnect（用来 dispose 那条流），页面自己的状态和 pe.device
// 句柄都不会清。拔线后扩展仍以为连着：剪贴板、下载轮询继续发 shell，一路超时；侧栏按钮
// 也照旧可点。这里把页面级状态一起收掉，之后任何操作都被 deviceReady() 挡在门外。
function sameUsb(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return (
    a.vendorId === b.vendorId && a.productId === b.productId && (a.serialNumber || "") === (b.serialNumber || "")
  );
}

// 浏览器只在设备还插着的时候把它列出来；拔线后 getDevices() 里就没有了
async function devicePlugged(dev) {
  // 回归脚本里的桩设备没有 vendorId（真实 USBDevice 一定有）：不参与"在不在"判断，
  // 否则跑桩的时候会被自己的巡检当成拔线
  if (!dev || typeof dev.vendorId !== "number") return true;
  try {
    if (!navigator.usb || !navigator.usb.getDevices) return true;
    const list = await navigator.usb.getDevices();
    return list.some((d) => sameUsb(d, dev));
  } catch (e) {
    return true; // 查不出来就别误判成断开
  }
}

let linkBusy = false;

async function dropLink(why) {
  const pe = window.__pe;
  if (linkBusy || !pe || !pe.device || state.linkDown) return;
  linkBusy = true;
  try {
    state.linkDown = true;
    state.downDev = pe.device;
    probe("link down: " + why);
    // ① 先停掉扩展自己会反复发命令的后台任务
    state.bg = false;
    try {
      stopBackground();
    } catch (e) {}
    try {
      if (compatMirror && compatMirror.on) compatMirror.stop();
    } catch (e) {}
    // ② 浏览器模式不可能继续了（手机侧没有可还原的东西），直接落回镜像态
    if (state.open) {
      state.open = false;
      state.target = false;
      paintMode();
    }
    // ③ 借用原版「Disconnect」：状态归 disconnected，父组件收起侧栏，按钮全部失效
    const btn = [...document.querySelectorAll("aside button")].find((b) => /Disconnect/i.test(b.textContent || ""));
    if (btn) {
      try {
        btn.click();
      } catch (e) {}
    }
    // ④ 句柄作废：deviceReady() 立刻变 false
    try {
      pe.client && pe.client.close();
    } catch (e) {}
    try {
      pe.device && pe.device.close();
    } catch (e) {}
    pe.client = undefined;
    pe.device = undefined;
    syncChrome();
    say("手机已断开（USB 连接中断）：同步已停止，重新插线后再连一次", "warn");
  } finally {
    linkBusy = false;
  }
}

function watchUsbLink() {
  if (navigator.usb) {
    navigator.usb.addEventListener("disconnect", (e) => {
      const dev = window.__pe && window.__pe.device;
      if (!dev) return;
      if (e && e.device && !sameUsb(e.device, dev)) return;
      dropLink("usb disconnect").catch(() => {});
    });
    navigator.usb.addEventListener("connect", () => {
      state.linkDown = false;
      state.downDev = null;
    });
  }
  // 兜底：事件可能因为页面挂起、驱动异常漏掉，每 3 秒核对一次设备还在不在
  setInterval(() => {
    const pe = window.__pe;
    const dev = pe && pe.device;
    if (!dev) return;
    if (state.linkDown && (dev !== state.downDev || pe.client)) {
      state.linkDown = false; // 已经是另一次连接了
      state.downDev = null;
    }
    if (state.linkDown) return;
    devicePlugged(dev).then((ok) => {
      if (!ok) dropLink("usb unplugged").catch(() => {});
    });
  }, 3000);
}

// 退出浏览器模式要还原的四件事，全部拼成**一条** shell 命令一次发完。
// 每条 shell 都是一次"开流 → 执行 → 等 EOF → 关流"，串行发 4~9 条就是一两秒的卡顿
// （用户感觉到的"点关闭没反应"）。这些命令彼此没有依赖，用 `; ` 串起来语义完全一样。
function restoreCmds() {
  const cmds = [];
  // ① 旋转：只有我们真的改过才还（没进过横屏就完全不碰手机的旋转设置）
  if (state.landscape || state.rotPrev) {
    const prev = state.rotPrev;
    state.rotPrev = null;
    state.landscape = false;
    const acc = prev && prev.acc && prev.acc !== "null" ? prev.acc : "1";
    const rot = prev && prev.rot && prev.rot !== "null" ? prev.rot : "0";
    cmds.push("settings put system user_rotation " + rot);
    cmds.push("settings put system accelerometer_rotation " + acc);
  }
  // ② 全屏策略（policy_control）
  if (state.immersivePrev !== null) {
    const prev = state.immersivePrev;
    state.immersivePrev = null;
    cmds.push(!prev || prev === "null" ? "settings delete global policy_control" : "settings put global policy_control " + prev);
  }
  // ③ 软键盘（show_ime_with_hard_keyboard）
  if (state.imePrev !== null) {
    const prev = state.imePrev;
    state.imePrev = null;
    cmds.push(
      !prev || prev === "null"
        ? "settings delete secure show_ime_with_hard_keyboard"
        : "settings put secure show_ime_with_hard_keyboard " + prev
    );
  }
  // ④ 关掉手机上的浏览器：没有 root 只能 force-stop。只停"本次真正用的那个"和
  //    两个主包 —— 原来把 9 个通道全 force-stop 一遍，其中 7 个根本没在跑
  const pkgs = [];
  for (const p of [state.browserPkg, ...PRIMARY_PKGS]) if (p && !pkgs.includes(p)) pkgs.push(p);
  for (const p of pkgs) cmds.push("am force-stop " + p);
  // 会话缓存一起作废：下次进浏览器模式要重新发现端口
  state.service = null;
  state.svcAt = 0;
  state.browserPkg = "";
  dropLive();
  return cmds;
}

async function restorePhone() {
  const cmds = restoreCmds();
  if (!cmds.length) return false;
  try {
    await shell(cmds.join("; "), SWITCH_CMD_MS);
    probe("restore one-shot " + cmds.length + " cmds");
    return true;
  } catch (e) {
    probe("restore fail " + (e && e.message));
    return false;
  }
}

// 开启：① 收起 File Manager → ② 先横屏 → ③ 再拉起手机浏览器 → ④ 全屏 + 抑制软键盘
async function enterBrowserMode() {
  // state.target 由 pumpSwitch 统一维护：这里再写会把用户中途改的意图盖掉
  state.open = true;
  clearManualSize(); // 浏览器模式是横屏全屏，镜像的手拖尺寸不再适用
  // 输入法不再按模式切换：ADBKeyboard 由工具条开关统一控制
  syncChrome();
  startBackground();
  say("正在连接手机浏览器…");

  // ① 先收起 File Manager，避免文件表格压住画面
  collapseFileManager();

  // ② 先横屏：手机转过去之后浏览器才起来，一起手就是横屏
  //    （原来是先拉起浏览器、再旋转，浏览器会按竖屏渲染一帧再转，画面明显抖一下）
  await setLandscape(true);

  // ③ 拉起 / 接管手机浏览器
  let svc = null;
  try {
    svc = await launchService();
  } catch (e) {
    probe("launch fail " + (e && e.message));
  }
  if (!svc) {
    state.open = false;
    // 浏览器没起来：把刚转过去的横屏还回去，不留"手机横着、浏览器没开"的半截状态
    await setLandscape(false);
    syncChrome();
    say("手机上没找到可用的浏览器（Edge 或 Chrome 都行，先在手机上打开一次）", "err");
    return;
  }
  collapseSidePanels(); // 继续延迟收起，防止 Vue 稍后重渲染把面板弹回来

  // ④ 全屏策略要写实际在用的包名，所以只能排在浏览器之后
  await setImmersive(true);
  await setImeSuppress(true);

  await seedTargets();
  const reloaded = await forceDesktop(true);
  if (reloaded) setTimeout(() => setZoom(state.zoom).catch(() => {}), 1200);
  clearInterval(state.watchTimer);
  state.watchTimer = setInterval(watchNewTargets, 2500);
  const url = await currentUrl().catch(() => "");
  if (url) ui.url.value = url;

  paintMode();
  syncChrome();
  // 进浏览器模式就把焦点放进输入框：这是唯一能输入中文的地方
  setTimeout(() => focusKbd("browser"), 0);
  say("就绪：手机上正常浏览，Ctrl+C / Ctrl+V 与手机互通", "ok");
}

// 关闭：界面先回到镜像模式（不等手机），手机侧一条命令还原
// （Home Bar 不进这条流程：扩展现在压根不碰它，原版默认就是关的）
async function exitBrowserMode() {
  state.open = false;
  clearManualSize();
  clearInterval(state.fmWatch);
  state.fmWatch = 0;
  clearInterval(state.watchTimer);
  state.watchTimer = 0;

  // 界面先落地：用户点"关闭"立刻看到画面回到镜像模式，不用等手机那边的往返
  ui.url.value = "";
  paintMode();
  syncChrome();
  setTimeout(() => focusKbd("exit"), 0);
  say("已退出浏览器模式，正在还原手机…");

  await restorePhone();
  say("已退出浏览器模式，手机已恢复默认状态", "ok");
}

// 图标点一下 = 翻转"最终想去哪"。这里只做两件事：记下意图、把界面（图标 / 加载态）
// 立刻刷新；真正的手机操作由 pumpSwitch 单飞执行。
// 注意不要把 want 当成"这一趟要做什么"直接排进队列 —— 那正是连点会排 N 趟的根源。
function setOpen(open) {
  const want = !!open;
  if (want === state.target) {
    // 同一个意图反复点（连点偶数次会回到原值）不重复触发
    return Promise.resolve();
  }
  state.target = want;
  switchWant = want;
  syncChrome();
  return pumpSwitch();
}

// 驱动开关，直到"实际状态"追上"最新意图"。同一时刻只会有一趟在跑。
async function pumpSwitch() {
  if (switchBusy) return; // 在跑的这趟结束时会自己再看一眼 switchWant
  if (!deviceReady()) {
    // 打开：没手机就没法开，意图撤回，别让按钮一直显示"想开"
    if (state.target) {
      state.target = false;
      syncChrome();
      say("手机还没连上，先连设备再开浏览器模式", "warn");
      return;
    }
    // 关闭：手机已经不在了，界面直接落地（手机侧没有可还原的东西）
    if (!state.open) {
      state.target = false;
      syncChrome();
      return;
    }
    state.open = false;
    state.target = false;
    clearInterval(state.watchTimer);
    state.watchTimer = 0;
    paintMode();
    syncChrome();
    say("手机已断开，已退出浏览器模式", "warn");
    return;
  }
  switchBusy = true;
  setSwitchPending(true);
  try {
    for (;;) {
      const want = switchWant;
      switchWant = null;
      if (want === null || want === state.open) break;

      // 真正跑了几趟，只给诊断用：连点 N 下这里应该只涨 1（或 2），不是 N
      state.switchPass = (state.switchPass || 0) + 1;
      const pass = { want, at: Date.now() };
      probe("switch pass #" + state.switchPass + " -> " + (want ? "open" : "close"));
      try {
        await withTimeout(
          want ? enterBrowserMode() : exitBrowserMode(),
          want ? ENTER_LIMIT_MS : EXIT_LIMIT_MS,
          want ? "进入浏览器模式" : "退出浏览器模式"
        );
        state.switchMs = Date.now() - pass.at;
      } catch (e) {
        const msg = (e && e.message) || String(e);
        probe("switch abort " + msg);
        // 超时 / 异常：界面必须回到真实状态，别停在"一半开一半关"
        state.open = false;
        state.target = false;
        clearInterval(state.watchTimer);
        state.watchTimer = 0;
        paintMode();
        syncChrome();
        say((want ? "进入" : "退出") + "浏览器模式超时：" + msg + "，请检查 USB 连接后重试", "err");
        if (want) {
          // 进到一半失败：把已经改过的横屏 / 全屏还回去（不 await，别再堵住这一趟）
          setLandscape(false).catch(() => {});
        } else {
          restorePhone().catch(() => {});
        }
      }

      // 这一趟没达成目的（比如手机上没有浏览器）：不要立刻无限重试，
      // 把同向的待办意图吞掉，等用户下一次点击
      const ok = want ? state.open === true : state.open === false;
      if (!ok && switchWant === want) switchWant = null;
    }
  } finally {
    switchBusy = false;
    switchWant = null;
    state.target = state.open;
    setSwitchPending(false);
    syncChrome();
  }
}

// 切换期间的按钮态：还能点（点了就是改主意），但要看得出"正在处理"。
// data-pending 落在原版渲染出来的那个 button 上（按 data-wvb-name 认人）。
function setSwitchPending(on) {
  const b = document.querySelector('aside [data-wvb-name="Web Browser"]');
  if (!b) return;
  if (on) b.dataset.pending = "1";
  else delete b.dataset.pending;
}

async function currentUrl() {
  return withVisibleTab(async (cdp) => {
    const r = await cdp.send("Runtime.evaluate", { expression: "location.href", returnByValue: true });
    return (r.result && r.result.value) || "";
  });
}

// ---------- 动作 ----------
async function guarded(label, fn) {
  if (state.busy) {
    say("上一个操作还没结束，稍等一下");
    return;
  }
  state.busy = true;
  state.busyAt = Date.now();
  say(label + "…");
  // 看门狗：万一底层卡住（USB 掉线等），不要让按钮永久失效
  const watchdog = setTimeout(() => {
    if (Date.now() - state.busyAt > 25000) {
      state.busy = false;
      probe("busy watchdog " + label);
    }
  }, 26000);
  try {
    await fn();
  } catch (e) {
    say(label + "失败：" + ((e && e.message) || e), "err");
    probe(label + " fail " + (e && e.message));
  } finally {
    clearTimeout(watchdog);
    state.busy = false;
  }
}

ui.go.addEventListener("click", () => {
  const raw = ui.url.value.trim();
  if (!raw) return;
  const url = /^[a-z]+:\/\//i.test(raw) ? raw : "https://" + raw.replace(/^\/+/, "");
  guarded("打开", async () => {
    await shell(`am start -a android.intent.action.VIEW -d "${url}"`).catch(async () => {
      await shell(`am start -a android.intent.action.VIEW -d "${url}" -p com.microsoft.emmx`);
    });
    say("已在手机上打开", "ok");
  });
});
ui.url.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") ui.go.click();
});

ui.copy.addEventListener("click", () =>
  guarded("复制正文", async () => {
    const text = await withVisibleTab(async (cdp) => {
      const r = await cdp.send("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true });
      return (r.result && r.result.value) || "";
    });
    await navigator.clipboard.writeText(text);
    say(`已复制 ${text.length} 字`, "ok");
  })
);

ui.back.addEventListener("click", () =>
  guarded("后退", async () => {
    await withVisibleTab(async (cdp) => cdp.send("Runtime.evaluate", { expression: "history.back()" }));
    say("已后退", "ok");
  })
);
ui.fwd.addEventListener("click", () =>
  guarded("前进", async () => {
    await withVisibleTab(async (cdp) => cdp.send("Runtime.evaluate", { expression: "history.forward()" }));
    say("已前进", "ok");
  })
);
ui.reload.addEventListener("click", () =>
  guarded("刷新", async () => {
    await withVisibleTab(async (cdp) => cdp.send("Page.reload", { ignoreCache: true }));
    say("已刷新", "ok");
  })
);

ui.close.addEventListener("click", () => setOpen(false));

// ---------- 桌面 / 手机、横竖屏、缩放 ----------
function paintMode() {
  ui.mode.textContent = state.desktop ? "桌面" : "手机";
  ui.mode.dataset.on = state.desktop ? "1" : "0";
  ui.orient.textContent = state.landscape ? "横屏" : "竖屏";
  ui.orient.dataset.on = state.landscape ? "1" : "0";
  // 镜像模式那个按钮显示的是"当前方向"，和浏览器模式那个一致
  if (ui.rot) {
    ui.rot.textContent = state.landscape ? "横屏" : "竖屏";
    ui.rot.dataset.on = state.landscape ? "1" : "0";
  }
  ui.zval.textContent = Math.round(state.zoom * 100) + "%";
}

ui.mode.addEventListener("click", () =>
  guarded("切换模式", async () => {
    state.desktop = !state.desktop;
    paintMode();
    await withVisibleTab(async (cdp) => {
      await applyEmulation(cdp);
      await cdp.send("Page.reload", { ignoreCache: false });
    });
    say(state.desktop ? "已切到桌面模式（重新加载）" : "已切到手机模式（重新加载）", "ok");
  })
);

ui.orient.addEventListener("click", () =>
  guarded("切换方向", async () => {
    await setLandscape(!state.landscape);
    paintMode();
    say(state.landscape ? "已切到横屏" : "已切到竖屏", "ok");
  })
);

// 镜像（普通）模式的横竖屏按钮。只动手机的 user_rotation，画面尺寸仍交给可用空间算：
// 横屏后视频是宽的，而文件面板会吃掉一半多宽度（实测 967 里占 563），画面只剩 300 多像素，
// 所以横屏时顺手把文件面板收起，让画面回到 800+ 宽；竖屏宽度本来只到操作栏那么宽，不用动。
ui.rot.addEventListener("click", () =>
  guarded("切换方向", async () => {
    if (!deviceReady()) {
      say("先连上手机再切方向", "warn");
      return;
    }
    const next = !state.landscape;
    await setLandscape(next);
    paintMode();
    clearManualSize(); // 方向变了，手拖的尺寸不再适用
    if (next) collapseFileManager();
    // 手机转过去 → 视频尺寸变化 → 原版会重算一次；这里再补几次，兜住面板收起的延迟
    [300, 1200, 2400].forEach((ms) =>
      setTimeout(() => {
        try {
          syncPortraitWidth();
        } catch (e) {}
      }, ms)
    );
    say(next ? "已切到横屏" : "已切到竖屏", "ok");
  })
);

async function setZoom(next) {
  const prev = state.zoom;
  const z = Math.max(0.1, Math.min(2, Math.round(next * 100) / 100));
  state.zoom = z;
  paintMode();
  try {
    await withVisibleTab(async (cdp) => {
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: z });
    });
    say("页面缩放 " + Math.round(z * 100) + "%", "ok");
  } catch (e) {
    state.zoom = prev;
    paintMode();
    throw new Error("这台手机不支持页面缩放");
  }
}
ui.zout.addEventListener("click", () => guarded("缩小", () => setZoom(state.zoom - 0.1)));
ui.zin.addEventListener("click", () => guarded("放大", () => setZoom(state.zoom + 0.1)));

// ---------- 输入框：唯一的中文 / 文字入口（两种模式共用） ----------
// 这块踩过的坑，改之前先读完：
//  ① 输入框只是"输入法宿主"，不存内容：文字一提交就清空，value 不参与按键判断。
//     以前 Backspace 要先看"框里有没有字"才决定发给手机，路径一分叉就会变成
//     "有焦点时退格删不掉"（框里残留一个字，删的是本地，手机那边什么都没发生）。
//  ② 组合中（拼音还没上屏）一个键都不拦：这时 Backspace 归输入法，删的是拼音。
//     但组合状态必须在失焦时复位 —— 否则一次意外失焦就让 composing 永久为 true，
//     之后所有 keydown/input 都被 return 掉：退格没反应、文字也发不出去。
//  ③ 焦点必须稳：没有焦点 = 输入法没有宿主 = 打不出中文。而原版会在鼠标移进
//     画面时 canvas.focus() 把焦点抢走，所以这里有一整套"抢回来"的逻辑。
//  ④ 焦点在输入框里时，Ctrl+A/C/V 仍然算"对手机操作"（见下面的快捷键段）。
let composing = false;

// 把框里的内容作为一次提交发出去，并立刻清空（失败再放回来，避免吞字）。
// 只认 value，不认事件里的 data：键盘、输入法上屏、粘贴走的都是这一条。
// 发送串行化：每个字都要过一次 shell/广播，并发发会乱序（"你好"变成"好你"）。
let kbdChain = Promise.resolve();
function flushKbd() {
  const text = ui.kbd.value;
  if (!text) return;
  ui.kbd.value = "";
  kbdChain = kbdChain
    .then(() => sendText(text))
    .then(
      (ok) => {
        if (!ok && !ui.kbd.value) ui.kbd.value = text;
      },
      () => {}
    );
}

// 输入框可见吗？（镜像模式下没装 ADBKeyboard 时整组是隐藏的，隐藏时抢焦点没意义）
function kbdVisible() {
  return !!ui.kbd.offsetParent;
}

// 用户正在填的其它字段（URL 栏、设置项）：这时候不能抢焦点
function localFieldFocused() {
  const a = document.activeElement;
  if (!a || a === document.body || a === ui.kbd) return false;
  const t = a.tagName;
  return t === "INPUT" || t === "TEXTAREA" || t === "SELECT" || !!a.isContentEditable;
}

function focusKbd(why) {
  if (!kbdVisible()) return false;
  if (localFieldFocused()) return false;
  if (document.activeElement === ui.kbd) return true;
  try {
    ui.kbd.focus({ preventScroll: true });
    const n = ui.kbd.value.length;
    ui.kbd.setSelectionRange(n, n); // 光标放到末尾，别插到中间
  } catch (e) {}
  if (why !== "keep") probe("kbd focus " + why);
  return document.activeElement === ui.kbd;
}

// 组合开始 / 结束：只有上屏（commit）才发给手机
let commitSent = false; // 本次组合的上屏文字是不是已经由 input 事件发出去了
ui.kbd.addEventListener("compositionstart", () => {
  composing = true;
  commitSent = false;
});
ui.kbd.addEventListener("compositionend", (e) => {
  composing = false;
  const data = e.data || "";
  // 上屏文字的落点有两种顺序（input 先到 / compositionend 先到），也可能有的输入法
  // 压根不把结果写进 value —— 所以下一拍统一收尾：value 有就用 value，
  // 没有就用 compositionend 带的 data，且只发一次。
  setTimeout(() => {
    if (commitSent) return;
    // 上屏文字以 compositionend 的 data 为准：没等到 input 事件时，value 里可能
    // 还留着拼音（preedit），直接读会发错内容。
    if (data) ui.kbd.value = data;
    flushKbd();
    commitSent = true;
  }, 0);
});

// 文字：键盘、输入法上屏、粘贴，统一从 value 里取一次、发一次
ui.kbd.addEventListener("input", (e) => {
  if (composing) return; // 组合过程中的拼音不发
  const type = e.inputType || "";
  if (type.indexOf("delete") === 0) {
    // 没有 keydown 的删除（输入法自己删的本地残留）：只清本地，别往手机重复发
    ui.kbd.value = "";
    return;
  }
  flushKbd();
  commitSent = true;
});

// 按键：编辑键一律拦下来直接打到手机。框里永远是空的，所以"永远删得掉"。
ui.kbd.addEventListener("keydown", (e) => {
  if (composing || e.isComposing) return; // 组合中交给输入法
  const k = e.key;
  if (k === "Backspace") {
    e.preventDefault();
    e.stopPropagation();
    if (ui.kbd.value) {
      // 只有"没送出去的残留"（发送失败回滚）才在本地删，不往手机重复发
      ui.kbd.value = ui.kbd.value.slice(0, -1);
      return;
    }
    sendKey("Backspace");
    return;
  }
  if (k === "Enter" || k === "Tab" || k === "Escape" || k === "Delete" || /^Arrow/.test(k)) {
    e.preventDefault();
    e.stopPropagation();
    sendKey(k);
  }
});

// 失焦：先复位组合状态（否则 composing 卡住会吞掉之后所有按键），再判断要不要抢回来。
// 抢走焦点的是画面 / 按钮 → 收回来；用户主动去填 URL 栏、设置项 → 不抢。
ui.kbd.addEventListener("blur", () => {
  composing = false;
  setTimeout(() => {
    if (!localFieldFocused()) focusKbd("keep");
  }, 0);
});

// ---------- Ctrl+A / Ctrl+C / Ctrl+V：全部变成"手机上真的按了一次组合键" ----------
// 之前 Ctrl+C 走 CDP 读页面选区、Ctrl+A 走 CDP 里 execCommand，镜像模式没有 CDP 就必然失败
// （Ctrl+A 表现为完全没反应）。现在统一成一条通道，两种模式一致：
//   ① scrcpy 控制流带 metaState（等价按实体键）
//   ② ADBKeyboard 的 mcode（metaState,keycode）——它已经是常驻输入法
//   ③ input keycombination（Android 11+ 的通用兜底）
const META_CTRL = 4096;
const KC_A = 29;
const KC_C = 31;
const KC_V = 50;
const KC_CTRL_LEFT = 113;

async function keyCombo(keyCode, meta = META_CTRL) {
  const c = window.__pe && window.__pe.client;
  if (c && typeof c.injectKeyCode === "function") {
    try {
      await c.injectKeyCode({ action: 0, keyCode, metaState: meta, repeat: 0 });
      await c.injectKeyCode({ action: 1, keyCode, metaState: meta, repeat: 0 });
      return true;
    } catch (e) {
      probe("combo inject fail " + (e && e.message));
    }
  }
  if (imeReady || imeOn()) {
    try {
      const out = await shell(`am broadcast -a ADB_INPUT_TEXT --es mcode '${meta},${keyCode}'`);
      if (/Broadcast completed/i.test(out)) return true;
    } catch (e) {
      probe("combo mcode fail " + (e && e.message));
    }
  }
  try {
    await shell(`input keycombination ${KC_CTRL_LEFT} ${keyCode}`);
    return true;
  } catch (e) {
    probe("combo shell fail " + (e && e.message));
  }
  return false;
}

// Ctrl+C：让手机自己复制，再由剪贴板同步把内容带回电脑
async function copyPhoneSelection() {
  if (!(await keyCombo(KC_C))) throw new Error("手机上没接受 Ctrl+C");
  if (!state.cfg.clipboard) {
    say("已在手机上按 Ctrl+C（剪贴板同步关着，内容不会自动到电脑）", "ok");
    return;
  }
  say("已在手机上按 Ctrl+C，选中内容稍后自动同步到电脑剪贴板", "ok");
}

// Ctrl+A：全选手机上的输入框内容 / 页面文字
async function selectAllOnPhone() {
  if (!(await keyCombo(KC_A))) throw new Error("手机上没接受 Ctrl+A");
  say("已在手机上按 Ctrl+A（全选），接着按 Ctrl+C 就能取回电脑", "ok");
}

async function pasteToPhone() {
  let text = "";
  try {
    text = navigator.clipboard && navigator.clipboard.readText ? await navigator.clipboard.readText() : "";
  } catch (e) {
    probe("readClip fail " + (e && e.message));
  }
  if (!text) return say("电脑剪贴板是空的");
  await sendText(text);
}

ui.cp.addEventListener("click", () => guarded("复制", copyPhoneSelection));
ui.ps.addEventListener("click", () => guarded("粘贴", pasteToPhone));

// ADB 键盘开关：两种模式都显示。开着就一直用 ADBKeyboard，关掉把原来的输入法还回去。
ui.ime.addEventListener("click", () => {
  if (!deviceReady()) return say("先连上手机再切换输入法");
  if (!state.cfg.imeOn && !imeUsable()) {
    const i = imeInfo;
    if (i && i.broken) return say(`ADBKeyboard ${i.version} 在 Android ${i.sdk} 上收不到广播：请换 v2.5-dev`, "err");
    return say("手机上没装 ADBKeyboard：装好后再打开这个开关", "err");
  }
  state.cfg.imeOn = !state.cfg.imeOn;
  persistCfg();
  syncChrome();
  guarded("切换 ADB 键盘", async () => {
    await applyImeMode("toolbar");
    say(state.cfg.imeOn ? "已切到 ADBKeyboard 并保持" : "已关闭：输入法还回你原来那个", "ok");
  });
});

window.addEventListener(
  "keydown",
  (e) => {
    if (!deviceReady()) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const t = e.target;
    // 输入框是我们自己的代理，不是"本地字段"：焦点在它里面时，Ctrl+A/C/V 仍然是
    // 对手机操作。只有 URL 栏、设置项这种真正的本地输入才交还给浏览器。
    const inKbd = !!(t && t.closest && t.closest("#wvb-kbd"));
    const inField = !inKbd && !!(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable));
    const k = (e.key || "").toLowerCase();
    if (k === "c" && !inField) {
      // 扩展页面上有本地选区时交给浏览器自己复制
      if (String(window.getSelection ? window.getSelection().toString() : "")) return;
      e.preventDefault();
      e.stopPropagation();
      guarded("复制", copyPhoneSelection);
    } else if (k === "v" && inKbd) {
      // 输入框里按 Ctrl+V：直接让浏览器原生粘进来。文字会触发 input 事件 →
      // flushKbd() 发进手机（只发一次，不用再走 pasteToPhone，否则会贴两遍）；
      // 剪贴板是文件时没有文字插入，照样由 filePush 的 paste 监听接管。
      return;
    } else if (k === "v" && !inField) {
      // 剪贴板里可能是文件，也可能只是文字。这里不能先 preventDefault —— 那样浏览器
      // 就不再派发 paste 事件，文件就送不出去了。改成"先让 paste 走一遍"：
      // 文件那条链会 pasteToken++，一个 task 后这里发现被作废就什么都不做；
      // 没人接管说明剪贴板是纯文字，再按老路子把文字打进手机。
      const mine = ++pasteToken;
      setTimeout(() => {
        if (mine !== pasteToken) return;
        guarded("粘贴", pasteToPhone);
      }, 0);
    } else if (k === "a" && !inField) {
      e.preventDefault();
      e.stopPropagation();
      guarded("全选", selectAllOnPhone);
    }
  },
  true
);


// ---------- 设置弹窗 ----------
let settingsEl = null;
let fields = null;

const num = (v, min, max, dflt) => {
  const n = Number(v);
  if (!isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
};

function bindSettings() {
  if (settingsEl) return settingsEl;
  const el = byId("wvb-settings");
  settingsEl = el;
  fields = {
    dirs: byId("wvb-dirs"),
    clipboard: byId("wvb-clipboard"),
    downloads: byId("wvb-downloads"),
    maxMB: byId("wvb-maxmb"),
    days: byId("wvb-days"),
    scanSec: byId("wvb-scansec"),
    landscape: byId("wvb-landscape"),
    immersive: byId("wvb-immersive"),
    desktop: byId("wvb-desktop"),
    zoom: byId("wvb-zoom"),
    compat: byId("wvb-compat"),
    browser: byId("wvb-browser"),
    dir: byId("wvb-dir"),
    imeOn: byId("wvb-imeon"),
  };

  el.addEventListener("mousedown", (e) => {
    if (e.target === el) closeSettings();
  });

  byId("wvb-dlcheck").addEventListener("click", () =>
    guarded("下载自检", async () => {
      if (!deviceReady()) throw new Error("手机未连接");
      const list = await listRecentFiles();
      if (!list.length) {
        const dirs = cfgDirs().map((d) => `"${d}"`).join(" ");
        const raw = String(await shell(`ls -l ${dirs} 2>&1 | head -20`)).trim();
        probe("selfcheck empty ls=" + raw.replace(/\n/g, " ; ").slice(0, 400));
        say(`自检：最近 ${state.cfg.days} 天内没扫到文件（看控制台日志里的 ls 输出）`, "err");
        return;
      }
      const newest = list[0];
      probe("selfcheck ok n=" + list.length + " newest=" + newest.path);
      say(`自检：扫到 ${list.length} 个文件（只有连接后新增的会自动回传），最新 ${baseName(newest.path)} ${Math.round(newest.size / 1024)}KB`, "ok");
    })
  );
  byId("wvb-reset").addEventListener("click", () => fillSettings({ ...DEFAULT_CFG }));
  const keyBtn = byId("wvb-keyreset");
  if (keyBtn)
    keyBtn.addEventListener("click", async () => {
      keyBtn.disabled = true;
      try {
        await resetAdbKey();
        await refreshKeyRow();
        say("已换新密钥：下一轮连接手机会再问一次授权，之后不再问", "ok");
      } catch (e) {
        say("重置密钥失败：" + ((e && e.message) || e), "err");
      } finally {
        keyBtn.disabled = false;
      }
    });
  byId("wvb-cancel").addEventListener("click", () => closeSettings());
  byId("wvb-save").addEventListener("click", () => {
    const f = fields;
    state.cfg = normalizeCfg({
      dirs: f.dirs.value,
      clipboard: f.clipboard.checked,
      downloads: f.downloads.checked,
      maxMB: f.maxMB.value,
      days: f.days.value,
      scanSec: f.scanSec.value,
      landscape: f.landscape.checked,
      immersive: f.immersive.checked,
      desktop: f.desktop.checked,
      zoom: f.zoom.value,
      compat: f.compat.value,
      browser: f.browser.value,
      dir: f.dir.value,
      imeOn: f.imeOn.checked,
    });
    persistCfg();
    applyCfg();
    closeSettings();
    say("设置已保存", "ok");
    probe("cfg saved dirs=" + cfgDirs().join(",") + " clip=" + state.cfg.clipboard + " dl=" + state.cfg.downloads);
  });

  // Esc 关闭（只在弹窗打开时生效，不影响快捷键）
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !settingsEl || settingsEl.dataset.open !== "1") return;
      e.preventDefault();
      e.stopPropagation();
      closeSettings();
    },
    true
  );
  return el;
}

function buildSettings() {
  return bindSettings();
}

function fillSettings(cfg) {
  if (!fields) buildSettings();
  fields.dirs.value = String(cfg.dirs || "");
  fields.clipboard.checked = !!cfg.clipboard;
  fields.downloads.checked = !!cfg.downloads;
  fields.maxMB.value = cfg.maxMB;
  fields.days.value = cfg.days;
  fields.scanSec.value = cfg.scanSec;
  fields.landscape.checked = !!cfg.landscape;
  fields.immersive.checked = !!cfg.immersive;
  fields.desktop.checked = !!cfg.desktop;
  fields.zoom.value = cfg.zoom;
  fields.compat.value = cfg.compat || "auto";
  fields.browser.value = cfg.browser || "auto";
  fields.dir.value = cfg.dir === "right" ? "right" : "left";
  fields.imeOn.checked = !!cfg.imeOn;
}

function openSettings() {
  buildSettings();
  fillSettings(state.cfg);
  settingsEl.dataset.open = "1";
  refreshKeyRow();
  probe("settings open");
}

// 设置里那行"电脑密钥"：编号不变 = 手机不会再问
async function refreshKeyRow() {
  const el = byId("wvb-keyid");
  if (!el) return;
  const s = adbKeyStatus();
  if (!s.id) {
    el.textContent = "—";
    return;
  }
  const t = s.created ? new Date(s.created).toLocaleDateString() : "";
  el.textContent = s.id + (t ? " · 生成于 " + t : "");
}

function closeSettings() {
  if (settingsEl) delete settingsEl.dataset.open;
}

// ---------- 配置读写 ----------
function persistCfg() {
  try {
    chrome.storage.local.set({ wvbCfg: state.cfg });
  } catch (e) {
    probe("cfg save fail " + (e && e.message));
  }
}

function normalizeCfg(raw) {
  const c = { ...DEFAULT_CFG, ...(raw || {}) };
  c.dirs = String(c.dirs || "").trim() || DEFAULT_CFG.dirs;
  c.clipboard = !!c.clipboard;
  c.downloads = !!c.downloads;
  c.landscape = !!c.landscape;
  c.immersive = !!c.immersive;
  c.desktop = !!c.desktop;
  c.maxMB = num(c.maxMB, 1, 2048, DEFAULT_CFG.maxMB);
  c.days = num(c.days, 1, 30, DEFAULT_CFG.days);
  c.scanSec = num(c.scanSec, 2, 120, DEFAULT_CFG.scanSec);
  c.zoom = num(c.zoom, 10, 200, DEFAULT_CFG.zoom);
  c.compat = ["auto", "on", "off"].includes(c.compat) ? c.compat : DEFAULT_CFG.compat;
  c.browser = ["auto", "edge", "chrome"].includes(c.browser) ? c.browser : DEFAULT_CFG.browser;
  c.dir = c.dir === "right" ? "right" : "left";
  // 老配置里叫 imeAuto（聚焦切换），迁移成 imeOn（常驻）；缺省视为开
  if (c.imeOn === undefined) c.imeOn = c.imeAuto !== false;
  c.imeOn = !!c.imeOn;
  delete c.imeAuto;
  return c;
}

function applyCfg() {
  state.desktop = !!state.cfg.desktop;
  applyDir();
  state.zoom = Math.min(2, Math.max(0.1, (Number(state.cfg.zoom) || 50) / 100));
  paintMode();
  // 投屏方式变了：重新判定一次（off 时立刻收掉兼容投屏）
  state.compatSdk = 0;
  if (state.cfg.compat === "off" && compatMirror && compatMirror.on) compatMirror.stop();
  // 换了浏览器偏好：上次的包名与端口缓存都不再可信
  if (state.browserPref !== state.cfg.browser) {
    state.browserPref = state.cfg.browser;
    state.browserPkg = "";
    state.service = null;
    state.svcAt = 0;
    dropLive();
    probe("browser pref " + state.cfg.browser);
  }
  // 输入法开关可能变了：重新探测并让手机跟上（切过去 / 还回去）
  imeAt = 0;
  imeSig = "";
  applyImeMode("cfg").catch(() => {});
  if (state.bg) startBackground(); // 按新间隔/开关重起定时器
}

// 页面排布方向：值只交给原版（index.js 里的 wd ref），容器 class 由 Vue 重新渲染，
// 这里不碰任何 DOM、不搬节点。localStorage 同步一份，页面下次加载时原版一上来就是对的。
function applyDir() {
  const dir = state.cfg.dir === "right" ? "right" : "left";
  try {
    localStorage.wvbDir = dir;
  } catch (e) {}
  // 原版拖拽要按方向决定"宽度从哪条边量"：居左量左边界，居右量右边界
  window.__wvbDir = dir;
  const fn = window.__wvbSetDir;
  if (typeof fn === "function") {
    try {
      fn(dir);
    } catch (e) {
      probe("layout dir fail " + (e && e.message));
    }
  }
  // 方向一变，之前手拖的尺寸就不合适了，重新按新方向的可用空间排
  clearManualSize();
  probe("layout dir=" + dir);
}

function loadCfg() {
  try {
    chrome.storage.local.get("wvbCfg", (v) => {
      state.cfg = normalizeCfg((v && v.wvbCfg) || {});
      applyCfg();
      probe("cfg loaded dirs=" + cfgDirs().length);
    });
  } catch (e) {
    applyCfg();
  }
}

// ---------- 兼容投屏：Android 16+ 内置投屏（scrcpy 1.24）起不来时兜底 ----------
// 内置 scrcpy-server 是 1.x 协议，Android 16 移除了 SurfaceControl.createDisplay，
// 服务端直接退出 → 只有黑屏。检测到 API ≥ 36 就切到 screencap 轮询。
let compatMirror = null;

// 内置画布没建出来时，兼容浮层用"画面那一列"的区域（不含已让给操作栏的部分）
function compatRect() {
  const r = stageRect();
  if (!r) return null;
  // 操作栏现在贴在画面下沿（在它上面是画面、下面是状态行），所以浮层的下边界
  // 就是停靠位的上沿，而不是像以前那样从操作栏的下沿开始算
  const dock = dockHost();
  const bottom = dock && dock.offsetParent ? Math.min(r.bottom, dock.getBoundingClientRect().top) : r.bottom;
  return { left: r.left, top: r.top, width: r.width, height: Math.max(120, bottom - r.top) };
}

function startCompat(sdk) {
  if (!compatMirror) {
    compatMirror = createCompatMirror({
      shell,
      adbDuplex,
      mirrorCanvas,
      fallbackRect: compatRect,
      onStatus: (m, t) => say(m, t),
    });
  }
  compatMirror.start();
  say(`已启用兼容投屏（内置投屏不支持 Android ${sdk}）：约 2–3 帧/秒，点击/滑动/输入可用`);
  probe("compat on sdk=" + sdk);
}

function syncCompat() {
  if (!deviceReady()) {
    state.compatSdk = 0;
    if (compatMirror && compatMirror.on) compatMirror.stop();
    return;
  }
  if (state.compatSdk || state.compatBusy) return;
  if (state.cfg.compat === "off") {
    state.compatSdk = -1;
    return;
  }
  state.compatBusy = true;
  shell("getprop ro.build.version.sdk")
    .then((out) => {
      const sdk = parseInt(String(out || "").trim(), 10) || 0;
      state.compatSdk = sdk || -1;
      probe("sdk " + sdk);
      if (!sdk) return;
      if (state.cfg.compat === "on" || sdk >= 36) startCompat(sdk);
    })
    .catch((e) => probe("sdk fail " + (e && e.message)))
    .finally(() => {
      state.compatBusy = false;
    });
}

// 设备上线就启动后台服务，下线就停掉；顺带刷新操作栏、状态行与侧栏按钮
setInterval(() => {
  try {
    // 拔线后重新插上（或换了一台）：新的设备句柄一出现就把断开标记清掉，
    // 900ms 内恢复，不必等 3 秒那条兜底轮询
    if (state.linkDown) {
      const d = window.__pe && window.__pe.device;
      if (d && d !== state.downDev) {
        state.linkDown = false;
        state.downDev = null;
      }
    }
    const ready = deviceReady();
    if (ready && !state.bg) {
      state.bg = true;
      startBackground(true); // 新连接：基线重建，只同步这一轮新增的文件
    } else if (!ready && state.bg) {
      state.bg = false;
      stopBackground();
    }
    syncCompat();
    refreshImeGate();
    hookFileManager(); // scrcpy 连上后才能拿到文件管理器，拿到了就记它打开的目录
    syncChrome();
  } catch (e) {
    probe("tick fail " + (e && e.message));
  }
}, 900);

// 关掉扩展页面时尽力把手机恢复原样（输入法、横竖屏、沉浸、软键盘设置）
function cleanupPhone() {
  try {
    imeReady = false;
    if (imeFrom) shell(`ime set ${imeFrom}`);
    if (state.imePrev !== null) shell("settings delete secure show_ime_with_hard_keyboard");
    if (state.immersivePrev !== null) {
      const prev = state.immersivePrev;
      state.immersivePrev = null;
      shell(prev && prev !== "null" ? "settings put global policy_control " + prev : "settings delete global policy_control");
    }
    if (state.rotPrev) restoreRotation(state.rotPrev);
  } catch (e) {}
}
// 刷新/关标签前必须把 USB 设备主动关掉：否则新页面拿到的句柄仍被旧文档占着，
// claimInterface 会一直失败，表现就是"刷新后再也连不上"。
function closeDeviceNow() {
  const pe = window.__pe;
  if (!pe) return;
  try {
    pe.client && pe.client.close();
  } catch (e) {}
  try {
    pe.device && pe.device.close();
  } catch (e) {}
  pe.client = undefined;
  pe.device = undefined;
}

window.addEventListener("resize", () => {
  try {
    clearManualSize(); // 窗口变了：按新的可用空间重新适配
    syncChrome();
    // 窗口变了：重算画面可用空间（值没变就不会触发原版重算）
    syncPortraitWidth();
  } catch (e) {}
});

// 可用空间还会被"文件面板开合 / 侧栏展开"改变，那两个不触发 window.resize。
// 低频轮询兜住（只有值真的变了才 probe + 重算，平时是三次 getComputedStyle）。
setInterval(() => {
  try {
    syncPortraitWidth();
  } catch (e) {}
}, 1200);
window.addEventListener("pagehide", () => {
  closeDeviceNow();
  cleanupPhone();
});
window.addEventListener("beforeunload", closeDeviceNow);

loadCfg();
paintMode();
syncChrome();
watchUsbLink();

// 页面一加载就把焦点放进输入框（syncChrome 里也会在操作栏出现时抢一次，
// 这里再兜一次：脚本执行时输入框可能还没显示出来）。
setTimeout(() => focusKbd("load"), 300);

// 先把 ADB 密钥准备好：bundle 的 credentialStore 读到"已有密钥"才会复用它；
// 读不到就会 generateKey() 出一把新的，手机立刻把它当成陌生电脑重新授权。
ensureAdbKey()
  .then((s) => {
    probe("adb key " + s.id + " " + s.source);
    refreshKeyRow();
  })
  .catch((e) => probe("adb key fail " + (e && e.message)));

// 诊断模式（localStorage.wvbDebug="1"）下暴露内部方法，便于在控制台逐步复跑
if (DEBUG) {
  window.__wvb = {
    state,
    shell,
    cfgDirs,
    listRecentFiles,
    pollDownloads,
    pullFile,
    sendText,
    keyCombo,
    applyImeMode,
    syncClipboard,
    readPhoneClip,
    writePhoneClip,
    readBuiltinClip,
    readViaAdbClip,
    adbClip: window.__wvbClip,
    pushFiles: filePush.pushFiles,
    targetDir: filePush.targetDir,
    restart: startBackground,
    // 只给调试/基准用：把"输入法探测缓存"打回原形，等价于改动前每字都探一次
    resetImeCache() {
      imeProbeAt = 0;
      fieldOkAt = 0;
      imeRecheckAt = 0;
    },
    probeIme,
    // 布局/模式回归用
    setOpen,
    syncChrome,
    barNeedWidth,
    dockBars,
    applyDir,
    // 屏幕显示 / 锁屏 / 断链
    displayIsOn,
    setDisplay,
    toggleDisplay,
    lockPhone,
    dropLink,
    devicePlugged,
  };
  probe("debug hooks ready");
}
