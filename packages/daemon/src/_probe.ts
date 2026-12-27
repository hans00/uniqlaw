import { Scripts } from "@uniqlaw/apps";
const s = new Scripts();
console.log(import.meta.url, JSON.stringify(await s.run({ code: "function f(d){return {data:d.n+1}}", fn: "f", data: { n: 1 }, context: {}, now: 0, seed: 0 })));
s.stop();
