(() => {
  const c = window.__c, P = { fg: "#000", neutral: "#666", info: "#00f", success: "#0a0", warning: "#fa0", error: "#f00" };
  // A fixed pseudo-random sequence: the same scenes every run.
  let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296, r = (a, b) => Math.round((a + rnd() * (b - a)) * 100) / 100;
  const tfs = () => { const out = []; if (rnd() < 0.6) out.push(`translate(${r(-20, 20)} ${r(-20, 20)})`); if (rnd() < 0.5) out.push(`rotate(${r(-90, 90)} ${r(0, 200)} ${r(0, 200)})`); if (rnd() < 0.3) out.push(`scale(${r(0.5, 1.6)} ${r(0.5, 1.6)})`); if (rnd() < 0.15) out.push(`skewX(${r(-30, 30)})`); if (rnd() < 0.1) out.push(`matrix(${r(0.7, 1.2)} ${r(-0.3, 0.3)} ${r(-0.3, 0.3)} ${r(0.7, 1.2)} ${r(-10, 10)} ${r(-10, 10)})`); return out.length ? { transform: out.join(" ") } : {}; };
  const paint = () => { const k = rnd(); return k < 0.5 ? { fill: "red" } : k < 0.8 ? { fill: "red", stroke: "blue", "stroke-width": r(1, 8) } : { fill: "none", stroke: "blue", "stroke-width": r(1, 10) }; };
  const shape = (i) => {
    const k = Math.floor(rnd() * 8), x = r(0, 180), y = r(0, 180), id = `n${i}`;
    const base = { id, ...paint(), ...tfs(), ...(rnd() < 0.2 ? { "fill-rule": "evenodd" } : {}) };
    if (k === 0) return { type: "rect", x, y, width: r(5, 60), height: r(5, 60), ...(rnd() < 0.5 ? { rx: r(1, 15), ...(rnd() < 0.5 ? { ry: r(1, 15) } : {}) } : {}), ...base };
    if (k === 1) return { type: "circle", cx: x, cy: y, r: r(3, 30), ...base };
    if (k === 2) return { type: "ellipse", cx: x, cy: y, rx: r(3, 40), ry: r(3, 20), ...base };
    if (k === 3) return { type: "line", x1: x, y1: y, x2: r(0, 200), y2: r(0, 200), ...base, fill: "none", stroke: "blue", "stroke-width": r(2, 10) };
    if (k === 4) return { type: "polygon", points: Array.from({ length: 5 + Math.floor(rnd() * 5) }, () => `${r(x - 30, x + 30)},${r(y - 30, y + 30)}`).join(" "), ...base };
    if (k === 5) return { type: "polyline", points: Array.from({ length: 4 }, () => `${r(x - 30, x + 30)},${r(y - 30, y + 30)}`).join(" "), ...base };
    if (k === 6) return { type: "path", d: `M${x} ${y} c${r(-30, 30)} ${r(-30, 30)} ${r(-30, 30)} ${r(-30, 30)} ${r(-40, 40)} ${r(-40, 40)} s${r(-30, 30)} ${r(-30, 30)} ${r(-40, 40)} ${r(-40, 40)} q${r(-20, 20)} ${r(-20, 20)} ${r(-30, 30)} ${r(-30, 30)} t${r(-20, 20)} ${r(-20, 20)} ${rnd() < 0.5 ? "z" : ""} m${r(-10, 10)} ${r(-10, 10)} h${r(5, 30)} v${r(5, 30)} H${x} z`, ...base };
    return { type: "path", d: `M${x} ${y} a${r(5, 30)} ${r(5, 30)} ${r(0, 90)} ${rnd() < 0.5 ? 1 : 0} ${rnd() < 0.5 ? 1 : 0} ${r(-40, 40)} ${r(-40, 40)} A${r(5, 30)} ${r(5, 30)} ${r(0, 180)} ${rnd() < 0.5 ? 1 : 0} ${rnd() < 0.5 ? 1 : 0} ${r(0, 200)} ${r(0, 200)} L${r(0, 200)} ${r(0, 200)} ${rnd() < 0.6 ? "Z" : ""}`, ...base };
  };
  const cv = document.createElement("canvas"); cv.width = 200; cv.height = 200; const ctx = cv.getContext("2d");
  const out = { scenes: 0, nodes: 0, points: 0, agree: 0, differ: 0, nearEdge: 0, far: [], byCap: { round: 0, butt: 0 } };
  for (let s = 0; s < 40; s++) {
    const nodes = [];
    for (let i = 0; i < 25; i++) { if (rnd() < 0.15) nodes.push({ type: "g", id: rnd() < 0.5 ? `g${i}` : undefined, ...tfs(), children: [shape(`${i}a`), shape(`${i}b`)] }); else nodes.push(shape(i)); }
    for (const n of nodes) if (n.id === undefined) delete n.id;
    const scene = c.canvasScene({ viewBox: [0, 0, 200, 200], nodes }, P);
    if (scene.issues.length) { out.far.push({ issues: scene.issues.slice(0, 2) }); continue; }
    out.scenes++; out.nodes += scene.count;
    // The browser's own answer: the last painted node whose fill or line the point is in. `cap`: how its lines end and join.
    const oracle = (px, py, cap) => {
      const walk = (list, m, owner) => {
        for (let i = list.length - 1; i >= 0; i--) {
          const n = list[i], mm = n.tf.length ? c.multiply(m, c.matrixOf(n.tf)) : m, id = n.id ?? owner;
          if (n.type === "g") { const hit = walk(n.children, mm, id); if (hit !== null) return hit; continue; }
          if (id === undefined || n.type !== "shape") continue;
          const p = new Path2D(c.pathString(n.d));
          ctx.setTransform(mm[0], mm[1], mm[2], mm[3], mm[4], mm[5]);
          ctx.lineWidth = n.strokeWidth; ctx.lineCap = cap === "round" ? "round" : n.cap; ctx.lineJoin = cap === "round" ? "round" : n.join; ctx.miterLimit = n.miter;
          if ((n.fill !== null && ctx.isPointInPath(p, px, py, n.rule)) || (n.stroke !== null && n.strokeWidth > 0 && ctx.isPointInStroke(p, px, py))) return id;
        }
        return null;
      };
      return walk(scene.nodes, c.IDENTITY, undefined);
    };
    for (let k = 0; k < 500; k++) {
      const px = r(0, 200), py = r(0, 200), mine = c.hitTest(scene, px, py), theirs = oracle(px, py, "round");
      out.points++;
      if (mine === oracle(px, py, "butt")) out.byCap.butt++;
      if (mine === theirs) { out.agree++; out.byCap.round++; continue; }
      out.differ++;
      // Is it a point on an edge? Ours and the browser's agree a little way off in every direction but one.
      let same = 0;
      for (const [dx, dy] of [[0.3, 0], [-0.3, 0], [0, 0.3], [0, -0.3]]) if (c.hitTest(scene, px + dx, py + dy) === oracle(px + dx, py + dy, "round")) same++;
      if (same >= 3) out.nearEdge++; else if (out.far.length < 8) { const find = (list, id) => { for (const n of list) { if (n.id === id) return n; if (n.children) { const f = find(n.children, id); if (f) return f; } } }; let off = 0, tot = 0, minD = 9; for (let i = 0; i < 400; i++) { const ang = i * 2.399963, rad = Math.sqrt(i / 400) * 2, qx = px + Math.cos(ang) * rad, qy = py + Math.sin(ang) * rad; tot++; if (c.hitTest(scene, qx, qy) !== oracle(qx, qy, "round")) off++; else if (c.hitTest(scene, qx, qy) === theirs || oracle(qx, qy, "round") === mine) minD = Math.min(minD, rad); }
        out.far.push({ s, px, py, mine, theirs, around: `${off}/${tot} differ within 2 units; nearest point where both give one of the two answers: ${minD.toFixed(2)}`, node: JSON.stringify(find(nodes, theirs && theirs !== mine ? theirs : mine)), other: String(JSON.stringify(find(nodes, mine))).slice(0, 300) }); }
    }
  }
  return out;
})()
