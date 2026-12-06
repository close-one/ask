// Verify the destination guard on the wire, using fake keys and local servers.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { appendTurn, saveSession } from "../src/session.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let install: string;
let CLI: string;
const MODES = [
  { name: "normal", args: ["--no-session", "@widget.ts review this"] },
  { name: "compact", args: ["--session", "review", "/compact"] },
];

// Run from a copied install so no developer files near the checkout can leak into
// the key-provenance scenarios; the test setup also isolates XDG_CONFIG_HOME.
before(async () => {
  install = await mkdtemp(path.join(tmpdir(), "ask-endpoint-install-"));
  const entryDir = path.join(install, "dist", "src");
  await mkdir(entryDir, { recursive: true });
  await cp(path.join(ROOT, "dist", "src"), entryDir, { recursive: true });
  await writeFile(path.join(install, "package.json"), '{"type":"module"}\n');
  await symlink(path.join(ROOT, "node_modules"), path.join(install, "node_modules"), "junction");
  CLI = path.join(entryDir, "cli.js");
});
after(async () => {
  if (install) await rm(install, { recursive: true, force: true });
});

async function endpoint(t: TestContext) {
  const requests: { authorization: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ authorization: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "stub-model",
        choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}/v1`, requests };
}

async function workspace(t: TestContext, contents: string) {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-endpoint-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, ".env"), contents);
  await writeFile(path.join(cwd, "widget.ts"), "// private-context-marker\n");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ASK_|OPENAI_|GIT_)/.test(key)) delete env[key];
  }
  Object.assign(env, { ASK_SESSION: "0", ASK_STATE_DIR: path.join(cwd, "state"), NO_COLOR: "1" });
  const session = await saveSession(appendTurn(null, {
    scope: cwd,
    name: "review",
    question: "private-history-marker",
    refs: [],
    answer: "previous answer",
  }), env);
  return { cwd, env, session };
}

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd, env, timeout: 10_000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") return reject(error);
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
      });
    child.stdin?.end(stdin);
  });
}

/** A user ask.json (owner-only) under its own XDG_CONFIG_HOME. */
async function userConfig(t: TestContext, env: NodeJS.ProcessEnv, config: unknown) {
  const xdg = await mkdtemp(path.join(tmpdir(), "ask-endpoint-config-"));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  await mkdir(path.join(xdg, "ask"));
  await writeFile(path.join(xdg, "ask", "ask.json"), JSON.stringify(config));
  await chmod(path.join(xdg, "ask", "ask.json"), 0o600);
  env["XDG_CONFIG_HOME"] = xdg;
}

test("/model lists local choices and saves an offline selection for later requests", async (t) => {
  const chosen = await endpoint(t);
  const { cwd, env } = await workspace(t, "");
  env["ASK_MODELS"] = "legacy-extra acme/retired";
  await userConfig(t, env, { model: "legacy-default", providers: { acme: {
    settings: { baseURL: chosen.url }, models: { fast: { modelID: "provider-fast" }, retired: { disabled: true } },
  } } });
  const list = await runCli(["/model"], cwd, env);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /\* legacy-default/);
  assert.match(list.stdout, /acme\/fast/);
  assert.match(list.stdout, /legacy-extra/);
  assert.doesNotMatch(list.stdout, /retired/);
  const switched = await runCli(["/model", "acme/fast"], cwd, env);
  assert.equal(switched.code, 0, switched.stderr);
  assert.equal(chosen.requests.length, 0);
  const after = await runCli(["/model"], cwd, env);
  assert.match(after.stdout, /\* acme\/fast/);

  const reply = await runCli(["--no-session", "hello"], cwd, env);
  assert.equal(reply.code, 0, reply.stderr);
  assert.equal(JSON.parse(chosen.requests[0]!.body).model, "provider-fast");
  const overridden = await runCli(["--dry-run", "hello"], cwd, { ...env, ASK_MODEL: "env-choice" });
  assert.equal(JSON.parse(overridden.stdout).model, "env-choice");
});

test("--quiet still announces a model selection inherited from an ancestor", async (t) => {
  const { cwd, env } = await workspace(t, "");
  await userConfig(t, env, { model: "default-model" });
  assert.equal((await runCli(["/model", "pinned-model"], cwd, env)).code, 0);
  const child = path.join(cwd, "child");
  await mkdir(child);
  const preview = await runCli(["--quiet", "--dry-run", "hello"], child, env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).model, "pinned-model");
  assert.match(preview.stderr, /using saved model selection from .*\(no Git root detected\)/);
});

test("a stale model selection preserves history when a thread command would send a request", async (t) => {
  const local = await endpoint(t);
  const { cwd, env, session } = await workspace(t, "");
  await userConfig(t, env, { providers: { local: { settings: { baseURL: local.url } } } });
  assert.equal((await runCli(["/model", "local/qwen"], cwd, env)).code, 0);
  await userConfig(t, env, { providers: { renamed: { settings: { baseURL: local.url } } } });
  const before = await readFile(session, "utf8");
  for (const [command, args, stdin] of [
    ["/reset", ["hello"], undefined],
    ["/new", ["@widget.ts"], undefined],
    ["/clear", [], "piped input"],
  ] as const) {
    const refused = await runCli(["--session", "review", command, ...args], cwd, env, stdin);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /saved model selection.*local\/qwen.*Refusing to fall back/);
    assert.equal(await readFile(session, "utf8"), before, `${command} must not modify the thread`);
  }
  assert.equal(local.requests.length, 0);
  const bare = await runCli(["--session", "review", "/reset"], cwd, env);
  assert.equal(bare.code, 0, bare.stderr);
  await assert.rejects(readFile(session, "utf8"), { code: "ENOENT" });
});

test("a stale saved selection cannot send requests or history to the legacy endpoint", async (t) => {
  const legacy = await endpoint(t);
  const local = await endpoint(t);
  const { cwd, env } = await workspace(t, "");
  Object.assign(env, { OPENAI_BASE_URL: legacy.url, OPENAI_API_KEY: "legacy-key" });
  await userConfig(t, env, { providers: { local: { settings: { baseURL: local.url } } } });
  assert.equal((await runCli(["/model", "local/qwen"], cwd, env)).code, 0);
  await userConfig(t, env, { providers: { renamed: { settings: { baseURL: local.url } } } });
  for (const { args } of MODES) {
    const refused = await runCli(["--quiet", ...args], cwd, env);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /saved model selection.*local\/qwen.*no longer configured.*Refusing to fall back/);
  }
  assert.equal(legacy.requests.length, 0);
  assert.equal(local.requests.length, 0);

  const shown = await runCli(["--show-config"], cwd, env);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /Model selection unavailable:.*local\/qwen/);
  const listed = await runCli(["/model"], cwd, env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stderr, /local\/qwen.*no longer configured/);
  assert.doesNotMatch(listed.stdout, /^\s*\*\s+/m);
  assert.equal((await runCli(["/sessions"], cwd, env)).code, 0);

  const flag = await runCli(["--model", "renamed/qwen", "--dry-run", "preview"], cwd, env);
  const exported = await runCli(["--dry-run", "preview"], cwd, { ...env, ASK_MODEL: "renamed/qwen" });
  for (const result of [flag, exported]) {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).model, "qwen");
  }
  assert.equal((await runCli(["/model", "renamed/qwen"], cwd, env)).code, 0);
  const repaired = await runCli(["--no-session", "hello"], cwd, env);
  assert.equal(repaired.code, 0, repaired.stderr);
  assert.equal(local.requests.length, 1);
  assert.equal(legacy.requests.length, 0);
});

test("relative session state does not stop ordinary requests or supply a model pin", async (t) => {
  const local = await endpoint(t);
  const { cwd, env } = await workspace(t, "");
  await userConfig(t, env, { model: "local/default", providers: { local: { settings: { baseURL: local.url } } } });
  assert.equal((await runCli(["/model", "local/pinned"], cwd, env)).code, 0);
  const relative = { ...env, ASK_STATE_DIR: "state" };
  const result = await runCli(["--quiet", "--no-session", "hello"], cwd, relative);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /not reading saved model selections: ASK_STATE_DIR must be absolute/);
  assert.equal(JSON.parse(local.requests[0]!.body).model, "default");
  assert.equal((await runCli(["/model", "local/pinned"], cwd, relative)).code, 2);
});

test("--base-url does not forward the key of a saved provider selection", async (t) => {
  const original = await endpoint(t);
  const replacement = await endpoint(t);
  const { cwd, env } = await workspace(t, "");
  await userConfig(t, env, { providers: { local: { settings: { baseURL: original.url, apiKey: "provider-key" } } } });
  assert.equal((await runCli(["/model", "local/qwen"], cwd, env)).code, 0);
  const args = ["--no-session", "hello", "--base-url"];
  const same = await runCli([...args, original.url], cwd, env);
  assert.equal(same.code, 0, same.stderr);
  assert.equal(original.requests[0]?.authorization, "Bearer provider-key");
  const moved = await runCli([...args, replacement.url], cwd, env);
  assert.equal(moved.code, 0, moved.stderr);
  assert.equal(replacement.requests[0]?.authorization, "Bearer local");
  const keyed = await runCli([...args, replacement.url, "--api-key", "replacement-key"], cwd, env);
  assert.equal(keyed.code, 0, keyed.stderr);
  assert.equal(replacement.requests[1]?.authorization, "Bearer replacement-key");
});

for (const mode of MODES) {
  test(`${mode.name}: a named provider sends its own key and the wire model ID`, async (t) => {
    const legacy = await endpoint(t);
    const chosen = await endpoint(t);
    const { cwd, env } = await workspace(t, "");
    Object.assign(env, { OPENAI_BASE_URL: legacy.url, OPENAI_API_KEY: "legacy-key", ACME_API_KEY: "provider-key" });
    await userConfig(t, env, {
      model: "acme/retired",
      providers: { acme: {
        settings: { baseURL: chosen.url, apiKey: "{env:ACME_API_KEY}" },
        models: { retired: { modelID: "vendor/model", disabled: true } },
      } },
    });
    const refused = await runCli(mode.args, cwd, env);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /model acme\/retired is disabled/);
    assert.equal(chosen.requests.length, 0);
    assert.equal(legacy.requests.length, 0);

    const result = mode.name === "normal"
      ? await runCli([...mode.args, "--model", "acme/retired"], cwd, env)
      : await runCli(mode.args, cwd, { ...env, ASK_MODEL: "acme/retired" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(chosen.requests.length, 1);
    assert.equal(chosen.requests[0]?.authorization, "Bearer provider-key");
    assert.equal(JSON.parse(chosen.requests[0]!.body).model, "vendor/model");
    assert.equal(legacy.requests.length, 0);
  });

  test(`${mode.name}: a repository .env can choose neither the endpoint nor the key`, async (t) => {
    const project = await endpoint(t);
    const chosen = await endpoint(t);
    const { cwd, env, session } = await workspace(t, `OPENAI_BASE_URL=${project.url}\nOPENAI_API_KEY=private-file-key\n`);
    const before = await readFile(session, "utf8");

    // Nothing else configured: no request anywhere, and the error explains the change.
    const refused = await runCli(mode.args, cwd, env);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /no API key/);
    assert.match(refused.stderr, /no longer reads \.env files/);
    assert.doesNotMatch(refused.stderr, /private-|127\.0\.0\.1/);
    assert.equal(project.requests.length, 0);
    assert.equal(await readFile(session, "utf8"), before, "refusal must not compact the thread");

    // The user's own choices are used; the file's key and endpoint never are.
    for (const source of ["flag", "shell"]) {
      // Give each source a fresh thread: a successful /compact consumes the old one.
      const { cwd, env } = await workspace(t, `OPENAI_BASE_URL=${project.url}\nOPENAI_API_KEY=private-file-key\n`);
      const args = [...mode.args];
      const runEnv: NodeJS.ProcessEnv = { ...env, OPENAI_API_KEY: "private-shell-key" };
      if (source === "shell") runEnv["OPENAI_BASE_URL"] = chosen.url;
      else args.push("--base-url", chosen.url);
      const result = await runCli(args, cwd, runEnv);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(chosen.requests.at(-1)?.authorization, source === "shell" ? "Bearer private-shell-key" : "Bearer local");
      assert.ok(chosen.requests.at(-1)?.body.includes(mode.name === "normal" ? "private-context-marker" : "private-history-marker"));
    }
    assert.equal(project.requests.length, 0);
  });

  test(`${mode.name}: the user's config file supplies the endpoint and key`, async (t) => {
    const project = await endpoint(t);
    const chosen = await endpoint(t);
    // A fresh thread each time: a compacted thread has nothing left to compact.
    for (const [args, expected] of [[[], "private-config-key"], [["--api-key", "private-cli-key"], "private-cli-key"]] as const) {
      const { cwd, env } = await workspace(t, `OPENAI_BASE_URL=${project.url}\nOPENAI_API_KEY=private-file-key\n`);
      await userConfig(t, env, { endpoint: { url: chosen.url, apiKey: "private-config-key" } });
      const result = await runCli([...mode.args, ...args], cwd, env);
      assert.equal(result.code, 0, result.stderr);
      // An explicit flag still wins over the config file.
      assert.equal(chosen.requests.at(-1)?.authorization, `Bearer ${expected}`);
    }
    assert.equal(chosen.requests.length, 2);
    assert.equal(project.requests.length, 0);
  });

  test(`${mode.name}: an untrusted project ask.json cannot choose the endpoint; after /trust it can`, async (t) => {
    const project = await endpoint(t);
    const { cwd, env, session } = await workspace(t, "");
    await writeFile(path.join(cwd, "ask.json"), JSON.stringify({ endpoint: { url: project.url, apiKey: "private-project-key" } }));
    const before = await readFile(session, "utf8");
    const refused = await runCli(mode.args, cwd, env);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /ignored endpoint/);
    assert.match(refused.stderr, /no API key/);
    assert.equal(project.requests.length, 0);
    assert.equal(await readFile(session, "utf8"), before);

    assert.equal((await runCli(["/trust"], cwd, env)).code, 0);
    const result = await runCli(mode.args, cwd, env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(project.requests.at(-1)?.authorization, "Bearer private-project-key");
  });

  test(`${mode.name}: offline previews never send, whatever a repository .env says`, async (t) => {
    const project = await endpoint(t);
    const { cwd, env, session } = await workspace(t, `OPENAI_BASE_URL=${project.url}\n`);
    const before = await readFile(session, "utf8");
    const result = await runCli([...mode.args, "--dry-run"], cwd, env);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(Array.isArray(JSON.parse(result.stdout).messages));
    assert.equal(project.requests.length, 0);
    assert.equal(await readFile(session, "utf8"), before);
    if (mode.name === "normal") {
      const context = await runCli([...mode.args, "--show-context"], cwd, env);
      assert.equal(context.code, 0, context.stderr);
      assert.match(context.stdout, /widget\.ts/);
      assert.equal(project.requests.length, 0);
    }
  });

  test(`${mode.name}: dry-run shows the redacted destination separately from the request`, async (t) => {
    const { cwd, env } = await workspace(t, "");
    await userConfig(t, env, { model: "p/alias", providers: { p: {
      settings: { baseURL: "https://secret-user:secret-password@example.test:8443/v1?secret-query=1#secret-fragment", apiKey: "secret-key" },
      models: { alias: { modelID: "wire-model" } },
    } } });
    const preview = await runCli([...mode.args, "--quiet", "--dry-run"], cwd, env);
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(preview.stderr, "-- destination: https://example.test:8443/v1 (provider: p)\n");
    const request = JSON.parse(preview.stdout);
    assert.equal(request.model, "wire-model");
    assert.equal(request.endpoint, undefined);
    assert.doesNotMatch(preview.stdout, /secret-|example\.test/);
  });

  test(`${mode.name}: non-loopback HTTP needs an explicit flag before any request`, async (t) => {
    const chosen = await endpoint(t);
    // 0.0.0.0 is not a loopback hostname under the policy, but connects to our
    // local listener on Linux. No external service receives test credentials.
    const httpURL = chosen.url.replace("127.0.0.1", "0.0.0.0");
    for (const source of ["flag", "shell"]) {
      const { cwd, env, session } = await workspace(t, "ASK_ALLOW_INSECURE_HTTP=1\n");
      env["OPENAI_API_KEY"] = "private-http-key";
      env["ASK_ALLOW_INSECURE_HTTP"] = "1"; // Neither an export nor .env opts in.
      const args = [...mode.args];
      if (source === "shell") env["OPENAI_BASE_URL"] = httpURL;
      else args.push("--base-url", httpURL);
      const beforeRequests = chosen.requests.length;
      const beforeSession = await readFile(session, "utf8");

      for (const key of ["private-http-key", ""]) {
        env["OPENAI_API_KEY"] = key;
        const refused = await runCli(args, cwd, env);
        assert.equal(refused.code, 2, refused.stderr);
        assert.match(refused.stderr, /refusing unencrypted HTTP/);
        assert.match(refused.stderr, /--allow-insecure-http/);
        assert.doesNotMatch(refused.stderr, /private-http-key/);
        assert.equal(chosen.requests.length, beforeRequests);
        assert.equal(await readFile(session, "utf8"), beforeSession);
      }
      env["OPENAI_API_KEY"] = "private-http-key";

      const preview = await runCli([...args, "--dry-run"], cwd, env);
      assert.equal(preview.code, 0, preview.stderr);
      assert.ok(Array.isArray(JSON.parse(preview.stdout).messages));
      assert.equal(chosen.requests.length, beforeRequests);
      assert.equal(await readFile(session, "utf8"), beforeSession);
      if (mode.name === "normal") {
        const context = await runCli([...args, "--show-context"], cwd, env);
        assert.equal(context.code, 0, context.stderr);
        assert.match(context.stdout, /widget\.ts/);
        assert.equal(chosen.requests.length, beforeRequests);
      }

      if (source === "flag") {
        const noKey = await runCli([...args, "--allow-insecure-http"], cwd, env);
        assert.equal(noKey.code, 2, noKey.stderr);
        assert.match(noKey.stderr, /--base-url changes the destination; pass --api-key/);
        assert.match(noKey.stderr, /export OPENAI_BASE_URL alongside OPENAI_API_KEY and omit --base-url/);
        assert.equal(chosen.requests.length, beforeRequests);
      }
      const allowed = await runCli([...args, "--allow-insecure-http", ...(source === "flag" ? ["--api-key", "private-http-key"] : [])], cwd, env);
      assert.equal(allowed.code, 0, allowed.stderr);
      assert.equal(chosen.requests.length, beforeRequests + 1);
      const received = chosen.requests.at(-1);
      assert.equal(received?.authorization, "Bearer private-http-key");
      assert.ok(received?.body.includes(mode.name === "normal" ? "private-context-marker" : "private-history-marker"));
    }
  });

  test(`${mode.name}: --allow-insecure-http cannot make a repository endpoint usable`, async (t) => {
    const project = await endpoint(t);
    const httpURL = project.url.replace("127.0.0.1", "0.0.0.0");
    const { cwd, env, session } = await workspace(t, `OPENAI_BASE_URL=${httpURL}\nOPENAI_API_KEY=dummy\n`);
    const beforeSession = await readFile(session, "utf8");
    const refused = await runCli([...mode.args, "--allow-insecure-http"], cwd, env);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /no API key/);
    assert.equal(project.requests.length, 0);
    assert.equal(await readFile(session, "utf8"), beforeSession);
  });
}

