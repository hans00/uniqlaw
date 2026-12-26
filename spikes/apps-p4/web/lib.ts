// The shared Canvas module for a page: window.__c.
import * as c from "../../../packages/console/src/app/apps-canvas.ts";
(globalThis as unknown as { __c: typeof c }).__c = c;
