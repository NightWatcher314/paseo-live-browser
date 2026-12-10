// Regenerates the preview's fixture frames (synthetic pages with fictional names, no network), in English and Chinese:
//   node preview/make-frames.mjs
// Writes preview/fixtures/<page>.jpg (English) and preview/fixtures/<page>.zh-CN.jpg at 2x, sharp in high-DPI screenshots,
// plus home-mobile(.zh-CN).jpg at the iPhone preset's viewport.
// Set BROWSER_TEST_EXECUTABLE to use a Chromium other than Playwright's own (and LD_LIBRARY_PATH for missing system libraries).
import { chromium } from "playwright-core";
import { writeFile } from "node:fs/promises";

const font = `-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif`;
const text = {
  en: {
    search: "Type / to search", prTitle: "fix: keep drafts after reconnecting", wants: "<b>alice</b> wants to merge 3 commits into main from fix/task-retry",
    prTabs: ["Conversation 4", "Commits 3", "Checks 5", "Files changed 6"], commented: (who, when) => `<b>${who}</b> commented ${when}`,
    hoursAgo: "2 hours ago", minutesAgo: "34 minutes ago",
    aliceBody: "After a network switch, the task draft being edited was overwritten by a refresh. This PR saves the draft to a local cache before reconnecting and asks the user to merge the differences afterwards.<br>Acceptance: errors are visible, drafts are never lost, and a repeated submit runs once.",
    bobBody: "Reproduced and verified on a throttled network. Could we add an end-to-end test for the reconnect path?",
    allPassed: "All checks have passed", succeeded: "5 successful", unit: "1m 12s", build: "2m 40s", approved: "bob · approved",
    docsNav: ["Guides", "Components", "API", "Changelog"], docsSearch: "Search docs ⌘K",
    side: "<b>Start</b><span class=\"on\">Getting started</span><br>Project structure<br>Local development<b>Guides</b>Routing and pages<br>Data fetching<br>Themes and icons<b>Reference</b>CLI<br>Configuration",
    docsTitle: "Getting started", lead: "Create an Acme app in five minutes and preview it on the local dev server.",
    step1: "1. Create a project", step1Body: "Run the command below in a terminal. The scaffold generates <code>src/</code>, <code>public/</code> and the config files.",
    note: "Once the dev server is running, save a file and the page reloads automatically.",
    step2: "2. Add a page", step2Body: "Create a file under <code>src/pages</code> to get a matching route; fetch data in the page's <code>load()</code> function.",
    toc: "<b>On this page</b><br>Create a project<br>Add a page<br>Local debugging<br>Deploy",
    sso: "Acme SSO", loginTitle: "Sign in to the admin console", loginLead: "Use your company account. The session stays signed in inside Live Browser.",
    account: "Account", password: "Password", passwordHint: "Enter your password", signIn: "Sign in", qr: "Sign in with QR code", forgot: "Forgot password?",
    greeting: "Good morning", placeholder: "Search the web or type a URL", shortcuts: ["Docs", "Code", "Mail", "Calendar", "Dashboard", "Design"],
    cards: [["Today", "Sprint review at 15:00", "2 pull requests waiting for review"], ["Weather", "18°C · Partly cloudy", "Light breeze, no rain expected"], ["Reading list", "Designing calm interfaces", "8 min read · saved yesterday"]],
  },
  "zh-CN": {
    search: "输入 / 搜索", prTitle: "fix: 断线重连后保留草稿", wants: "<b>alice</b> 想将 3 个提交合并到 main，来自 fix/task-retry",
    prTabs: ["对话 4", "提交 3", "检查 5", "文件变更 6"], commented: (who, when) => `<b>${who}</b> 评论于 ${when}`,
    hoursAgo: "2 小时前", minutesAgo: "34 分钟前",
    aliceBody: "网络切换后，编辑中的任务草稿会被刷新覆盖。本 PR 在重新连接前把草稿写入本地缓存，恢复后提示用户合并差异。<br>验收：错误可见、草稿不丢失、重复提交只执行一次。",
    bobBody: "已在弱网环境复现并验证，建议补一条断线重连的端到端测试。",
    allPassed: "全部检查已通过", succeeded: "5 项成功", unit: "1 分 12 秒", build: "2 分 40 秒", approved: "bob · 已批准",
    docsNav: ["指南", "组件", "API", "更新日志"], docsSearch: "搜索文档 ⌘K",
    side: "<b>开始</b><span class=\"on\">快速上手</span><br>项目结构<br>本地开发<b>指南</b>路由与页面<br>数据请求<br>主题与图标<b>参考</b>命令行<br>配置项",
    docsTitle: "快速上手", lead: "五分钟内创建一个 Acme 应用，并在本地开发服务器上预览。",
    step1: "1. 创建项目", step1Body: "在终端运行下面的命令，脚手架会生成 <code>src/</code>、<code>public/</code> 和配置文件。",
    note: "开发服务器启动后，保存文件即可看到页面自动刷新。",
    step2: "2. 添加页面", step2Body: "在 <code>src/pages</code> 下新建文件即可得到对应路由，数据请求写在页面的 <code>load()</code> 函数里。",
    toc: "<b>本页内容</b><br>创建项目<br>添加页面<br>本地调试<br>部署",
    sso: "统一身份认证", loginTitle: "登录管理后台", loginLead: "请使用企业账号登录，登录状态会保留在 Live Browser 中。",
    account: "账号", password: "密码", passwordHint: "请输入密码", signIn: "登录", qr: "扫码登录", forgot: "忘记密码",
    greeting: "早上好", placeholder: "搜索网页或输入网址", shortcuts: ["文档", "代码", "邮件", "日历", "看板", "设计"],
    cards: [["今天", "15:00 迭代评审", "2 个合并请求等待审查"], ["天气", "18°C · 多云", "微风，预计无雨"], ["稍后阅读", "设计让人平静的界面", "约 8 分钟 · 昨天收藏"]],
  },
};

