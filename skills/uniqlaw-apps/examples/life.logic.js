// The rules of this app. Each function gets the data model and answers it as it is now.
const W = 14, H = 14, SIZE = 20;

// The picture is part of the data: one square a cell, always in the same place of the list,
// so a generation changes only the squares that turned.
function draw(d) {
  let alive = 0;
  d.scene = d.cells.map((on, i) => {
    alive += on;
    return { type: "rect", id: "c" + i, x: (i % W) * SIZE + 1.5, y: Math.floor(i / W) * SIZE + 1.5,
      width: SIZE - 3, height: SIZE - 3, rx: 4, fill: on ? "success" : "neutral", "fill-opacity": on ? 1 : 0.1 };
  });
  d.alive = alive;
  return { data: d };
}

function next(cells) {
  return cells.map((on, i) => {
    const x = i % W, y = Math.floor(i / W);
    let around = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++)
      if (dx || dy) around += cells[((y + dy + H) % H) * W + (x + dx + W) % W];
    return around === 3 || (on && around === 2) ? 1 : 0;
  });
}

function step(d) {
  const cells = next(d.cells);
  // Nothing moves any more: stop the clock's work.
  if (cells.every((on, i) => on === d.cells[i])) d.running = false; else d.gen += 1;
  d.cells = cells;
  return draw(d);
}

// The clock calls this five times a second while the app is on a screen.
function tick(d) { if (d.running) return step(d); }

function run(d) { d.running = !d.running; return { data: d }; }

// A tap on the board: context.params has where, in the board's own coordinates.
function toggle(d, context) {
  const x = Math.floor(context.params.x / SIZE), y = Math.floor(context.params.y / SIZE);
  if (!(x >= 0 && x < W && y >= 0 && y < H)) return;
  d.cells[y * W + x] = d.cells[y * W + x] ? 0 : 1;
  return draw(d);
}

function random(d) {
  d.cells = d.cells.map(() => (Math.random() < 0.3 ? 1 : 0));
  d.gen = 0;
  return draw(d);
}

function clear(d) {
  d.cells = d.cells.map(() => 0);
  d.gen = 0;
  d.running = false;
  return { ...draw(d), toast: "Cleared" };
}
