// Loops in tool schemas that Gemini refuses (src/schema-loops.ts), on schemas as zod and MCP servers write them.
import { expect, test } from "bun:test";
import { z } from "zod";
import { openRefLoops, requiredRefLoops } from "../src/index.ts";

const linked = (next: Record<string, unknown>, required: string[]) => ({ type: "object", properties: { node: { $ref: "#/$defs/node" } }, required: ["node"],
  $defs: { node: { type: "object", properties: { id: { type: "string" }, next }, required } } });
const self = { $ref: "#/$defs/node" };

test("zod's JSON value is found where Gemini reported it: in the map, not in the list", () => {
  const schema = z.toJSONSchema(z.object({ value: z.json().optional() }), { target: "draft-7", io: "input" });
  // Gemini's own words: "… was found at definitions.__schema0.anyOf.5.additionalProperties".
  expect(requiredRefLoops(schema)).toEqual(["definitions.__schema0.anyOf.5.additionalProperties"]);
  const open = openRefLoops(schema) as unknown as { definitions: { __schema0: { anyOf: Record<string, unknown>[] } } };
  expect(requiredRefLoops(open)).toEqual([]);
  expect(open.definitions.__schema0.anyOf[5]!.additionalProperties).toEqual({});
  expect(open.definitions.__schema0.anyOf[4]).toEqual({ type: "array", items: { $ref: "#/definitions/__schema0" } }); // what is allowed stays
  expect(requiredRefLoops(schema)).toHaveLength(1); // the one given is not changed
});

test("a loop is fine where a value may end: an optional or nullable property, a list that may be empty", () => {
  for (const ok of [linked(self, ["id"]), linked({ anyOf: [self, { type: "null" }] }, ["id", "next"]), linked({ type: "array", items: self }, ["next"]),
    { type: "object", properties: { children: { type: "array", items: { $ref: "#" } } }, required: ["children"] }]) {
    expect(requiredRefLoops(ok)).toEqual([]);
    expect(openRefLoops(ok)).toBe(ok);
  }
  expect(requiredRefLoops(linked(self, ["next"]))).toEqual(["$defs.node.properties.next"]);
  expect(requiredRefLoops(linked({ type: "array", items: self, minItems: 1 }, ["next"]))).toEqual(["$defs.node.properties.next.items"]);
});

test("loops through several definitions, crossing loops and references to nowhere", () => {
  const two = { $defs: { a: { type: "object", properties: { b: { $ref: "#/$defs/b" } }, required: ["b"] }, b: { allOf: [{ $ref: "#/$defs/a", description: "an a" }] } }, $ref: "#/$defs/a" };
  expect(requiredRefLoops(two)).toEqual(["$defs.a.properties.b", "$defs.b.allOf.0"]);
  const open = openRefLoops(two);
  expect(requiredRefLoops(open)).toEqual([]);
  expect(JSON.stringify(open).match(/\$ref/g)).toHaveLength(2); // one opened is enough
  expect(openRefLoops({ $defs: { x: { $ref: "#/$defs/x" } } })).toEqual({ $defs: { x: {} } } as never);
  for (const odd of [{ $ref: "#/$defs/none" }, { $ref: "other.json" }, { $ref: "#/%" }, { $ref: 3 }, true, undefined, null, []]) expect(openRefLoops(odd)).toBe(odd);
  // A property may be called like a keyword.
  expect(requiredRefLoops({ type: "object", properties: { $ref: { type: "string" }, items: { type: "string" } }, required: ["$ref"] })).toEqual([]);
});