const pullRequest = t => `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;font:14px ${font};color:#1f2328;background:#fff}
header{height:62px;background:#f6f8fa;border-bottom:1px solid #d1d9e0;display:flex;align-items:center;gap:14px;padding:0 32px}
.logo{width:30px;height:30px;border-radius:50%;background:#1f2328}.crumb{font-size:15px}.crumb b{font-weight:600}
.search{margin-left:auto;width:260px;height:32px;border:1px solid #d1d9e0;border-radius:6px;background:#fff;color:#59636e;padding:6px 10px;font-size:13px}
nav{display:flex;gap:22px;padding:0 32px;border-bottom:1px solid #d1d9e0;height:46px;align-items:flex-end}
nav span{padding-bottom:11px;color:#59636e}nav .on{color:#1f2328;border-bottom:2px solid #fd8c73;font-weight:600}
main{display:grid;grid-template-columns:1fr 250px;gap:28px;padding:22px 32px}
h1{font-size:26px;font-weight:400;margin:0 0 10px}h1 em{color:#59636e;font-style:normal}
.state{display:flex;align-items:center;gap:10px;color:#59636e;margin-bottom:18px}.pill{background:#1f883d;color:#fff;border-radius:16px;padding:5px 12px;font-weight:600}
.tabs{display:flex;gap:18px;border-bottom:1px solid #d1d9e0;margin-bottom:18px}.tabs span{padding:8px 2px;color:#59636e}.tabs .on{border-bottom:2px solid #fd8c73;color:#1f2328;font-weight:600}
.comment{display:grid;grid-template-columns:40px 1fr;gap:14px;margin-bottom:16px}.avatar{width:40px;height:40px;border-radius:50%;background:#8250df}.avatar.b{background:#bf8700}
.box{border:1px solid #d1d9e0;border-radius:6px}.box .head{background:#f6f8fa;border-bottom:1px solid #d1d9e0;padding:9px 14px;color:#59636e}.box .body{padding:14px;line-height:1.65}
.check{display:flex;gap:10px;align-items:center;padding:10px 14px;border-top:1px solid #d1d9e0}.ok{width:14px;height:14px;border-radius:50%;background:#1f883d}
aside h3{font-size:12px;color:#59636e;margin:0 0 8px;font-weight:600}aside p{margin:0 0 18px;padding-bottom:16px;border-bottom:1px solid #d1d9e0}
.label{display:inline-block;border-radius:12px;padding:2px 9px;font-size:12px;font-weight:600;margin-right:6px;background:#ddf4ff;color:#0969da}.label.r{background:#ffebe9;color:#cf222e}
button{background:#1f883d;color:#fff;border:0;border-radius:6px;padding:8px 16px;font:600 14px ${font}}
</style></head><body><header><div class="logo"></div><div class="crumb">acme / <b>web-app</b></div><div class="search">${t.search}</div></header>
<nav><span>Code</span><span>Issues 42</span><span class="on">Pull requests 7</span><span>Actions</span><span>Projects</span><span>Security</span></nav>
<main><section><h1>${t.prTitle} <em>#128</em></h1><div class="state"><span class="pill">Open</span><span>${t.wants}</span></div>
<div class="tabs">${t.prTabs.map((tab, index) => `<span${index ? "" : " class=\"on\""}>${tab}</span>`).join("")}</div>
<div class="comment"><div class="avatar"></div><div class="box"><div class="head">${t.commented("alice", t.hoursAgo)}</div><div class="body">${t.aliceBody}</div></div></div>
<div class="comment"><div class="avatar b"></div><div class="box"><div class="head">${t.commented("bob", t.minutesAgo)}</div><div class="body">${t.bobBody}</div></div></div>
<div class="box"><div class="check"><span class="ok"></span>${t.allPassed}<span style="margin-left:auto;color:#59636e">${t.succeeded}</span></div><div class="check"><span class="ok"></span>Unit tests<span style="margin-left:auto;color:#59636e">${t.unit}</span></div><div class="check"><span class="ok"></span>Build<span style="margin-left:auto;color:#59636e">${t.build}</span></div><div class="check" style="justify-content:flex-end"><button>Merge pull request</button></div></div>
</section><aside><h3>Reviewers</h3><p>${t.approved}</p><h3>Assignees</h3><p>alice</p><h3>Labels</h3><p><span class="label">bug</span><span class="label r">priority</span></p><h3>Milestone</h3><p>2.4.1</p></aside></main></body></html>`;

