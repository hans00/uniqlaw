// Headless Chrome (its own profile, over the DevTools protocol) against the throwaway daemon's console:
//   shot <id> <file> [WxH] [dark]  ·  drag <id> x1,y1 x2,y2 [steps] [file]  ·  bench <id>  ·  oracle
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const base = process.env.BASE ?? "http://127.0.0.1:38761";
const profile = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "chrome-"));
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn("/usr/bin/google-chrome", ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--lang=en-US", "--hide-scrollbars", ...(process.env.GPU ? [] : ["--disable-gpu"]), "about:blank"], { stdio: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let target: { webSocketDebuggerUrl: string } | undefined;
for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find((t) => t.type === "page"); } catch {} }
if (!target) { chrome.kill(); throw new Error("no chrome"); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0; const waiting = new Map<number, (v: any) => void>();
ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m.result ?? m); waiting.delete(m.id); } });
const send = (method: string, params: object = {}) => new Promise<any>((r) => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const evalJs = async (expression: string) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 600)); return r.result?.value; };
const mouse = (type: string, x: number, y: number, buttons = 1) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1, pointerType: "mouse" });
async function open(id: string, w = 1100, h = 800, dark = false) {
  await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: Number(process.env.DSF ?? 1), mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
  await send("Page.navigate", { url: `${base}/?o=${id}${Date.now()}#apps/${id}` });
  for (let i = 0; i < 40; i++) { await sleep(250); if (await evalJs(`!!document.querySelector('canvas.a-canvas')`)) break; }
  await sleep(600);
}
const rect = async (i = 0) => (await evalJs(`(()=>{const r=document.querySelectorAll('canvas.a-canvas')[${i}].getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height}})()`)) as { x: number; y: number; w: number; h: number };
const shot = async (file: string) => { const s = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(file, Buffer.from(s.data, "base64")); console.log(file); };
try {
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${base}/` });
  await sleep(1500);
  if (await evalJs(`!!document.querySelector('input')&&!document.querySelector('nav')&&document.querySelectorAll('button').length===1`)) {
    await evalJs(`(()=>{const i=document.querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'P4');i.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('button').click()})()`);
    await sleep(1000);
    const code = await evalJs(`(document.body.innerText.match(/[A-Z0-9]{4}-[A-Z0-9]{4}/)||[])[0]`);
    const r = await fetch(`${base}/api/console/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve", code }) });
    if (!r.ok) throw new Error(`approve ${r.status}`);
    await sleep(3000);
  }
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === "shot") { const [w, h] = (a[2] ?? "1100x800").split("x").map(Number); await open(a[0]!, w, h, a[3] === "dark"); await shot(a[1]!); }
  if (cmd === "drag") {
    await open(a[0]!);
    const r = await rect(), [x1, y1] = a[1]!.split(",").map(Number), [x2, y2] = a[2]!.split(",").map(Number), steps = Number(a[3] ?? 20);
    // Given as shares of the canvas (0 to 1).
    const px = (t: number) => r.x + (x1! + (x2! - x1!) * t) * r.w, py = (t: number) => r.y + (y1! + (y2! - y1!) * t) * r.h;
    await mouse("mouseMoved", px(0), py(0), 0); await mouse("mousePressed", px(0), py(0));
    for (let i = 1; i <= steps; i++) { await mouse("mouseMoved", px(i / steps), py(i / steps)); await sleep(16); }
    if (a[4]) await shot(a[4].replace(".png", "-held.png"));
    await mouse("mouseReleased", px(1), py(1), 0);
    await sleep(700);
    console.log(await evalJs(`document.querySelector('.a-surface').innerText.slice(-200)`));
    if (a[4]) await shot(a[4]);
  }
  if (cmd === "bench") {
    for (const id of a) {
      await open(id);
      const r = await rect();
      await evalJs(`(()=>{window.__f=[];let last=performance.now();const tick=(t)=>{window.__f.push(t-last);last=t;window.__raf=requestAnimationFrame(tick)};window.__raf=requestAnimationFrame(tick);
        const C=CanvasRenderingContext2D.prototype,old=C.clearRect;window.__paints=[];let t0=0;C.clearRect=function(...x){t0=performance.now();queueMicrotask(()=>window.__paints.push(performance.now()-t0));return old.apply(this,x)};})()`);
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
      await mouse("mouseMoved", cx, cy, 0); await mouse("mousePressed", cx, cy);
      await evalJs(`window.__f.length=0,window.__paints.length=0`);
      const t0 = Date.now();
      for (let i = 1; i <= 180; i++) { await mouse("mouseMoved", cx + Math.sin(i / 10) * r.w * 0.3, cy + Math.cos(i / 13) * r.h * 0.3); }
      const took = Date.now() - t0;
      const res = await evalJs(`(()=>{const f=[...window.__f].sort((a,b)=>a-b),p=[...window.__paints].sort((a,b)=>a-b),q=(v,k)=>v.length?Math.round(v[Math.min(v.length-1,Math.floor(v.length*k))]*10)/10:0;return {frames:f.length,median:q(f,.5),p95:q(f,.95),over20:f.filter(x=>x>20).length,paints:p.length,paintMedian:q(p,.5),paintP95:q(p,.95)}})()`);
      await mouse("mouseReleased", cx, cy, 0);
      console.log(id, JSON.stringify({ ...res, movesPerSec: Math.round(180000 / took), text: await evalJs(`document.querySelector('.a-surface').innerText.slice(-60)`) }));
    }
  }
  if (cmd === "oracle") {
    await open("gallery");
    await evalJs(readFileSync(join(import.meta.dir, "lib.js"), "utf8") + ";0");
    console.log(JSON.stringify(await evalJs(readFileSync(join(import.meta.dir, "oracle.js"), "utf8")), null, 1));
  }
} finally { ws.close(); chrome.kill(); }
