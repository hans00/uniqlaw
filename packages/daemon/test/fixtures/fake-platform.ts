import { z } from "zod";
import { definePlugin, type InboundSink } from "@uniqlaw/core";
import { FakePlatform } from "../../../core/test/fakes.ts";

export const instances: (FakePlatform & { sink?: InboundSink })[] = [];
export default definePlugin({
  kind: "platform", name: "tg", configSchema: z.object({ token: z.string() }),
  create: () => {
    const p = new FakePlatform() as FakePlatform & { sink?: InboundSink };
    p.start = async (sink: InboundSink) => { p.sink = sink; };
    // User 7 has a profile picture; nobody else does.
    (p as { picture?: unknown }).picture = async (o: { userId?: string }) =>
      o.userId === "7" ? { body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]), type: "image/png" } : undefined;
    instances.push(p);
    return p;
  },
});