const docs = t => `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;font:15px ${font};color:#20242a;background:#fff}
header{height:56px;border-bottom:1px solid #e6e8eb;display:flex;align-items:center;gap:26px;padding:0 28px}
.brand{font-weight:700;font-size:17px;display:flex;gap:9px;align-items:center}.brand i{width:22px;height:22px;border-radius:6px;background:#20744a;display:inline-block}
header span{color:#5b6470;font-size:14px}.kbd{margin-left:auto;border:1px solid #e6e8eb;border-radius:8px;padding:6px 12px;color:#8a929c;font-size:13px;width:220px}
.wrap{display:grid;grid-template-columns:230px 1fr 190px}
.side{border-right:1px solid #eef0f2;padding:22px 20px;font-size:14px;line-height:2.1;color:#4a525c}.side b{display:block;color:#20242a;margin-top:10px}.side .on{color:#20744a;font-weight:600}
article{padding:30px 44px;line-height:1.75}h1{font-size:30px;margin:0 0 8px}.lead{color:#5b6470;margin:0 0 22px}
h2{font-size:20px;margin:26px 0 8px}code{font:13px ui-monospace,monospace;background:#f3f5f7;border-radius:4px;padding:2px 5px}
pre{background:#101412;color:#d6e2dc;border-radius:10px;padding:16px 18px;font:13px/1.7 ui-monospace,monospace;margin:14px 0}
.note{border-left:3px solid #20744a;background:#f2f8f5;padding:10px 14px;border-radius:0 8px 8px 0;color:#2d5a44;font-size:14px}
.toc{padding:30px 18px;font-size:13px;color:#5b6470;line-height:2}.toc b{color:#20242a}
</style></head><body><header><div class="brand"><i></i>Acme Docs</div>${t.docsNav.map(item => `<span>${item}</span>`).join("")}<div class="kbd">${t.docsSearch}</div></header>
<div class="wrap"><div class="side">${t.side}</div>
<article><h1>${t.docsTitle}</h1><p class="lead">${t.lead}</p>
<h2>${t.step1}</h2><p>${t.step1Body}</p>
<pre>acme create web-app --template starter
cd web-app
acme dev --port 5173</pre>
<div class="note">${t.note}</div>
<h2>${t.step2}</h2><p>${t.step2Body}</p></article>
<div class="toc">${t.toc}</div></div></body></html>`;

const login = t => `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;height:100vh;font:15px ${font};color:#1d2433;background:linear-gradient(135deg,#eef3fb,#f7f9fc 60%,#eaf1fb);display:flex;align-items:center;justify-content:center}
.card{width:400px;background:#fff;border-radius:16px;box-shadow:0 12px 40px #1d243314;padding:36px 38px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;margin-bottom:26px}.brand i{width:28px;height:28px;border-radius:8px;background:#3056d3;display:inline-block}
h1{font-size:22px;margin:0 0 6px}p{color:#6a7385;margin:0 0 22px;font-size:14px}
label{display:block;font-size:13px;color:#4a5263;margin:14px 0 7px}.field{height:42px;border:1px solid #cfd6e3;border-radius:9px;padding:10px 12px;color:#9aa2b1;font-size:14px}
.field.focus{border-color:#3056d3;box-shadow:0 0 0 3px #3056d322;color:#1d2433}
button{width:100%;height:44px;margin-top:22px;background:#3056d3;color:#fff;border:0;border-radius:9px;font:600 15px ${font}}
.row{display:flex;justify-content:space-between;margin-top:16px;font-size:13px;color:#3056d3}
</style></head><body><div class="card"><div class="brand"><i></i>${t.sso}</div><h1>${t.loginTitle}</h1><p>${t.loginLead}</p>
<label>${t.account}</label><div class="field focus">demo.user</div><label>${t.password}</label><div class="field">${t.passwordHint}</div><button>${t.signIn}</button><div class="row"><span>${t.qr}</span><span>${t.forgot}</span></div></div></body></html>`;

