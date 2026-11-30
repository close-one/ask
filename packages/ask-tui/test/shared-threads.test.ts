import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import fs, { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { createClient, type OneShotRequest } from "@codehaus-au/ask/internal/chat";
import { appendTurn, applyCompaction, commitThread, currentPointerPath, loadSession, readCurrentSession, readThread, sessionBackupPath, sessionMessages, sessionPath } from "@codehaus-au/ask/internal/session";
import { TuiChat } from "../src/chat.ts";
import { dispatchCommand } from "../src/commands.ts";

test("/reset deletes exact saved threads and replaces the current thread only", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-tui-reset-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const work = { scope: cwd, name: "work", env };
  const other = { ...work, name: "workshop" };
  async function compact(key: typeof work, select: boolean) {
    const thread = appendTurn(null, { ...key, question: "question", answer: "reply", refs: [] });
    const revision = await commitThread(key, thread, null, select ? "select" : undefined);
    await commitThread(key, applyCompaction(thread, "summary"), revision, "compact");
    await stat(sessionBackupPath(key));
  }
  await compact(work, true);
  await compact(other, false);
  const chat = await TuiChat.launch(createClient({ apiKey: "test" }), { cwd, env });
  let clears = 0;
  const opened: string[] = [];
  const command = (text: string) => dispatchCommand(text, chat, {
    clear: () => { clears++; }, openManager: mode => { opened.push(mode); },
    quit() {}, review() {}, copy() {}, addText() {}, rejected() {}, applied() {}, compacted() {},
  });
  await command("/reset");
  assert.deepEqual(opened, ["reset"]);
  await assert.rejects(command("/reset works"), /No saved thread named works/);
  assert.ok((await readThread(other)).session);
  const active = await readThread(work);
  await command("/reset workshop");
  assert.equal((await readThread(other)).session, null);
  await assert.rejects(stat(sessionBackupPath(other)), { code: "ENOENT" });
  assert.deepEqual(await readThread(work), active);
  assert.equal(await readCurrentSession(cwd, env), "work");
  assert.equal(clears, 0);

  // Do not delete a more recent revision than the one displayed in the TUI.
  const updated = appendTurn(active.session, { ...work, question: "newer", answer: "from CLI", refs: [] });
  await commitThread(work, updated, active.revision);
  await assert.rejects(command("/reset work"), /changed in another process/);
  assert.deepEqual((await readThread(work)).session?.turns, updated.turns);
  await chat.switchThread("work");
  await command("/reset work");
  assert.equal(clears, 1);
  assert.equal((await readThread(work)).session, null);
  await assert.rejects(stat(sessionBackupPath(work)), { code: "ENOENT" });
  const fresh = chat.threadName;
  assert.ok(fresh && fresh !== "work");
  assert.equal(await readCurrentSession(cwd, env), fresh);
  assert.deepEqual(chat.transcriptTurns, []);
  assert.deepEqual((await readThread({ ...work, name: fresh })).session?.turns, []);
});

test("TUI launch uses the shared default thread unless sessions are disabled", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-tui-launch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const client = createClient({ apiKey: "test" });
  assert.equal((await TuiChat.launch(client, { cwd, env }, { noSession: true })).threadName, null);
  assert.equal((await TuiChat.launch(client, { cwd, env: { ...env, ASK_SESSION: "0" } })).threadName, null);
  await assert.rejects(stat(env.ASK_STATE_DIR), { code: "ENOENT" });

  const chat = await TuiChat.launch(client, { cwd, env });
  assert.equal(chat.threadName, "default");
  assert.equal(chat.resumedThreadName, null);
  assert.deepEqual((await readThread({ scope: cwd, name: "default", env })).session?.turns, []);
  await chat.renameThread("work");
  assert.equal(await readCurrentSession(cwd, env), "work");
  const resumed = await TuiChat.launch(client, { cwd, env });
  assert.equal(resumed.threadName, "work");
  assert.equal(resumed.resumedThreadName, "work", "an existing empty thread still counts as resumed");
});

