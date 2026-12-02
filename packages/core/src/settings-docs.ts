// Field descriptions for the console's settings form, generated from the JSDoc in config.ts
// (`bun scripts/settings-docs.ts`; a test fails when they drift).
import docs from "./settings-docs.json" with { type: "json" };

export const SETTINGS_DOCS: Record<string, string> = docs;

/** Put each description on its field of a JSON Schema ("a.b", "rec.*.c", "list[]"), in place; returns the schema. */
export function describeSchema<T>(schema: T, d: Record<string, string> = SETTINGS_DOCS): T {
  const visit = (node: unknown, path: string) => {
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown>;
    if (path && d[path] && typeof n.description !== "string") n.description = d[path];
    for (const k of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(n[k])) for (const v of n[k] as unknown[]) visit(v, path);
    if (n.properties && typeof n.properties === "object") for (const [k, v] of Object.entries(n.properties)) visit(v, path ? `${path}.${k}` : k);
    if (n.additionalProperties && typeof n.additionalProperties === "object") visit(n.additionalProperties, `${path}.*`);
    if (n.items && typeof n.items === "object") visit(n.items, `${path}[]`);
  };
  visit(schema, "");
  return schema;
}
