// Fingers on a remote desktop (docs §22).
import { expect, test } from "bun:test";
import { TouchView, type Pt } from "../src/app/touch.ts";

function setup(control: boolean) {
  const did: string[] = [];
  const at = (p: Pt) => `${Math.round(p.x)},${Math.round(p.y)}`;
  const v = new TouchView({ view: () => {}, click: (p, b) => did.push(`click${b} ${at(p)}`), drag: (p, ph) => did.push(`${ph} ${at(p)}`), wheel: (_, dx, dy) => did.push(`wheel ${dx},${dy}`) }, { w: 400, h: 300 });
  v.control = control;
  return { v, did };
}
const p = (x: number, y: number): Pt => ({ x, y });

test("only watching: nothing reaches the desktop; two taps zoom in and out, a finger looks around", () => {
  const { v, did } = setup(false);
  const tap = (a: Pt) => { v.start([a]); v.end([]); };
  v.start([p(100, 100)]); v.move([p(150, 150)]); v.end([]);
  expect(v.view).toEqual({ z: 1, x: 0, y: 0 });
  tap(p(200, 150)); tap(p(200, 150));
  expect(v.view).toEqual({ z: 2.5, x: -300, y: -225 });
  v.start([p(100, 100)]); v.move([p(150, 90)]); v.end([]);
  expect(v.view).toEqual({ z: 2.5, x: -250, y: -235 });
  v.start([p(0, 0)]); v.move([p(9000, 9000)]); v.end([]); // not past its edge
  expect(v.view).toEqual({ z: 2.5, x: 0, y: 0 });
  tap(p(10, 10)); tap(p(10, 10));
  expect(v.view.z).toBe(1);
  expect(did).toEqual([]);
});

test("taken over: tap, drag, hold", async () => {
  const { v, did } = setup(true);
  v.start([p(10, 20)]); v.move([p(13, 22)]); v.end([]);
  v.start([p(10, 20)]); v.move([p(40, 20)]); v.move([p(50, 60)]); v.end([]);
  expect(did.splice(0)).toEqual(["click1 10,20", "down 10,20", "move 40,20", "move 50,60", "up 50,60"]);
  v.start([p(5, 5)]); await Bun.sleep(550); v.end([]);
  expect(did).toEqual(["click2 5,5"]);
});

test("two fingers scroll in the desktop; zoomed in they look around first", () => {
  const { v, did } = setup(true);
  const two = (y: number) => [p(100, y), p(160, y)];
  v.start([p(100, 200)]); v.start(two(200)); v.move(two(150)); v.end([p(100, 150)]); v.move([p(100, 20)]); v.end([]);
  expect(did.splice(0)).toEqual(["wheel 0,50"]); // and no click from the finger that stayed
  v.zoom(2, p(200, 150));
  v.start(two(200)); v.move(two(100)); v.move(two(0)); v.end([]);
  expect(v.view).toEqual({ z: 2, x: -200, y: -300 });
  expect(did).toEqual(["wheel 0,50"]);
});

test("a pinch zooms about the fingers", () => {
  const { v, did } = setup(true);
  v.start([p(150, 150), p(250, 150)]); v.move([p(130, 150), p(270, 150)]); v.move([p(60, 150), p(340, 150)]); v.end([]);
  expect(v.view).toEqual({ z: 2, x: -200, y: -150 });
  expect(did).toEqual([]);
});

test("a second finger, a cancelled touch or giving it back let the button go", () => {
  const { v, did } = setup(true);
  const drag = () => { v.start([p(0, 0)]); v.move([p(50, 0)]); };
  drag(); v.start([p(50, 0), p(90, 0)]); v.end([]);
  drag(); v.end([], true);
  drag(); v.stop(); v.move([p(80, 0)]); v.end([]);
  expect(did).toEqual(Array(3).fill(["down 0,0", "move 50,0", "up 50,0"]).flat());
  did.length = 0;
  v.start([p(0, 0)]); v.end([], true);
  expect(did).toEqual([]);
});

test("turning the phone keeps the same part in view", () => {
  const { v } = setup(false);
  v.zoom(2, p(200, 150));
  v.resize(300, 400);
  expect(v.view).toEqual({ z: 2, x: -150, y: -200 });
});