test("creating a missing thread on plain launch preserves a concurrent explicit switch", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-launch-switch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const client = createClient({ apiKey: "test" });
  const other = new TuiChat(client, { cwd, env });
  await other.newThread("work");
  const key = { scope: cwd, name: "work", env };
  const file = sessionPath(key);
  await rm(file);

  // Launch has already resolved "work" when it starts looking for the record.
  const read = fs.readFile;
  let switched = false;
  const hook = t.mock.method(fs, "readFile", async (...args: Parameters<typeof read>) => {
    if (!switched && args[0] === file) { switched = true; await other.newThread("other"); }
    return read(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  const launched = await TuiChat.launch(client, { cwd, env });
  assert.ok(switched);
  assert.equal(launched.threadName, "work");
  assert.deepEqual((await readThread(key)).session?.turns, []);
  assert.equal(await readCurrentSession(cwd, env), "other");
});

test("a switch that recreates a reset thread keeps the shared selection", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-reset-switch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const client = createClient({ apiKey: "test" });
  const chat = new TuiChat(client, { cwd, env });
  await chat.newThread("work");
  const key = { scope: cwd, name: "work", env };
  const lock = `${sessionPath(key)}.lock`;
  const remove = fs.rm;
  let switched = false;
  const hook = t.mock.method(fs, "rm", async (...args: Parameters<typeof remove>) => {
    await remove(...args);
    // Run the explicit switch at the first instant recreation is permitted.
    if (!switched && args[0] === lock) {
      switched = true;
      await new TuiChat(client, { cwd, env }).switchThread("work");
    }
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(await chat.resetThread(), { current: true });
  assert.ok(switched);
  assert.match(chat.threadName!, /^thread-/);
  assert.equal(await readCurrentSession(cwd, env), "work");
});

test("/session shows the legacy file until the first write migrates it", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-legacy-report-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const key = { scope: cwd, name: "default", env };
  const file = sessionPath(key);
  const legacy = path.join(env.ASK_STATE_DIR, "sessions", path.basename(file));
  const turn = appendTurn(null, { ...key, question: "old question", answer: "old answer", refs: [] });
  await mkdir(path.dirname(legacy), { recursive: true });
  await writeFile(legacy, JSON.stringify({ ...turn, version: 1 }));
  const chat = await TuiChat.launch(createClient({ apiKey: "test" }), { cwd, env });
  assert.ok(chat.sessionReport().includes(`File: ${legacy}\n`));
  await assert.rejects(stat(file), { code: "ENOENT" });
  await writeFile(path.join(cwd, "notes.txt"), "notes");
  await chat.attach("notes.txt");
  assert.ok(chat.sessionReport().includes(`File: ${file}\n`));
  assert.deepEqual((await readThread(key)).session?.turns, turn.turns);
});

for (const pointer of ["absent", "blank", "invalid", "switched"]) {
  test(`renaming the implicit default preserves the effective selection on restart (${pointer} pointer)`, async t => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ask-tui-rename-default-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const env = { ASK_STATE_DIR: path.join(cwd, "state") };
    const client = createClient({ apiKey: "test" });
    const key = { scope: cwd, name: "default", env };
    const thread = appendTurn(null, { ...key, question: "CLI question", answer: "CLI reply", refs: [] });
    const revision = await commitThread(key, thread, null);
    if (pointer === "blank" || pointer === "invalid") {
      const file = currentPointerPath(cwd, env);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, pointer === "blank" ? "\n" : "not a thread\n");
    }

    const chat = await TuiChat.launch(client, { cwd, env });
    assert.equal(chat.resumedThreadName, key.name);
    assert.equal(await readCurrentSession(cwd, env), null, "passive resume does not create a pointer");
    assert.equal((await readThread(key)).revision, revision);
    if (pointer === "switched") await new TuiChat(client, { cwd, env }).newThread("other");

    await chat.renameThread("review-notes");
    assert.equal(chat.threadName, "review-notes");
    assert.deepEqual((await readThread({ ...key, name: "review-notes" })).session?.turns, thread.turns);

    const restarted = await TuiChat.launch(client, { cwd, env });
    assert.equal(restarted.resumedThreadName, pointer === "switched" ? "other" : "review-notes");
    assert.deepEqual(restarted.transcriptTurns, pointer === "switched" ? [] : thread.turns);
    assert.equal((await readThread(key)).session, null, "restart does not recreate default");
  });
}

