// Server-sent events out of a byte stream.
export interface Frame { type: string; data: string }

/** Feed it text as it comes; it calls `on` for every complete event. */
export function sseParser(on: (f: Frame) => void): (chunk: string) => void {
  let buf = "";
  return (chunk) => {
    buf += chunk;
    let cut: number;
    while ((cut = buf.indexOf("\n\n")) >= 0) {
      const lines = buf.slice(0, cut).split("\n");
      buf = buf.slice(cut + 2);
      const get = (k: string) => lines.filter((l) => l.startsWith(`${k}: `)).map((l) => l.slice(k.length + 2)).join("\n");
      const data = get("data");
      if (data) on({ type: get("event") || "message", data });
    }
  };
}
