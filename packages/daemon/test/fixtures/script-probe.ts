// Compiled into a binary by scripts-compiled.test.ts, beside the thread's program, as the packaging scripts do.
import { Scripts } from "@uniqlaw/apps";
const s = new Scripts();
console.log(JSON.stringify(await s.run({ code: "function f(d) { return { data: d.n + 1 }; }", fn: "f", data: { n: 1 }, context: {}, now: 0, seed: 0 })));
s.stop();
