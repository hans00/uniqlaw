// Direction (d): the page runs in a browser nobody sees (the installed Chrome, headless), its picture comes out as
// a stream of frames (the DevTools protocol's screencast) for the Slint window to draw, and what the person does
// in the window is sent back in. Measured here: how many frames, how big, how long from a click to the frame
// that shows it, and whether text (an input method's too) gets in. Drawing the frames in Slint is what the
// desktop app already does for an agent's desktop (docs §18.6p), so that half is not built again.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chromium, type Browser } from "playwright-core";

setDefaultTimeout(60_000);
const PAGE = `<!doctype html><meta charset="utf-8"><title>stream</title>
<style>body{margin:0;font:16px system-ui;background:#12151c;color:#fff} #spin{width:80px;height:80px;margin:20px;border:8px solid #4fc3f7;border-top-color:transparent;border-radius:50%;animation:r 1s linear infinite} @keyframes r{to{transform:rotate(360deg)}} #box{width:200px;height:80px;background:#333;margin:20px}</style>
<div id="spin"></div><button id="b" style="margin:20px;width:200px;height:60px">toggle</button><div id="box"></div><input id="t" style="margin:20px;width:300px;height:30px">
<div id="noise" hidden style="font:9px monospace;word-break:break-all;margin:20px"></div>
<script>noise.textContent=Array.from({length:3000},(_, i)=>String.fromCharCode(33+(i*7919)%90)).join(''); let on=false; b.onclick=()=>{on=!on; box.style.background=on?'#f00':'#333'; noise.hidden=!on};</script>`;

let browser: Browser, server: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }) });
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
afterAll(async () => { await browser?.close(); void server?.stop(true); });

test("frames out, clicks and text in", async () => {
  const context = await browser.newContext({ viewport: { width: 480, height: 640 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.port}/`);
  const cdp = await context.newCDPSession(page);
  const frames: { at: number; bytes: number; taken: number }[] = [];
  cdp.on("Page.screencastFrame", (f) => { frames.push({ at: performance.now(), bytes: f.data.length * 3 / 4, taken: (f.metadata.timestamp ?? 0) * 1000 }); void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }); });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 80, everyNthFrame: 1 });
  await Bun.sleep(3000);
  const steady = frames.filter((f) => f.at > frames[0]!.at + 500);
  const fps = steady.length / ((steady.at(-1)!.at - steady[0]!.at) / 1000);
  const mean = steady.reduce((s, f) => s + f.bytes, 0) / steady.length;

  // A click: from sending it to the arrival of the first frame that shows it. The click shows or hides a block of
  // small text, which changes a frame's size severalfold: no frame has to be decoded to see it.
  const middle = (id: string): Promise<{ x: number; y: number }> => page.evaluate((i) => { const r = document.getElementById(i)!.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, id);
  const button = await middle("b");
  const lat: number[] = [];
  for (let i = 0; i < 6; i++) {
    const big = i % 2 === 0, from = frames.length, sent = performance.now();
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...button, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...button, button: "left", clickCount: 1 });
    let seen = 0;
    for (let tries = 0; tries < 400 && !seen; tries++) { seen = frames.slice(from).find((f) => (f.bytes > mean * 2) === big)?.at ?? 0; if (!seen) await Bun.sleep(2); }
    expect(seen).toBeGreaterThan(0);
    lat.push(seen - sent);
    await Bun.sleep(300);
  }
  if (await page.evaluate(() => !document.getElementById("noise")!.hidden)) await page.click("#b");

  // Text: a focus by click, then committed text (what an input method ends with), then a composition in progress.
  const field = await middle("t");
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...field, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...field, button: "left", clickCount: 1 });
  await cdp.send("Input.insertText", { text: "晚安" });
  expect(await page.evaluate(() => (document.getElementById("t") as HTMLInputElement).value)).toBe("晚安");
  await cdp.send("Input.imeSetComposition", { text: "ㄉㄧㄢˋ", selectionStart: 4, selectionEnd: 4 });
  expect(await page.evaluate(() => (document.getElementById("t") as HTMLInputElement).value)).toBe("晚安ㄉㄧㄢˋ");
  await cdp.send("Input.insertText", { text: "電" });
  expect(await page.evaluate(() => (document.getElementById("t") as HTMLInputElement).value)).toBe("晚安電");
  await cdp.send("Page.stopScreencast");

  lat.sort((a, b) => a - b);
  console.log(`screencast 480x640 jpeg q80: ${fps.toFixed(1)} frames/s with an animation running, ${(mean / 1024).toFixed(1)} KB a frame (${(mean * fps / 1024).toFixed(0)} KB/s); click to the frame that shows it: median ${((lat[2]! + lat[3]!) / 2).toFixed(0)} ms (min ${lat[0]!.toFixed(0)}, max ${lat[5]!.toFixed(0)})`);
  expect(fps).toBeGreaterThan(5);
  await context.close();
});