test("TUI launch with ASK_SESSION opens or creates a thread without selecting it for other shells", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-tui-launch-override-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const client = createClient({ apiKey: "test" });
  const options = { cwd, env };
  const override = { cwd, env: { ...env, ASK_SESSION: "private" } };
  const key = { scope: cwd, name: "private", env };

  const work = new TuiChat(client, options);
  await work.newThread("work");
  const created = await TuiChat.launch(client, override);
  assert.equal(created.threadName, key.name);
  assert.equal(created.resumedThreadName, null);
  assert.deepEqual((await readThread(key)).session?.turns, []);
  assert.equal(await readCurrentSession(cwd, env), "work");

  await writeFile(path.join(cwd, "private.txt"), "private attachment");
  await created.attach("private.txt");
  const resumed = await TuiChat.launch(client, override);
  assert.equal(resumed.resumedThreadName, key.name);
  assert.deepEqual(resumed.attachmentPaths, ["private.txt"]);
  assert.equal(await readCurrentSession(cwd, env), "work");
  assert.deepEqual((await TuiChat.launch(client, options)).attachmentPaths, []);

  await resumed.switchThread(key.name);
  assert.equal(await readCurrentSession(cwd, env), key.name, "explicit selection updates the pointer");
});

test("resetting an ASK_SESSION override keeps the shared thread selected", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-reset-override-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const client = createClient({ apiKey: "test" });
  await new TuiChat(client, { cwd, env }).newThread("work");
  const chat = await TuiChat.launch(client, { cwd, env: { ...env, ASK_SESSION: "private" } });

  await chat.resetThread();
  assert.match(chat.threadName ?? "", /^thread-/);
  assert.deepEqual((await readThread({ scope: cwd, name: chat.threadName!, env })).session?.turns, []);
  assert.equal((await readThread({ scope: cwd, name: "private", env })).session, null);
  assert.equal((await TuiChat.launch(client, { cwd, env })).resumedThreadName, "work");
});

test("TUI launch leaves an expired thread untouched until explicit selection or an update", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-tui-launch-expired-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const client = createClient({ apiKey: "test" });
  await writeFile(path.join(cwd, "notes.txt"), "old attachment");
  await writeFile(path.join(cwd, "new.txt"), "new attachment");

  for (const action of ["switch", "attach"]) {
    const key = { scope: cwd, name: action, env };
    const old = appendTurn(null, { ...key, question: "old prompt", answer: "old reply", refs: ["notes.txt"],
      now: new Date("2000-01-01T00:00:00Z") });
    const revision = await commitThread(key, old, null, "select");
    assert.equal(await loadSession(key), null, "CLI idle TTL excludes the old thread");

    const chat = await TuiChat.launch(client, { cwd, env });
    assert.equal(chat.resumedThreadName, key.name);
    assert.deepEqual(chat.prompts, ["old prompt"]);
    assert.deepEqual(chat.attachmentPaths, ["notes.txt"]);
    assert.equal((await readThread(key)).revision, revision, "launch does not rewrite the thread");
    assert.equal(await loadSession(key), null, "launch does not revive the expired thread for the CLI");

    if (action === "switch") await chat.switchThread(key.name);
    else await chat.attach("new.txt");
    const refreshed = await loadSession(key);
    assert.ok(refreshed, `${action} refreshes the CLI idle TTL`);
    assert.notEqual(refreshed.updatedAt, old.updatedAt);
  }
});

