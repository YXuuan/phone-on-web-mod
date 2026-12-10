// adb-clip：Android 10+ 上读取手机剪贴板的兜底通道
// ---------------------------------------------------------------------------
// 为什么需要它：Android 10 起只有"前台可见的 App 或当前输入法"能读剪贴板，
// 而且这条规则按 uid / appops 判定 —— root 也绕不过去（见 upstream 源码里的
// `if (Process.myUid() == 0) setUid(2000)`，root 反而要降权到 shell 才能读）。
// `cmd clipboard get-text` 在 MIUI 这类 ROM 上会静默返回空串，于是"手机复制的
// 东西回不到电脑"。upstream 的做法是用 app_process 以 shell(uid 2000) 身份取
// 剪贴板，正好落在被允许的那一侧。
//
// 上游：https://github.com/polygraphene/adb-clip （MIT，v0.0.3）
// 产物：clip.jar，1933 字节，sha256 = 59cb16fabeddcb7a0b5835ce4b8223d4520057334acd2e19b06994342db65fd1
// 这里把它整段内嵌，首次使用时写到 /data/local/tmp/wvb-clip.jar，之后每次读
// 剪贴板就是一次 app_process 调用 —— 不装 App、不需要 root。
// ---------------------------------------------------------------------------
(function () {
  "use strict";

  const JAR = "/data/local/tmp/wvb-clip.jar";
  const TMP = "/data/local/tmp/.wvb-clip.b64";
  const SIZE = 1933;
  // 分块写入用 900 字符一段：单条 shell 命令不会被 adb 的长度限制截断
  const B64 = [
    "UEsDBBQACAgIAAAAIQAAAAAAAAAAAAAAAAALAAkAY2xhc3Nlcy5kZXhVVAUAAQAAAAB1l11sHFcVx8+dWa+96/Vm1h9xsk28683S",
    "GPDHura7Xq8T6thJMd1Sl4Q8JA9odufGnnp2Zjwza2w+AoWKUgQCCVXkAUFBQsoLUoX6AA9FCKko4kuV+FCf4AFekFBBfElIleB/",
    "79x11m260W/Oveece++5554Z31j8IF1ZWKLaSvXg8z+3Ru69/C2tkXr1q9/57tD4X6q/vvhchsgnooPri8Okfm8MEn2QYv0Z8DVG",
    "dFIYNCI0aUAnKkAaulTRQIJodQBjIH+WJLoHfgF+A/4A/gH+Df4L3gLFfqIpMA0qYAmsgjXwMfAJ8CJ4BfwKvAnSmH8WbIIAfB3c",
    "BT8GvwN/A8kU5gWrYAvsgs+Az4EvgC+Br4C74FXwGngd/Am8Cf4F0mmiMXAOLIB18DRogQ64DZ4Fz4M74Nvg++AH4DXwe/BH8Gfw",
    "V/AWSCCfBsiDPpEvgKXohMghyAGR/BEwCsYozvc4OAVOgzx4SJ3HWTBB8RkUwSQogXOgDM6DKfBeitfr/pJKfgoNpJR01c8CHB09",
    "p/TdMUMU978MfVrF3R2bUj4Z1b6j9Bml71fju+2cag+qPb6k/Md65hHtu8nYR+z/5Z628C+rfIjfe1RbxPOwav+wp/1ST/snSZFL",
    "gy6QqN8sLctSzsna1bBqTck1mZM+ekTKBC1JqdFluQedVmQOBqkq95ykitr7vJQDtEoiT/20IOUIrcv9pmlRygw9KnOSojmZ8xxd",
    "pLgG6lIyuqTkBom6GKXHSNRFjj5AojZGZbyjKu5RzHRF5ibun8TI90lpKBnbxzHDLMXvbc6Ic0/qvMXvR4Ox1JRP196tjZ8qex88",
    "hM8acinmW9bLqLmT5BuiMifXLjCsxK6wBHOLDyGG4dzkpaXJIRK9Cl3RYn2R3mCMTf3TNUQNZ/ScXtJHKJ+YIb84jnxNaef1qf8x",
    "YjKWx5NxnL5xSmZMg1bE8EQyznsJPd8Qnn5Rx5pZeU6ajPVp+LwoIx+mPfl2pdmI9np/jaVozxC53DNG5GwEe04+xfuRYa7Rh3Uy",
    "emyRIxML5VOU16bJNbLITEZ3DUPKsQQ95m4laHI9w4Y1Fx8zpmX0KTltnr0fuz+Bk8uwAkvTZDOPOWvaAmbJiBWw3HISPkYaK6dZ",
    "jek0da6J7ZS0OK8axp9BNWY0tyjqLZN0jQElT8cS9qbsn1X9MTJpKpvXGO0VSdr2ioPUkrYhYUsNwfskvIf/s2dMQIpn/A0QYW8g",
    "sg9BXhRnwIZfkBnP4lOTpUm8O8/Tw3gWvrF6oTBxodEoTDjMyN0sFApfvPHExB1WMia+p43W8xOrT63G9dStLRFvQr7jmSNdDv+Y",
    "eu/jfj6uU1WLKSXFd48VKblqu3Z0kVLrju3PPmPumzS8sVwuXz10ox0e2a11xwxDYpukbW4Sa1CpITzL5csHEQ9c0zlyvGS2dn0v",
    "iCp1SkqfOmkNDGs0SG/g0YcHptAbNxp0pmG6VuDZ1pzp+3Nrrcjet6PDazsBN606nT5u9X3HbpmR7blvN617bsQPos2279Tp7DHT",
    "phtGQafN3UiNHD9mbnimxa01f7dOhSNDS0znRnMi+A0zMsubEW/XKf+uDnVk40G2pmcG1pOma27zoDfmI5847jqdf4cp4CHMbR9R",
    "N20HSdl0b3kPClI4foSHXido8bBOI0cOXojdeb5YebRXuRV48ITrWEMc85ztQWW70dUIWcc2T8Vqx3S359Z3zOAq3+twt8WPBkjL",
    "5YMW9+OMFnvUH+44zpaH2XjQ4zHc4/FU8xneio7rsLTtbosMvV13qWM7ltjCMffDUB4Iu07adVTW9QaxG3T65rsGPnLzAYslcf7c",
    "tSjV6p4U5Vpee1alajbc4Y5DKYs7dtvGfijBD+yIRrd59I6DoRS0okrWIsqo5rrXcSPKoreFNwIlIB1lP7DbZnAoKkR6Hx0fGejF",
    "u1Ol0aO5yoN9u8WpH5prwsTalGibtksn2uYu73k9qK99+FHboozLP77lwEO6614nopwfcN8M+JPQxtVBJ/z49BHktcAUC0iF45Ie",
    "dFxKhjx6HJNlw+OBC71YJB3K6MSENBB5cXbpm+z27Y3lT5aamBVJLq2ULH5Qmi4hwb7tyChn2p7FpaHZ2YZpxwxnWju8tRt22mFp",
    "5ZbphHy61LbdGdO3Syvz06Vwx5yZxwizalrzy2a1svhopVmt1azK4vIjfLFWbc1XamZ1qXmreqs2j8mnS/s8CLEWBi3PzldmazMW",
    "3y99Ov70vVC8NyD+FrNnP5t4JcVSv0wx7e/y6pVV31bWI7t3dvEt7d7bdbp/d0/Q/fu7uON17/BJun+Px3dW+om7vK7a4m8+M+Lv",
    "sbhvacV4LXHXFxdQTd0jdCOe/7fizqDa4v8S/wdQSwcIbexIrvMGAACEDAAAUEsBAhQAFAAICAgAAAAhAG3sSK7zBgAAhAwAAAsA",
    "CQAAAAAAAAAAAAAAAAAAAGNsYXNzZXMuZGV4VVQFAAEAAAAAUEsFBgAAAAABAAEAQgAAADUHAAAAAA=="
  ].join("");
  const CMD = `ANDROID_ROOT=/system ANDROID_DATA=/data CLASSPATH=${JAR} app_process /system/bin Clip`;

  // app_process 真的没跑起来（jar 没装上 / CLASSPATH 错了）：这些才是通道失效
  const UNAVAILABLE =
    /app_process: not found|app_process: inaccessible|CANNOT LINK EXECUTABLE|Could not find class|NoClassDefFoundError|ClassNotFoundException/;

  // MIUI 的已知噪声：ActivityThread.systemMain 会去读 /data/system/theme_config/
  // theme_compatibility.xml，MIUI 主题资源初始化失败 → 打一整段栈。但 Clip 自己已经把
  // 剪贴板打到 stdout 了（内容在栈之后），所以**有栈不等于失败**：
  // 把栈行剥掉，剩下的就是正文。
  // 注意 `<init>` / `<clinit>`：帧名里带尖括号，[\w.$] 匹配不到，必须显式放进字符类，
  // 否则构造器帧会漏在正文里（真机就是这么漏的）。
  const NOISE = /^\s*(?:at\s+[\w.$<>]+\(|\.\.\.\s*\d+\s+more\s*$|Caused by:|Suppressed:|WARNING: linker)/;
  const EX_HEAD = /^\s*(?:[a-z][\w$]*\.)+[\w$]*(?:Exception|Error)(?::|$)/;

  function stripStack(out) {
    const keep = [];
    for (const line of String(out).split(/\r?\n/)) {
      if (NOISE.test(line) || EX_HEAD.test(line)) continue;
      keep.push(line);
    }
    return keep.join("\n").replace(/^\n+|\n+$/g, "");
  }

  let ready = 0;   // 0 未探 / 1 可用 / -1 不可用（缓存，避免每轮都去 ls）
  let why = "";
  let at = 0;
  const RETRY = 5 * 60 * 1000; // 失败后 5 分钟再试：够熬过一次重连，又不会一直敲

  // 一次 app_process 要起一整个 JVM（真机 0.7~1s），而镜像模式每 1.6s 就同步一轮 ——
  // 不节流的话手机侧等于常年 50% 占空比跑 JVM。2 秒内复用上一次结果：剪贴板同步
  // 最多晚 2 秒到，换来的是手机不烫。
  let lastText = null;
  let lastAt = 0;
  const TTL = 2000;

  const sizeOf = async (sh) => {
    const out = String(await sh(`wc -c < ${JAR} 2>/dev/null`)).trim();
    const m = out.match(/\d+/);
    return m ? Number(m[0]) : 0;
  };

  // 写入：base64 分块 append → 一次性解码 → 用字节数校验
  async function install(sh) {
    try {
      await sh(`rm -f ${TMP}`);
      for (let i = 0; i < B64.length; i += 900) {
        await sh(`printf '%s' '${B64.slice(i, i + 900)}' >> ${TMP}`);
      }
      const out = String(await sh(`base64 -d ${TMP} > ${JAR} 2>/dev/null; rm -f ${TMP}; wc -c < ${JAR}`));
      const m = out.match(/\d+/);
      return !!m && Number(m[0]) === SIZE;
    } catch (e) {
      return false;
    }
  }

  async function ensure(sh) {
    if (ready === 1) return { ok: true };
    if (ready === -1 && Date.now() - at < RETRY) return { ok: false, why };
    at = Date.now();
    if ((await sizeOf(sh)) === SIZE || (await install(sh))) {
      ready = 1;
      why = "";
      return { ok: true };
    }
    ready = -1;
    why = "adb-clip 写不进 /data/local/tmp（空间不足或被 SELinux 拦住）";
    return { ok: false, why };
  }

  // 返回 { ok:true, text } 或 { ok:false, why }；text 为空串表示剪贴板确实是空的
  async function read(sh) {
    const st = await ensure(sh);
    if (!st.ok) return { ok: false, why: st.why };
    if (lastText !== null && Date.now() - lastAt < TTL) return { ok: true, text: lastText, cached: true };
    let out = "";
    try {
      out = String(await sh(CMD));
    } catch (e) {
      return { ok: false, why: "adb-clip 执行失败：" + ((e && e.message) || e) };
    }
    if (UNAVAILABLE.test(out)) {
      const line = out.split("\n").find((x) => UNAVAILABLE.test(x)) || "未知异常";
      return { ok: false, why: "adb-clip 不可用：" + line.trim().slice(0, 80) };
    }
    // app_process 会在正文后补一个换行；只去掉这一个，正文里的换行要留住。
    // 栈行（MIUI 每次都崩）先剥掉，别让它盖住真正的内容。
    const text = stripStack(out).replace(/\r?\n$/, "");
    lastText = text;
    lastAt = Date.now();
    return { ok: true, text };
  }

  function reset() {
    ready = 0;
    why = "";
    at = 0;
    lastText = null;
    lastAt = 0;
  }

  window.__wvbClip = { read: read, ensure: ensure, reset: reset, path: JAR, size: SIZE };
})();