// A neutral, fictional start page standing in for the configured homepage a new tab opens.
const tileColors = ["#20744a", "#1f2328", "#3056d3", "#c2410c", "#7c3aed", "#db2777"];
const home = t => `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;font:15px ${font};color:#1e2330;background:radial-gradient(1200px 600px at 50% -10%,#e8eefc,#f6f7fb 55%,#f4f5f8);display:flex;flex-direction:column;align-items:center}
.top{align-self:stretch;display:flex;justify-content:flex-end;gap:18px;padding:18px 28px;color:#5a6172;font-size:14px}.me{width:32px;height:32px;border-radius:50%;background:linear-gradient(135deg,#a5b4fc,#67e8f9)}
.mark{margin-top:86px;width:64px;height:64px;border-radius:20px;background:conic-gradient(from 210deg,#6366f1,#06b6d4,#22c55e,#6366f1);box-shadow:0 10px 30px #4f46e533;display:flex;align-items:center;justify-content:center}
.mark i{width:26px;height:26px;border-radius:50%;background:#fff;opacity:.92}
h1{font-size:30px;font-weight:600;margin:22px 0 26px;letter-spacing:-.01em}
.box{width:620px;height:54px;border-radius:27px;background:#fff;box-shadow:0 6px 24px #1e233014,0 0 0 1px #e3e6ee;display:flex;align-items:center;gap:14px;padding:0 22px;color:#8a90a0;font-size:16px}
.box svg{flex-shrink:0}body>*{flex-shrink:0}
.tiles{display:grid;grid-template-columns:repeat(6,88px);gap:18px;margin-top:38px}
.tile{display:flex;flex-direction:column;align-items:center;gap:9px;font-size:13px;color:#4a5263}.tile i{width:52px;height:52px;border-radius:16px;background:#fff;box-shadow:0 0 0 1px #e3e6ee;display:flex;align-items:center;justify-content:center}
.tile i b{width:22px;height:22px;border-radius:7px}
.cards{display:grid;grid-template-columns:repeat(3,250px);gap:18px;margin-top:46px}
.card{background:#fffc;border-radius:14px;box-shadow:0 0 0 1px #e6e8ef;padding:16px 18px}.card small{color:#7a8092;font-size:12px;text-transform:uppercase;letter-spacing:.06em}.card h3{font-size:15px;margin:8px 0 4px}.card p{margin:0;color:#6a7080;font-size:13px}
@media (max-width:600px){.top{padding:14px 18px}.mark{margin-top:34px;width:56px;height:56px;border-radius:18px}h1{font-size:26px;margin:18px 0 20px}.box{width:calc(100% - 36px);height:50px;font-size:15px}
.tiles{grid-template-columns:repeat(3,88px);gap:16px 22px;margin-top:28px}.cards{grid-template-columns:1fr;width:calc(100% - 36px);gap:12px;margin-top:30px}}
</style></head><body><div class="top"><span class="me"></span></div>
<div class="mark"><i></i></div><h1>${t.greeting}</h1>
<div class="box"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#8a90a0" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>${t.placeholder}</div>
<div class="tiles">${t.shortcuts.map((name, index) => `<div class="tile"><i><b style="background:${tileColors[index]}"></b></i>${name}</div>`).join("")}</div>
<div class="cards">${t.cards.map(([label, title, body]) => `<div class="card"><small>${label}</small><h3>${title}</h3><p>${body}</p></div>`).join("")}</div>
</body></html>`;

const browser = await chromium.launch(process.env.BROWSER_TEST_EXECUTABLE ? { executablePath: process.env.BROWSER_TEST_EXECUTABLE } : {});
const page = await browser.newPage({ viewport: { width: 1120, height: 720 }, deviceScaleFactor: 2 });
for (const [lang, t] of Object.entries(text)) {
  for (const [name, render] of Object.entries({ pr: pullRequest, docs, login, home })) {
    await page.setContent(render(t).replace("<html>", `<html lang="${lang}">`), { waitUntil: "load" });
    const file = lang === "en" ? `${name}.jpg` : `${name}.${lang}.jpg`;
    await writeFile(new URL(`./fixtures/${file}`, import.meta.url), await page.screenshot({ type: "jpeg", quality: 68 }));
    console.log("frame", file);
  }
  // The start page again at the iPhone preset's viewport, for a browser emulating a phone.
  await page.setViewportSize({ width: 393, height: 659 });
  await page.setContent(home(t).replace("<html>", `<html lang="${lang}">`), { waitUntil: "load" });
  const file = lang === "en" ? "home-mobile.jpg" : `home-mobile.${lang}.jpg`;
  await writeFile(new URL(`./fixtures/${file}`, import.meta.url), await page.screenshot({ type: "jpeg", quality: 72 }));
  console.log("frame", file);
  await page.setViewportSize({ width: 1120, height: 720 });
}
await browser.close();