test("TUI --new selects an empty saved thread without changing the previous one", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-tui-launch-new-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const client = createClient({ apiKey: "test" });
  const previous = await TuiChat.launch(client, { cwd, env });
  await writeFile(path.join(cwd, "a.ts"), "const x = 1;");
  await previous.attach("a.ts");
  const oldKey = { scope: cwd, name: "default", env };
  const before = await readThread(oldKey);

  await assert.rejects(TuiChat.launch(client, { cwd, env }, { newThread: true, noSession: true }), /cannot be combined/);
  const fresh = await TuiChat.launch(client, { cwd, env: { ...env, ASK_SESSION: "0" } }, { newThread: true });
  const name = fresh.threadName;
  assert.ok(name && name !== previous.threadName);
  assert.equal(fresh.resumedThreadName, null);
  assert.deepEqual(fresh.savedTurns, []);
  assert.deepEqual(fresh.attachmentPaths, []);
  assert.deepEqual((await readThread({ ...oldKey, name })).session?.turns, []);
  assert.deepEqual(await readThread(oldKey), before);
  assert.equal(await readCurrentSession(cwd, env), name);
});

test("TUI restores the full display transcript after repeated CLI compaction", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-compact-restart-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ASK_STATE_DIR: path.join(cwd, "state") };
  const key = { scope: cwd, name: "work", env };
  const turn = (question: string, answer: string) => ({ ...key, question, answer, refs: [] });
  const first = applyCompaction(appendTurn(null, turn("first", "first reply")), "first summary");
  const second = applyCompaction(appendTurn(first, turn("second", "second reply")), "second summary");
  const saved = appendTurn(second, turn("third", "third reply"));
  await commitThread(key, saved, null, "select");

  const chat = await TuiChat.launch(createClient({ apiKey: "test" }), { cwd, env });
  assert.deepEqual(chat.transcriptTurns.map(t => t.answer), [
    "first reply", "first summary", "second reply", "second summary", "third reply",
  ]);
  assert.deepEqual(sessionMessages((await readThread(key)).session).map(m => m.content), [
    "<conversation-summary>\nsecond summary\n</conversation-summary>", "third", "third reply",
  ]);
  await chat.clearConversation();
  assert.deepEqual(chat.transcriptTurns, []);
  assert.equal((await readThread(key)).session?.transcriptPrefix, undefined);
});