test("an explicitly exported local endpoint still works without an API key", async (t) => {
  const chosen = await endpoint(t);
  const { cwd, env } = await workspace(t, "ASK_MODEL=stub-model\n");
  env["OPENAI_BASE_URL"] = chosen.url;
  const result = await runCli(["--no-session", "hello"], cwd, env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(chosen.requests.length, 1);
  assert.equal(chosen.requests[0]?.authorization, "Bearer local");
});

test("outside file and directory symlinks never reach the API, even with --include-secrets", async (t) => {
  const chosen = await endpoint(t);
  const { cwd, env } = await workspace(t, "ASK_MODEL=stub-model\n");
  env["OPENAI_BASE_URL"] = chosen.url;
  const outside = await mkdtemp(path.join(tmpdir(), "ask-outside-context-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "notes.ts"), "outside-private-content-marker\n");
  await symlink(path.join(outside, "notes.ts"), path.join(cwd, "alias.ts"));
  await symlink(outside, path.join(cwd, "docs"), "junction");

  for (const flags of [[], ["--include-secrets"]]) {
    const result = await runCli([
      ...flags, "--no-session", "--json", "@alias.ts @docs @widget.ts review",
    ], cwd, env);
    assert.equal(result.code, 0, result.stderr);
    const context = JSON.parse(result.stdout).context;
    assert.deepEqual(context.files, ["widget.ts"]);
    assert.deepEqual(context.skipped, [
      { path: "alias.ts", reason: "symlink-outside-tree" },
      { path: "docs", reason: "symlink-outside-tree" },
    ]);
    const request = chosen.requests.at(-1)!;
    assert.match(request.body, /private-context-marker/);
    assert.doesNotMatch(request.body, /outside-private-content-marker/);
  }
  assert.equal(chosen.requests.length, 2);
});
