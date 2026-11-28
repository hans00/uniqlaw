// settings `env` / `profiles.<name>.env`: extra environment for agent processes, plain text or secret references.
import { expect, test } from "bun:test";
import { parseSettings, resolveEnvLayers } from "../src/index.ts";

test("profile env wins over the top-level env; secret references are resolved", async () => {
  const s = parseSettings({
    env: { OPENCLI_CDP_ENDPOINT: "http://127.0.0.1:9222", OP_SERVICE_ACCOUNT_TOKEN: { env: "UQ_TEST_OP_TOKEN" } },
    profiles: { main: { provider: "x", env: { OPENCLI_CDP_ENDPOINT: "http://127.0.0.1:9333", BWS_ACCESS_TOKEN: { command: "printf bws-token" } } } },
  });
  expect(await resolveEnvLayers([s.env, s.profiles.main!.env], { UQ_TEST_OP_TOKEN: "op-token" })).toEqual({
    OPENCLI_CDP_ENDPOINT: "http://127.0.0.1:9333", OP_SERVICE_ACCOUNT_TOKEN: "op-token", BWS_ACCESS_TOKEN: "bws-token",
  });
});

test("defaults to empty; a missing secret names its variable", async () => {
  const s = parseSettings({ profiles: { main: { provider: "x" } } });
  expect(s.env).toEqual({});
  expect(s.profiles.main!.env).toEqual({});
  await expect(resolveEnvLayers([{ TOKEN: { env: "UQ_TEST_UNSET" } }], {})).rejects.toThrow("env TOKEN: secret env var UQ_TEST_UNSET is not set");
});

test("invalid variable names are rejected", () => {
  expect(() => parseSettings({ env: { "BAD-NAME": "x" } })).toThrow("env.BAD-NAME");
  expect(() => parseSettings({ env: { A: 1 } })).toThrow();
});