test("CLI/TUI handoff survives restart, context changes, and conflicts without additional completions", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ask-handoff-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...process.env, ASK_STATE_DIR: path.join(cwd, "state") };
  const requests: OneShotRequest[] = [];
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw) as OneShotRequest);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "stub", usage: { prompt_tokens: 17, completion_tokens: 3 },
      choices: [{ finish_reason: "stop", message: { content: `answer ${requests.length}` } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== "string");
  const baseURL = `http://127.0.0.1:${addr.port}/v1`;
  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve("@codehaus-au/ask/package.json")), "dist/src/cli.js");
  async function ask(...args: string[]) {
    const p = spawn(process.execPath, [cli, "--base-url", baseURL, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; p.stdout.on("data", s => { output += s; }); p.stderr.on("data", s => { output += s; });
    const code = await new Promise(resolve => p.once("close", resolve));
    assert.equal(code, 0, output); return output;
  }
  const open = () => new TuiChat(createClient({ apiKey: "test", baseURL, maxRetries: 0 }), { cwd, env, scope: cwd });
  const chat = open();
  await writeFile(path.join(cwd, "a.ts"), "FIRST_FILE");
  await chat.submit("temporary question");
  await assert.rejects(stat(env.ASK_STATE_DIR), { code: "ENOENT" });
  await ask("--session", "work", "@a.ts cli question");
  await assert.rejects(chat.switchThread("work"), /unused name/);
  assert.equal(chat.lastAnswer, "answer 1");
  await chat.switchThread("docs");
  await chat.switchThread("work");
  assert.equal(chat.threadName, "work"); assert.deepEqual(chat.prompts, ["cli question"]);
  assert.equal(await readCurrentSession(cwd, env), "work");
  await writeFile(path.join(cwd, "a.ts"), "UPDATED_FILE");
  await chat.submit("tui follow-up");
  assert.deepEqual(requests[2]!.messages.filter(m => m.role === "assistant").map(m => m.content), ["answer 2"]);
  assert.match(String(requests[2]!.messages.at(-1)!.content), /UPDATED_FILE/);
  await chat.detach("a.ts");
  await chat.switchThread("docs");
  assert.deepEqual(chat.prompts, ["temporary question"]);
  await ask("--session", "work", "back in cli");
  assert.doesNotMatch(JSON.stringify(requests[3]), /UPDATED_FILE|temporary question/);
  assert.deepEqual(requests[3]!.messages.filter(m => m.role === "assistant").map(m => m.content), ["answer 2", "answer 3"]);
  const restarted = open();
  await restarted.switchThread("work");
  assert.deepEqual(restarted.prompts, ["cli question", "tui follow-up", "back in cli"]);
  const corrupt = sessionPath({ scope: cwd, env, name: "broken" });
  await writeFile(corrupt, "{");
  await assert.rejects(restarted.switchThread("broken"), /invalid or unsupported/);
  assert.equal(await readCurrentSession(cwd, env), "work");
  await ask("--session", "work", "concurrent");
  await assert.rejects(restarted.renameThread("raced"), /changed/);
  const conflict = await restarted.submit("unsaved answer");
  assert.match(conflict.saveError!, /changed/);
  assert.equal(restarted.lastAnswer, "answer 6");
  assert.equal((await readThread({ scope: cwd, env, name: "work" })).session!.turns.at(-1)!.question, "concurrent");
  await restarted.switchThread("recovered");
  assert.equal(restarted.prompts.at(-1), "unsaved answer");
  await restarted.attach("a.ts");
  const beforeRename = restarted.savedTurns;
  await restarted.renameThread("flint-debug");
  assert.deepEqual(restarted.savedTurns, beforeRename);
  assert.equal((await readThread({ scope: cwd, env, name: "recovered" })).session, null);
  const report = await ask("--session", "flint-debug", "/session");
  assert.match(report, /unsaved answer/); assert.match(report, /attachments: @a\.ts/);
  assert.match(report, new RegExp(`spent\\s+${beforeRename.length * 17} in / ${beforeRename.length * 3} out`));
  assert.equal(requests.length, 6, "rename and CLI inspection never call the provider");
  const followUp = await restarted.submit("continue after rename");
  assert.equal(followUp.saveError, undefined);
  const reloaded = await TuiChat.launch(createClient({ apiKey: "test", baseURL }), { cwd, env });
  assert.equal(reloaded.threadName, "flint-debug");
  assert.deepEqual(reloaded.prompts, restarted.prompts);
  assert.equal(reloaded.prompts.at(-1), "continue after rename");
  assert.deepEqual(reloaded.savedTurns.map(turn => turn.answer), restarted.savedTurns.map(turn => turn.answer));
  assert.equal(reloaded.lastAnswer, "answer 7");
  assert.deepEqual(reloaded.attachmentPaths, ["a.ts"]);
  await restarted.newThread();
  assert.deepEqual(restarted.prompts, []);
  const fresh = restarted.threadName;
  assert.ok(fresh);
  assert.equal(await readCurrentSession(cwd, env), fresh);
  assert.ok((await ask("/sessions")).includes(fresh));
  await restarted.switchThread("docs");
  await restarted.clearConversation();
  assert.deepEqual((await readThread({ scope: cwd, name: "docs", env })).session?.turns, []);
  assert.equal(requests.length, 7);
});
