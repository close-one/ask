#!/usr/bin/env node
// ask — attach files/directories as context, ask one question, print one answer.
//
//   ask '@src/cli.ts review this file for me'
//   ask '@src @test where is the loop?'
//   git diff | ask 'review this diff'
//
// No tools, no agent loop, no follow-up turns: exactly one HTTP request.

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  askOnce,
  buildRequest,
  createClient,
  isInsecureHttpEndpoint,
  isLoopbackEndpoint,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_SYSTEM,
  type TokenField,
} from "./chat.ts";
import { collectContext, extractRefs, renderPrompt, type ContextResult } from "./context.ts";
import { createPalette, NO_COLOUR, supportsColour, type Palette } from "./colour.ts";
import { mentionedButMissing, suggestNext, type Suggestion } from "./next.ts";
import { renderDiff, renderMarkdown } from "./render.ts";
import { escapeJsonForTerminal, sanitizeForTerminal, terminalField } from "./terminal.ts";
import { gitDiffNoIndex, gitFileState } from "./git.ts";
import {
  assertWriteTargetUnchanged,
  inspectWriteTarget,
  replaceWriteTarget,
  WriteSafetyError,
  type WriteSnapshot,
} from "./safe-write.ts";
import {
  ConfigFileError,
  describeSettings,
  flagLayer,
  globalConfigDir,
  loadModelSelection,
  loadSettings,
  modelChoices,
  resolveModel,
  retargetedKeyHint,
  saveModelSelection,
  selectedModel,
  selectModel,
  trustProject,
  untrustProject,
  type LoadedSettings,
  type ModelRoute,
} from "./config.ts";
import { legacyEnvNotice } from "./env.ts";
import { loadInstructions, renderInstructions, type InstructionFile } from "./instructions.ts";
import { applyToRc, findExecutable, installInstructions, pickerStatus } from "./install.ts";
import {
  discoverSkills,
  filterSkills,
  loadSkill,
  renderSkills,
  resolveSkill,
  skillSearchPaths,
  SkillResolutionError,
  type LoadedSkill,
} from "./skills.ts";
import { startSpinner } from "./spinner.ts";
import { DEFAULT_RESPONSE_TIMEOUT_MS, timeoutSecondsToMs } from "./timeout.ts";
import {
  checkCreateRequest,
  checkCreateResponse,
  CREATE_SYSTEM,
  checkWriteTargetContext,
  looksLikeEdit,
  checkWriteResponse,
  shellQuote,
  stripCodeFence,
  summariseChange,
  WRITE_SYSTEM,
} from "./write.ts";
import { OPTIONS, VERBS, VERBS_WITH_VALUE } from "./options.ts";
import { RefResolutionError, repairSpacedRefs } from "./refs.ts";
import {
  appendTurn,
  applyCompaction,
  archiveSession,
  clearSession,
  isValidSessionName,
  listSessions,
  resolveSessionName,
  commitThread, emptySession, readThread, scopedPath, sessionBackupPath,
  buildCompactionRequest,
  DEFAULT_SESSION_MAX_TOKENS,
  DEFAULT_SESSION_TTL_MS,
  estimateTokens,
  loadSession,
  pruneSession,
  resetSession,
  sessionLabel,
  sessionMessages,
  sessionPath,
  sessionRefs,
  sessionSkills,
  sessionTokens,
  sessionUsage,
  type Session,
} from "./session.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `ask — one-shot LLM question with file/directory context

Usage
  ask [options] '<prompt with @file, @dir, @glob or @search references>'
  ask /new | /clear | /reset | /session
  <command> | ask [options] '<prompt>'

Editing a file
  With exactly one file attached, /write (or --write) replaces it with the
  model's answer, and /diff (or --diff) previews that without writing.
  /create <path> writes a new file instead, and refuses if it already exists;
  unlike /write it accepts any amount of context. Refused if the file is not tracked
  and clean in git (--force overrides), if the file was truncated to fit the
  context, or if the answer hit the token cap.

Skills
  A skill is a directory with a SKILL.md holding reusable instructions. They are
  looked for in $ASK_SKILLS_DIR, ./.ask/skills, ./.agents/skills, a --config
  directory's skills/, ~/.config/ask/skills and ~/.claude/skills. Only SKILL.md
  is read; bundled assets are ignored. The skill is chosen here, never by the model.

Sessions
  Interactive runs continue the previous conversation for this repository,
  so a follow-up needs no @references. Piped runs are always one-shot.

  ask /new '<prompt>'    file the thread away, start fresh, then ask
  ask /new               file the thread away and start fresh
  ask /clear             clear history, keeping attached references and skills
  ask /clear '<prompt>'  clear history, keep context, then ask
  ask /reset             throw the current thread away
  ask /session           show the current thread, no API call
  ask /sessions          list the threads for this repository
  ask /switch [name]     list threads, or switch to a name (creating it if new)
  ask /model [name]      list models, or select a model for this project
  ask /write '<prompt>'  edit the single attached file (alias of --write)
  ask /diff '<prompt>'   preview that edit without writing (alias of --diff)
  ask /create <path> '<prompt>'
                         write a new file; any context is allowed
  ask /skills [term]     list available skills, no API call
  ask /compact           summarise the thread into notes, keeping files attached
  ask /config            print each setting and where it came from (--show-config)
  ask /trust             let this project's config choose the endpoint and use {env:}
  ask /untrust           withdraw that trust
  --no-session           one-shot, ignoring and not touching the thread

References
  @src/context.ts   an exact path (file or directory)
  @context          searched for in the tree: best-ranked match wins
  @'src/**/*.ts'    a glob (quote it so the shell does not expand it first)

Examples
  ask '@src/context.ts review this file for me'
  ask '@src explain the control flow, then list risks'
  ask '@chat what does this module do?'        # resolves to src/chat.ts
  ask -f 'path with spaces.ts' 'any bugs?'
  git diff --staged | ask 'review this diff for regressions'
  ask --show-context '@src' 'summarise'        # list attachments, no API call

Options
  -m, --model <name>        model id or provider/model (env ASK_MODEL, default ${DEFAULT_MODEL})
  -s, --system <text>       system prompt (env ASK_SYSTEM)
      --system-file <path>  read the system prompt from a file
      --base-url <url>      OpenAI-compatible endpoint (env OPENAI_BASE_URL)
      --allow-insecure-http
                            allow unencrypted HTTP to non-loopback endpoints
      --api-key <key>       API key (env OPENAI_API_KEY)
      --config <dir>        add a config directory (env ASK_CONFIG); see Configuration
      --show-config         print each setting and where it came from, then exit
      --check-config        validate common, CLI and TUI settings, then exit
      --no-instructions     skip AGENTS.md and configured instruction files
      --project-instructions
                            opt in to project AGENTS.md and configured instructions
  -f, --file <path>         attach a path explicitly; repeatable
      --max-tokens <n>      cap the answer length
      --temperature <n>     sampling temperature (omitted unless set)
      --timeout <seconds>   request timeout (env ASK_TIMEOUT; default 120)
      --token-field <name>  max_tokens | max_completion_tokens (auto by default)
      --max-file-bytes <n>  per-file cap before truncation (default 262144)
      --max-total-bytes <n> total context cap (default 1048576)
      --max-files <n>       max files from directory walks (default 200)
      --skill <name>        prepend a skill's instructions; repeatable,
                            searched if not an exact name
      --list-skills         alias of /skills
      --create <path>       alias of /create
      --write               alias of /write
      --diff                alias of /diff
      --force               allow --write on a dirty or untracked file
      --all-matches         attach every search match instead of the best one
      --include-secrets     do not skip .env / *.pem / key-ish files
      --new                 alias of /new
      --clear               alias of /clear
      --reset               alias of /reset
      --show-session        alias of /session
      --list-sessions       alias of /sessions
      --switch <name>       alias of /switch
      --compact             alias of /compact
      --no-session          do not read or write the thread
      --session <name>      use a named thread for this run (forces sessions on)
                            precedence: --session, ASK_SESSION, /switch, default
      --session-max-tokens <n>
                            prune oldest turns past this budget (default ${DEFAULT_SESSION_MAX_TOKENS})
      --show-context        print what would be attached, then exit
      --dry-run             print request JSON (stdout) and destination (stderr)
      --json                print the result as JSON
  -q, --quiet               no stderr footer
  -V, --version             print the version
  -h, --help                this help
      --install-completion  print the shell setup block (--apply writes it)
      --no-color            no colour in status output (also NO_COLOR=1)
      --raw                 skip Markdown rendering (TTY controls still sanitised)
      --no-next             do not suggest a follow-up command

Configuration (lowest precedence first): ~/.config/ask/ (or $XDG_CONFIG_HOME/ask),
--config <dir> or $ASK_CONFIG, the project's ask.json(c), its .ask/ directory,
$ASK_CONFIG_CONTENT, ASK_* variables, then flags. Each directory may hold
ask.json(c), cli.json(c) and tui.json(c). A project cannot choose the endpoint or
key, or use {env:VAR}, until you run: ask /trust   (undo with ask /untrust).
.env files are never read.
`;

class UsageError extends Error {}

/** Configuration problem: reported without dumping the whole usage text. */
class ConfigError extends Error {}

/** Keep JSON lossless while making its remaining C1/format controls inert on a TTY. */
function printJson(value: unknown): void {
  const json = JSON.stringify(value, null, 2) ?? "null";
  process.stdout.write(`${process.stdout.isTTY ? escapeJsonForTerminal(json) : json}\n`);
}

/**
 * Read the version from package.json. The relative depth differs between the
 * compiled entrypoint (dist/src/cli.js) and running the source directly
 * (src/cli.ts), so try both rather than assuming a layout.
 */
async function readVersion(): Promise<string> {
  for (const candidate of ["../package.json", "../../package.json"]) {
    try {
      const raw = await readFile(new URL(candidate, import.meta.url), "utf8");
      const parsed = JSON.parse(raw) as { name?: string; version?: string };
      if (parsed.name === "@codehaus-au/ask" && parsed.version) return parsed.version;
    } catch {
      // try the next candidate
    }
  }
  return "unknown";
}

/** Refuse plain HTTP to a remote endpoint unless explicitly allowed. */
function checkEndpoint(baseURL: string | undefined, allowInsecureHttp: boolean): void {
  if (isInsecureHttpEndpoint(baseURL) && !allowInsecureHttp) {
    throw new ConfigError(
      "refusing unencrypted HTTP to a non-loopback endpoint: credentials and context " +
        "would be sent in cleartext.\n" +
        "Use an HTTPS endpoint, or pass --allow-insecure-http to explicitly allow this request.",
    );
  }
}

/** Say where a key can go, and what is no longer read, so a missing key is not a dead end. */
async function missingKeyError(loaded: LoadedSettings, route: ModelRoute): Promise<ConfigError> {
  if (route.retargeted) return new ConfigError(retargetedKeyHint(route));
  const keySetting = route.apiKeySetting;
  // .env files that earlier versions read: the working directory and install location.
  const legacy = await legacyEnvNotice([
    path.join(process.cwd(), ".env"), path.resolve(HERE, "..", "..", ".env"), path.resolve(HERE, "..", ".env"),
  ]);
  const pairing = loaded.notes.filter((note) => note.includes(`${keySetting} `));
  const exportHint = keySetting === "endpoint.apiKey" ? "export OPENAI_API_KEY, " : "";
  return new ConfigError(
    `no API key: ${exportHint}set ${keySetting} in ` +
      `${terminalField(path.join(globalConfigDir(), "ask.json"))}, or pass --api-key` +
      pairing.map((note) => `\n${note}`).join("") + (legacy ? `\n${legacy}` : "") +
      "\nRun ask --show-config to see where each setting comes from.",
  );
}

function printDryRunDestination(route: ModelRoute): void {
  let destination = "(invalid endpoint URL)";
  try {
    const url = new URL(route.endpoint.url ?? DEFAULT_BASE_URL);
    if (url.protocol === "http:" || url.protocol === "https:") destination = `${url.origin}${url.pathname}`;
  } catch { /* never echo an unparseable URL that might contain credentials */ }
  process.stderr.write(`-- destination: ${terminalField(destination)} (provider: ${terminalField(route.provider ?? "legacy endpoint")})\n`);
}

function numberOption(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new UsageError(`--${name} must be a number, got "${terminalField(raw)}"`);
  return value;
}

function tokenFieldOption(raw: string | undefined): TokenField | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "max_tokens" && raw !== "max_completion_tokens") {
    throw new UsageError("--token-field must be max_tokens or max_completion_tokens");
  }
  return raw;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Report references that were not literal paths, so it is always obvious which
 * file a search or glob actually picked.
 */
function resolutionNotes(context: ContextResult, cwd: string): string[] {
  const notes: string[] = [];
  for (const resolution of context.resolutions) {
    if (resolution.kind === "path") continue;
    const shown = resolution.paths
      .slice(0, 3)
      .map((absolute) => terminalField(path.relative(cwd, absolute)))
      .join(", ");
    const more = resolution.paths.length > 3 ? ` (+${resolution.paths.length - 3} more)` : "";
    notes.push(`@${terminalField(resolution.ref)} → ${shown}${more} [${resolution.kind}]`);
  }
  return notes;
}

/**
 * What the next request would cost, broken down. Shown by --show-context, which
 * never calls the API, so this is the safe way to check before spending.
 */
function printContext(
  context: ContextResult,
  extras: {
    question: string;
    stdinText: string;
    system: string;
    skills: readonly LoadedSkill[];
    instructions: readonly InstructionFile[];
    session: Session | null;
    palette: Palette;
  },
): void {
  const paint = extras.palette;
  for (const file of extras.instructions) {
    process.stdout.write(`${paint.bold("instruction")}  ${terminalField(file.display)}  (${terminalField(file.source)})${file.truncated ? "  (truncated)" : ""}\n`);
  }
  for (const note of resolutionNotes(context, process.cwd())) {
    process.stdout.write(`${paint.cyan("match")}   ${note}\n`);
  }
  for (const block of context.blocks) {
    const note = block.truncated ? paint.yellow("  (truncated)") : "";
    process.stdout.write(`${paint.bold("attach")}  ${terminalField(block.path)}  ${formatBytes(block.bytes)}${note}\n`);
  }
  for (const item of context.skipped) {
    process.stdout.write(paint.dim(`skip    ${terminalField(item.path)}  (${item.reason})\n`));
  }

  const files = Math.ceil(context.totalBytes / 4);
  const history = sessionTokens(extras.session);
  const question = estimateTokens(extras.question) + estimateTokens(extras.stdinText);
  // Skills are part of the system prompt, but big enough to deserve their own
  // line: a skill can cost more than the files you attached.
  const skillTokens = extras.skills.reduce(
    (total, skill) => total + estimateTokens(skill.body),
    0,
  );
  const system = estimateTokens(extras.system) - skillTokens;
  const total = files + history + question + system + skillTokens;

  process.stdout.write(
    `\n${context.blocks.length} file(s), ${formatBytes(context.totalBytes)}\n\n` +
      `${paint.bold("estimated tokens for the next request")}\n` +
      paint.dim(
        `  files     ~${formatCount(files)}\n` +
          (extras.session ? `  history   ~${formatCount(history)}\n` : "") +
          (extras.skills.length > 0
            ? `  skills    ~${formatCount(skillTokens)} (${extras.skills
                .map((skill) => terminalField(skill.name))
                .join(", ")})\n`
            : "") +
          `  question  ~${formatCount(question)}\n` +
          `  system    ~${formatCount(system)}\n`,
      ) +
      `  total     ~${formatCount(total)}\n`,
  );
}

function formatCount(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}k` : terminalField(String(value));
}

/** Print a session without calling the API. */
function printSession(session: Session | null, file: string, paint: Palette): void {
  if (!session) {
    process.stdout.write(`no active thread\n${paint.dim(`(would be stored at ${terminalField(file)})`)}\n`);
    return;
  }

  const spent = sessionUsage(session);
  const partial = spent.reported < spent.turns ? ` (${spent.reported}/${spent.turns} turns)` : "";

  process.stdout.write(
    `${paint.bold(`thread ${terminalField(sessionLabel(session))}`)}  ${session.turns.length} turn(s)\n` +
      paint.dim(
        `scope   ${terminalField(session.scope)}\n` +
          `updated ${terminalField(session.updatedAt)}\n` +
          `history ~${formatCount(sessionTokens(session))} tokens, resent every turn\n` +
          `spent   ${formatCount(spent.input)} in / ${formatCount(spent.output)} out${partial}\n` +
          `file    ${terminalField(file)}\n`,
      ) +
      "\n",
  );

  let total = 0;
  if (session.context || session.selection) {
    process.stdout.write(
      `attachments: ${sessionRefs(session).map((ref) => `@${terminalField(ref)}`).join(" ") || "none"}\n` +
      `skills: ${sessionSkills(session).map(terminalField).join(", ") || "none"}\n`,
    );
  }
  session.turns.forEach((turn, index) => {
    const refs = turn.refs.length > 0 ? `  [${turn.refs.map((ref) => `@${terminalField(ref)}`).join(" ")}]` : "";
    const answer = terminalField(turn.answer);
    total += estimateTokens(turn.question) + estimateTokens(turn.answer);

    if (turn.summary) {
      // Shown as a summary, not as a question and answer that never happened.
      process.stdout.write(
        `${index + 1}. ${paint.cyan("summary")} of ${terminalField(String(turn.covers ?? "?"))} earlier turn(s)${paint.dim(refs)}\n` +
          `   ${paint.dim(answer.length > 300 ? `${answer.slice(0, 300)}…` : answer)}\n`,
      );
      return;
    }
    process.stdout.write(
      `${index + 1}. ${paint.bold("you")}: ${terminalField(turn.question)}${paint.dim(refs)}\n` +
        `   ${paint.cyan("llm")}: ${paint.dim(answer.length > 160 ? `${answer.slice(0, 160)}…` : answer)}\n`,
    );
  });

  process.stdout.write(
    paint.dim(
      `\n~${total} tokens of question-and-answer text; ` +
        `file contents are re-read fresh each turn\n`,
    ),
  );
}

/**
 * Locate completions/ask.bash relative to this entrypoint, which differs
 * between the compiled CLI (dist/src/cli.js) and running the source directly.
 */
async function findCompletionScript(): Promise<string | null> {
  for (const candidate of ["../completions/ask.bash", "../../completions/ask.bash"]) {
    const resolved = fileURLToPath(new URL(candidate, import.meta.url));
    try {
      await readFile(resolved);
      return resolved;
    } catch {
      // try the next layout
    }
  }
  return null;
}

/** Print, or with `apply` write, the shell integration block. */
async function installCompletion(apply: boolean): Promise<number> {
  const script = await findCompletionScript();
  if (!script) {
    const palette = createPalette(supportsColour(process.stderr));
    process.stderr.write(
      `${palette.red("ask: cannot find completions/ask.bash next to this install")}\n` +
        `${palette.dim("     (a packaged copy ships in the tarball; clone the repo if it is missing)")}\n`,
    );
    return 1;
  }

  const rcPath = process.env["ASK_RC"] ?? path.join(homedir(), ".bashrc");

  const fzf = await findExecutable("fzf");

  if (!apply) {
    process.stdout.write(`${installInstructions(script, rcPath)}\n${pickerStatus(fzf)}`);
    return 0;
  }

  const existing = await readFile(rcPath, "utf8").catch(() => "");
  const update = applyToRc(existing, script);

  if (!update.changed) {
    process.stdout.write(`already configured in ${terminalField(rcPath)}\n${pickerStatus(fzf)}`);
    return 0;
  }

  await writeFile(rcPath, update.text);
  process.stdout.write(
    `${update.replacedBlock ? "refreshed" : "added"} the ask block in ${terminalField(rcPath)}\n` +
      (update.removedStale > 0
        ? `cleared ${update.removedStale} stale line(s) from earlier attempts\n`
        : "") +
      `run 'exec bash' to load it\n${pickerStatus(fzf)}`,
  );
  return 0;
}

/** Status is one line of unstyled text. Escape controls before adding trusted ANSI. */
function statusWriter(palette: Palette) {
  return {
    note: (line: string): void => void process.stderr.write(`${palette.dim(terminalField(line))}\n`),
    warn: (line: string): void => void process.stderr.write(`${palette.yellow(terminalField(line))}\n`),
    blank: (): void => void process.stderr.write("\n"),
  };
}

/** List every thread for this scope, marking the active one. */
async function printSessions(scope: string, active: string, paint: Palette): Promise<void> {
  const threads = await listSessions(scope);

  if (threads.length === 0) {
    process.stdout.write(
      `no threads yet for ${paint.bold(terminalField(path.basename(scope)))}\n` +
        paint.dim("start one by asking something, or 'ask /switch <name>'\n"),
    );
    return;
  }

  process.stdout.write(`threads for ${paint.bold(terminalField(path.basename(scope)))}\n\n`);
  // The active thread may be empty and so have no file yet; say so rather than
  // printing a list with nothing marked active.
  if (!threads.some((thread) => thread.name === active)) {
    process.stdout.write(`${paint.cyan("*")} ${terminalField(active).padEnd(24)} ${paint.dim("empty")}\n`);
  }
  for (const thread of threads) {
    const marker = thread.name === active ? paint.cyan("*") : " ";
    const label = thread.archivedFrom === undefined ? "" : paint.dim("  (archived)");
    process.stdout.write(
      `${marker} ${terminalField(thread.name).padEnd(24)} ${String(thread.turns).padStart(3)} turn(s)  ` +
        paint.dim(`~${thread.historyTokens} tokens  ${terminalField(thread.updatedAt)}`) +
        `${label}\n`,
    );
  }
  process.stdout.write(
    paint.dim(
      `\n* = active. Switch with 'ask /switch <name>'.\n` +
        `/clear removes history but keeps context; /new files the thread away; /reset throws it away.\n`,
    ),
  );
}

/** List skills, optionally filtered, without calling the API. */
async function printSkills(term: string, paint: Palette, configDir: string | undefined): Promise<void> {
  const roots = skillSearchPaths(process.cwd(), process.env, configDir);
  const all = await discoverSkills(roots);
  const shown = filterSkills(all, term);

  if (all.length === 0) {
    process.stdout.write(
      `no skills found\n${paint.dim(`looked in:\n${roots.map((root) => `  ${terminalField(root)}`).join("\n")}\n`)}`,
    );
    return;
  }
  if (shown.length === 0) {
    process.stdout.write(`no skill matches "${terminalField(term)}" (${all.length} available)\n`);
    return;
  }

  const heading = term.trim().length > 0 ? `skills matching "${terminalField(term)}"` : "skills";
  process.stdout.write(`${paint.bold(heading)}\n\n`);
  for (const skill of shown) {
    const description = terminalField(skill.description.length > 0 ? skill.description : "(no description)");
    process.stdout.write(
      `${paint.cyan(terminalField(skill.name))}\n  ${description}\n` +
        paint.dim(`  ${terminalField(skill.file)}  ${formatBytes(skill.bytes)}\n`),
    );
  }
  process.stdout.write(
    paint.dim(`\n${shown.length} of ${all.length} skill(s). Use: ask --skill <name> '<prompt>'\n`),
  );
}

/** Resolve and load every requested skill, reporting inexact matches. */
async function gatherSkills(terms: readonly string[], configDir: string | undefined): Promise<LoadedSkill[]> {
  if (terms.length === 0) return [];

  const available = await discoverSkills(skillSearchPaths(process.cwd(), process.env, configDir));
  const loaded: LoadedSkill[] = [];
  const seen = new Set<string>();

  for (const term of terms) {
    const summary = resolveSkill(term, available);
    if (seen.has(summary.name)) continue;
    seen.add(summary.name);
    loaded.push(await loadSkill(summary, summary.name === term ? "name" : "search"));
  }
  return loaded;
}

/** At most this many suggestions: more than two is noise after every answer. */
const MAX_SUGGESTIONS = 2;

function printSuggestions(
  suggestions: readonly Suggestion[],
  status: { note: (line: string) => void },
): void {
  for (const suggestion of suggestions.slice(0, MAX_SUGGESTIONS)) {
    status.note(`-- next: ${suggestion.command}`);
    status.note(`--       (${suggestion.why})`);
  }
}

async function main(argv: string[]): Promise<number> {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }

  // A leading /verb maps onto the flag of the same name. A few take a value,
  // which is the next positional: `ask /switch docs`.
  const firstPositional = positionals[0] === "/switch" && positionals.length === 1 ? "/sessions" : positionals[0];
  const modelCommand = firstPositional === "/model";
  if (!modelCommand && firstPositional !== undefined && firstPositional in VERBS) {
    const target = VERBS[firstPositional]!;
    const expects = VERBS_WITH_VALUE.get(firstPositional);
    if (expects) {
      const raw = positionals[1];
      if (raw === undefined || raw.length === 0) {
        throw new UsageError(
          `${firstPositional} needs ${expects.noun}, e.g. ask ${expects.example}`,
        );
      }
      // `@path` is how files are named everywhere else, so accept it here too
      // rather than making the sigil a syntax error.
      values[target] = expects.isPath && raw.startsWith("@") ? raw.slice(1) : raw;
      positionals = positionals.slice(2);
    } else {
      values[target] = true;
      positionals = positionals.slice(1);
    }
  }

  const flag = (name: string): string | undefined => values[name] as string | undefined;
  const bool = (name: string): boolean => values[name] === true;

  const colour = bool("no-color")
    ? NO_COLOUR
    : createPalette(supportsColour(process.stderr));
  const status = statusWriter(colour);

  if (bool("help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  if (bool("version")) {
    process.stdout.write(`ask ${terminalField(await readVersion())}\n`);
    return 0;
  }

  if (bool("install-completion")) {
    return installCompletion(bool("apply"));
  }

  if (bool("trust") || bool("untrust")) {
    try {
      if (bool("untrust")) {
        const root = await untrustProject(process.cwd());
        process.stdout.write(root ? `No longer trusting ${terminalField(root)}\n` : "This project was not trusted.\n");
        return 0;
      }
      const trusted = await trustProject(process.cwd());
      process.stdout.write([
        `Trusted ${terminalField(trusted.root)}:`, ...trusted.files.map((file) => `  ${terminalField(file)}`),
        ...(trusted.rebuilt ? ["Rebuilt the corrupt trust store; other projects must be trusted again."] : []),
        ...(trusted.unlocks.length ? ["Now allowed:", ...trusted.unlocks.map((item) => `  ${terminalField(item)}`)] : []),
        "A change to these files needs ask /trust again.", "",
      ].join("\n"));
      return 0;
    } catch (error) {
      throw new ConfigError(error instanceof Error ? error.message : String(error));
    }
  }

  let loaded: LoadedSettings;
  try {
    loaded = await loadSettings({
      interface: bool("check-config") ? "all" : "cli",
      projectInstructions: bool("project-instructions") || bool("show-config") || bool("check-config"),
      configDir: flag("config"),
      flags: flagLayer([
        ["--model", flag("model"), ["model"]],
        ["--system", flag("system"), ["system"]],
        ["--temperature", flag("temperature"), ["temperature"]],
        ["--max-tokens", flag("max-tokens"), ["maxTokens"]],
        ["--timeout", flag("timeout"), ["timeout"]],
        ["--base-url", flag("base-url"), ["endpoint", "url"]],
        ["--api-key", flag("api-key"), ["endpoint", "apiKey"]],
        ["--session-max-tokens", flag("session-max-tokens"), ["cli", "sessionMaxTokens"]],
        ["--no-next", bool("no-next") ? "false" : undefined, ["cli", "next"]],
      ]),
    });
  } catch (error) {
    if (error instanceof ConfigFileError) throw new ConfigError(error.message);
    throw error;
  }
  if (modelCommand) {
    if (positionals.length > 2) throw new UsageError("usage: ask /model [name]");
    const name = positionals[1];
    if (name !== undefined) {
      const selection = selectModel(loaded, name);
      const route = resolveModel(selection);
      await saveModelSelection(selection);
      process.stdout.write(`Selected ${terminalField(name)} (${terminalField(route.label)}) for this project.\n`);
      if (process.env["ASK_MODEL"]) status.note("-- ASK_MODEL still overrides the saved selection on launch.");
    } else {
      const observed = await loadModelSelection(loaded, process.env, true);
      const current = observed.modelSelectionError ? undefined : selectedModel(observed);
      if (observed.modelSelectionError) status.note(`-- ${observed.modelSelectionError}`);
      for (const note of observed.notes.slice(loaded.notes.length)) status.note(`-- ${note}`);
      const rows = modelChoices(loaded, current).map(({ id, label }) =>
        `  ${id === current ? "*" : " "} ${terminalField(id)}${label === id ? "" : `  ${terminalField(label)}`}`);
      process.stdout.write(["Available models (* current):", ...(rows.length ? rows : ["  No models listed. Use /model <name> to select an exact ID."]), ""].join("\n"));
    }
    return 0;
  }
  if (!bool("check-config")) loaded = await loadModelSelection(loaded, process.env, true);
  if (bool("show-config") || bool("check-config")) {
    if (bool("check-config")) resolveModel(loaded);
    process.stdout.write(`${describeSettings(loaded)}\n`);
    return 0;
  }
  for (const note of loaded.notes) {
    // Keep diagnostics that affect trust or request routing visible under --quiet.
    if (!bool("quiet") || note.startsWith("not reading") || note.includes("run ask /trust again to authorize") ||
        note.startsWith("using saved model selection from ")) status.note(`-- ${note}`);
  }
  const settings = loaded.settings;
  // Personal instructions are defaults; repository-selected prompt content
  // requires a per-invocation opt-in, regardless of endpoint trust or sessions.
  const instructions = bool("no-instructions")
    ? { files: [], notes: [] }
    : await loadInstructions(loaded.instructions, loaded.projectRoot);
  if (!bool("quiet")) {
    for (const note of instructions.notes) status.note(`-- ${note}`);
  }
  // Explicitly selected project instructions must remain visible even with
  // --quiet/--json; stdout stays reserved for the answer or machine output.
  if (instructions.files.length && (!bool("quiet") || bool("project-instructions"))) {
    status.note(`-- instructions: ${instructions.files.map((file) => terminalField(file.display)).join(", ")}`);
  }
  const timeoutMs = settings.timeout === undefined ? DEFAULT_RESPONSE_TIMEOUT_MS : timeoutSecondsToMs(settings.timeout);
  // Idle timeout for implicit sessions, in minutes; 0 never expires.
  const sessionTtlMs = () => (settings.cli.sessionTtlMinutes ?? DEFAULT_SESSION_TTL_MS / 60_000) * 60_000;
  const spinnerMode = settings.cli.spinner ?? "auto";

  const createPath = flag("create");
  const skillTerms = (values["skill"] as string[] | undefined) ?? [];

  if (bool("list-skills")) {
    await printSkills(
      positionals.join(" "),
      bool("no-color") ? NO_COLOUR : createPalette(supportsColour(process.stdout)),
      flag("config"),
    );
    return 0;
  }

  // /write <path> and /diff <path>: the target is named, never inferred.
  const writeTarget = flag("write") ?? flag("diff");
  const writeMode = writeTarget !== undefined;
  const diffOnly = flag("diff") !== undefined;
  let writeSnapshot: WriteSnapshot | null = null;

  const stdinText = await readStdin();
  const parsed = extractRefs(positionals.join(" "));
  // A filename's spaces split its reference in two; rejoin when the longer form
  // is a real path. Quoting (@"name with spaces.md") is the explicit way.
  const { refs, question, repaired } = await repairSpacedRefs(
    parsed.refs,
    parsed.question,
    process.cwd(),
  );
  for (const ref of repaired) {
    if (!bool("quiet") && !bool("json")) status.note(`-- read @${ref} as one path (spaces)`);
  }
  const turnRefs = [...refs, ...((values["file"] as string[] | undefined) ?? [])];
  // The target must be in context for the model to edit it; naming it twice is
  // harmless because references are deduplicated.
  if (writeTarget !== undefined) {
    writeSnapshot = await inspectWriteTarget(writeTarget);
    turnRefs.push(writeTarget);
  }

  // Sessions are implicit for interactive runs only: a piped or scripted run
  // must stay reproducible. `--session <name>` forces them on regardless.
  // --no-session is the absolute off switch. ASK_SESSION=0 turns sessions off
  // for the shell, but naming a thread explicitly is a stronger signal than an
  // environment default, so --session <name> overrides it.
  const sessionsDisabled =
    bool("no-session") ||
    (process.env["ASK_SESSION"] === "0" && flag("session") === undefined);
  const switchTo = flag("switch");
  const sessionsOn =
    !sessionsDisabled && (process.stdout.isTTY === true || flag("session") !== undefined);

  const needsScope =
    sessionsOn ||
    bool("new") ||
    bool("clear") ||
    bool("reset") ||
    bool("show-session") ||
    bool("list-sessions") ||
    bool("compact") ||
    switchTo !== undefined;
  const scope = needsScope ? loaded.projectRoot : process.cwd();

  if (bool("clear") && (bool("new") || bool("reset") || bool("compact"))) {
    throw new UsageError("/clear cannot be combined with /new, /reset or /compact");
  }

  const hasTurnInput = Boolean(turnRefs.length || question || stdinText);
  // Refuse an unusable route before a combined thread command can change history.
  if (loaded.modelSelectionError && hasTurnInput &&
      (bool("clear") || bool("new") || bool("reset") || switchTo !== undefined) &&
      !bool("list-sessions") && !bool("show-session") && !bool("show-context")) {
    throw new ConfigFileError(loaded.modelSelectionError);
  }

  if (switchTo !== undefined) {
    if (!isValidSessionName(switchTo)) {
      throw new UsageError(
        `invalid thread name "${terminalField(switchTo)}": letters, digits, dot, dash, underscore`,
      );
    }
    const key = { scope, name: switchTo };
    const { session: target, revision } = await readThread(key);
    await commitThread(key, target ? { ...target, updatedAt: new Date().toISOString() } : emptySession(scope, switchTo), revision, "select");
    status.note(
      target
        ? `-- switched to thread ${switchTo} (${target.turns.length} turn(s))`
        : `-- switched to thread ${switchTo} (new)`,
    );
  }

  const sessionName = await resolveSessionName(scope, flag("session"));
  const sessionKey = { scope, name: sessionName };
  const ttl = flag("session") !== undefined ? 0 : sessionTtlMs();

  if (bool("list-sessions")) {
    if (loaded.modelSelectionError) status.note(`-- ${loaded.modelSelectionError}`);
    await printSessions(scope, sessionName, colour);
    return 0;
  }

  if (bool("clear")) {
    const cleared = sessionsDisabled ? null : await clearSession(sessionKey);
    if (!bool("quiet")) status.note(cleared
      ? `-- cleared conversation history; kept ${sessionRefs(cleared).length} reference(s) and ${sessionSkills(cleared).length} skill(s)`
      : "-- no thread to clear");
  }

  // /new files the thread away and starts fresh; /reset throws it away.
  if (bool("new") || bool("reset")) {
    const { session: current, revision } = sessionsDisabled ? { session: null, revision: null } : await readThread(sessionKey);

    if (bool("reset")) {
      const removed = !sessionsDisabled && await resetSession(sessionKey, revision);
      if (!bool("quiet")) {
        status.note(
          removed && current
            ? `-- discarded ${current.turns.length} turn(s)`
            : "-- nothing to discard",
        );
      }
    } else {
      const archived = current ? await archiveSession(current, process.env, new Date(), revision) : null;
      if (!bool("quiet")) {
        status.note(
          archived
            ? `-- archived ${current?.turns.length ?? 0} turn(s) as ${archived}; started a new thread`
            : "-- already a fresh thread",
        );
        if (archived) status.note(`--   come back with 'ask /switch ${archived}'`);
      }
    }
  }

  if (bool("show-session")) {
    const existing = sessionsDisabled ? null : await loadSession(sessionKey, ttl);
    printSession(
      existing,
      sessionPath(sessionKey),
      bool("no-color") ? NO_COLOUR : createPalette(supportsColour(process.stdout)),
    );
    return 0;
  }

  // /compact: one invocation, one logical completion, whose answer becomes the new
  // history. Deliberately explicit — nothing is ever summarised behind your
  // back during a normal question.
  if (bool("compact")) {
    const { session: existing, revision } = sessionsDisabled ? { session: null, revision: null } : await readThread(sessionKey);
    if (!existing || existing.turns.length === 0 || (ttl > 0 && Date.now() - Date.parse(existing.updatedAt) > ttl)) {
      process.stdout.write("no thread to compact\n");
      return 0;
    }
    if (existing.turns.length === 1 && existing.turns[0]?.summary === true) {
      process.stdout.write("thread is already a single summary; nothing to compact\n");
      return 0;
    }

    const route = resolveModel(loaded);
    const { model, endpoint } = route;
    const compactBaseURL = endpoint.url;
    const compactRequest = buildCompactionRequest(existing, {
      model,
      maxTokens: settings.maxTokens,
      temperature: settings.temperature,
      tokenField: tokenFieldOption(flag("token-field")),
      baseURL: compactBaseURL,
    });

    if (bool("dry-run")) {
      printDryRunDestination(route);
      printJson(compactRequest);
      return 0;
    }

    checkEndpoint(compactBaseURL, bool("allow-insecure-http"));
    if (!endpoint.apiKey && !isLoopbackEndpoint(compactBaseURL)) throw await missingKeyError(loaded, route);

    const before = sessionTokens(existing);
    const compactClient = createClient({
      apiKey: endpoint.apiKey, baseURL: compactBaseURL,
      organization: endpoint.organization, project: endpoint.project, timeoutMs,
    });
    const compactSpinner = startSpinner({
      label: `compacting ${existing.turns.length} turn(s)`,
      stream: process.stderr,
      style: colour.dim,
      mode: spinnerMode,
      ...(bool("quiet") ? { enabled: false } : {}),
    });
    let summary: Awaited<ReturnType<typeof askOnce>>;
    try {
      summary = await askOnce(compactClient, compactRequest);
    } finally {
      compactSpinner.stop();
    }

    // Compaction is lossy, so keep the previous thread recoverable.
    const backup = sessionBackupPath(sessionKey);
    const compacted = applyCompaction(existing, summary.text, new Date(), summary.usage);
    await commitThread(sessionKey, compacted, revision, "compact");

    const after = sessionTokens(compacted);
    process.stdout.write(`${process.stdout.isTTY ? sanitizeForTerminal(summary.text) : summary.text}\n`);
    if (!bool("quiet")) {
      status.blank();
      status.note(
        `-- compacted ${existing.turns.length} turn(s): ~${before} → ~${after} tokens of history`,
      );
      status.note(
        `-- ${compacted.turns[0]?.refs.length ?? 0} file(s) stay attached; ` +
          `previous thread kept at ${backup}`,
      );
      if (after >= before) {
        // Short threads cost more to summarise than to keep verbatim.
        status.warn(
          "-- note: the summary is no smaller than the thread it replaced; " +
            "/compact pays off on long threads (restore with the file above)",
        );
      }
    }
    return 0;
  }

  if (!hasTurnInput) {
    // Thread-management verbs on their own are complete commands.
    if (bool("new") || bool("clear") || bool("reset") || switchTo !== undefined) return 0;
    throw new UsageError("nothing to ask: give a prompt, an @path, or pipe stdin");
  }

  const stored = sessionsOn ? await readThread(sessionKey) : { session: null, revision: null };
  const session = stored.session && !(ttl > 0 && Date.now() - Date.parse(stored.session.updatedAt) > ttl)
    ? stored.session : null;

  // Files from earlier turns stay attached, re-read from disk so a follow-up
  // after an edit sees current code. Refs that no longer resolve are dropped
  // rather than failing the follow-up.
  const carried: string[] = [];
  for (const ref of sessionRefs(session)) {
    const exact = path.resolve(scope, ref);
    if (await stat(exact).then(s => s.isFile() || s.isDirectory(), () => false)) {
      carried.push(exact);
    } else {
      if (!bool("quiet")) status.note(`-- dropped @${ref} from the thread (no longer resolves)`);
    }
  }
  const allRefs = [...carried, ...turnRefs];

  const context = await collectContext(allRefs, {
    exactRefs: new Set(carried),
    excludePaths: session?.selection?.excluded.map(file => path.resolve(scope, file)) ?? [],
    includeSecrets: bool("include-secrets"),
    allMatches: bool("all-matches"),
    limits: {
      maxFileBytes: numberOption(flag("max-file-bytes"), "max-file-bytes"),
      maxTotalBytes: numberOption(flag("max-total-bytes"), "max-total-bytes"),
      maxFiles: numberOption(flag("max-files"), "max-files"),
    },
  });

  // Skills carry across a session like @refs do, and are re-read each turn.
  const skills = await gatherSkills(skillTerms, flag("config"));
  const carriedSkills = sessionSkills(session).filter(name => !skills.some(s => s.name === name));
  if (carriedSkills.length) {
    const catalog = await discoverSkills(skillSearchPaths(process.cwd(), process.env, flag("config")));
    const restored: LoadedSkill[] = [];
    for (const name of carriedSkills) {
      const pinned = session?.selection?.skills.find(s => s.name === name);
      const item = catalog.find(s => s.name === name && (!pinned?.file || s.file === path.resolve(scope, pinned.file)));
      if (item) restored.push(await loadSkill(item, "name"));
      else status.note(`-- dropped unavailable skill ${name}`);
    }
    skills.unshift(...restored);
  }
  if (!bool("quiet") && !bool("json")) {
    for (const skill of skills) {
      const how = skill.matched === "search" ? " [search]" : "";
      status.note(`-- skill ${skill.name}${how}`);
    }
  }

  // Nothing attached, but something was asked for: say why, and how to fix it.
  if (context.blocks.length === 0 && allRefs.length > 0 && !bool("quiet")) {
    const binary = context.skipped.filter(
      (item) => item.reason === "binary-content" || item.reason === "binary-extension",
    );
    for (const item of binary) {
      status.warn(`-- ${item.path} is not text, so nothing was attached`);
    }
    if (binary.length > 0) {
      status.note("-- convert it and pipe the text in instead, e.g.");
      const file = binary[0]!.path;
      // A local path operand, even if named "-" (stdin) or something URL-like.
      const operand = path.isAbsolute(file) ? file : `./${file}`;
      status.note(
        `--   pandoc -t plain -- ${shellQuote(operand)} | ask 'what is this document?'`,
      );
      status.note("--   pdftotext file.pdf - | ask 'summarise this'");
    }
  }

  const systemFile = flag("system-file");
  const explicitSystem = systemFile
    ? await readFile(systemFile, "utf8")
    : settings.system;
  // Write mode needs "output the whole file and nothing else"; an explicitly
  // chosen system prompt still wins.
  const system =
    explicitSystem ??
    (createPath !== undefined
      ? CREATE_SYSTEM
      : writeMode
        ? WRITE_SYSTEM
        : DEFAULT_SYSTEM);

  const systemWithSkills = [system, renderInstructions(instructions.files), renderSkills(skills)]
    .filter((part) => part.length > 0).join("\n\n");

  if (bool("show-context")) {
    printContext(context, {
      question,
      stdinText,
      system: systemWithSkills,
      skills,
      instructions: instructions.files,
      session,
      palette: bool("no-color") ? NO_COLOUR : createPalette(supportsColour(process.stdout)),
    });
    return 0;
  }

  // Say which file a search or glob picked before spending tokens on it.
  if (!bool("quiet") && !bool("json")) {
    if (context.blocks.length) status.note(`-- context: ${context.blocks.map((block) => terminalField(block.path)).join(", ")}`);
    for (const note of resolutionNotes(context, process.cwd())) {
      status.note(`-- ${note}`);
    }
  }

  // /create: refuse before spending tokens. Creating destroys nothing, so the
  // only hazards are clobbering a file and conjuring directories.
  if (createPath !== undefined) {
    const absolute = path.resolve(process.cwd(), createPath);
    const exists = await stat(absolute).then(
      () => true,
      () => false,
    );
    const parentExists = await stat(path.dirname(absolute)).then(
      (info) => info.isDirectory(),
      () => false,
    );
    const problems = checkCreateRequest({
      target: createPath,
      exists,
      parentExists,
      withEditFlags: flag("write") !== undefined || flag("diff") !== undefined,
    });
    if (problems.length > 0) {
      throw new ConfigError(
        `cannot create:\n${problems.map((line: string) => `  - ${terminalField(line)}`).join("\n")}`,
      );
    }
  }

  // /write and /diff: the remaining checks need the collected context.
  if (writeTarget !== undefined) {
    const relative = path.relative(process.cwd(), path.resolve(process.cwd(), writeTarget));
    const block = context.blocks.find((candidate) => candidate.path === relative);
    const problems = checkWriteTargetContext({
      target: writeTarget,
      attached: block !== undefined,
      truncated: block?.truncated ?? false,
    });
    if (problems.length > 0) {
      throw new ConfigError(`cannot write:\n${problems.map((line: string) => `  - ${terminalField(line)}`).join("\n")}`);
    }
    if (writeSnapshot === null || block === undefined) throw new ConfigError("cannot write: missing target snapshot");
    await assertWriteTargetUnchanged(writeSnapshot, block.text);
  }

  const prompt = renderPrompt(question, context, stdinText);

  // Prune loudly: the whole thread is resent every turn, so silent growth is
  // the one thing an implicit session must not do.
  let history = session;
  if (session) {
    const budget = settings.cli.sessionMaxTokens ?? DEFAULT_SESSION_MAX_TOKENS;
    const pruned = pruneSession(session, budget, estimateTokens(prompt));
    history = pruned.session;
    if (pruned.dropped > 0 && !bool("quiet")) {
      status.note(`-- pruned ${pruned.dropped} old turn(s) to stay under ${budget} tokens`);
    }
  }

  const route = resolveModel(loaded);
  const { model, label, endpoint } = route;
  const baseURL = endpoint.url;
  const request = buildRequest({
    prompt,
    model,
    system: systemWithSkills,
    history: sessionMessages(history),
    maxTokens: settings.maxTokens,
    temperature: settings.temperature,
    tokenField: tokenFieldOption(flag("token-field")),
    baseURL,
  });

  if (bool("dry-run")) {
    printDryRunDestination(route);
    printJson(request);
    return 0;
  }

  checkEndpoint(baseURL, bool("allow-insecure-http"));

  const apiKey = endpoint.apiKey;
  if (!apiKey && !isLoopbackEndpoint(baseURL)) throw await missingKeyError(loaded, route);

  const client = createClient({
    apiKey, baseURL, organization: endpoint.organization, project: endpoint.project, timeoutMs,
  });

  // A local model can take a while; show progress, but only for a human at a
  // terminal, and always erase the line afterwards.
  const spinner = startSpinner({
    label: `asking ${label}`,
    stream: process.stderr,
    style: colour.dim,
    mode: spinnerMode,
    ...(bool("quiet") ? { enabled: false } : {}),
  });

  let result: Awaited<ReturnType<typeof askOnce>>;
  try {
    result = await askOnce(client, request);
  } finally {
    spinner.stop();
  }

  // Set when a write happened (or was a no-op), standing in for the answer.
  let writeSummary: string | null = null;

  // /create: the answer is a new file.
  if (createPath !== undefined) {
    const absolute = path.resolve(process.cwd(), createPath);
    const { content, strippedFence } = stripCodeFence(result.text);
    const proposed = content.endsWith("\n") ? content : `${content}\n`;

    const problems = checkCreateResponse(proposed, result.finishReason);
    if (problems.length > 0) {
      throw new ConfigError(
        `refusing to create ${terminalField(createPath)}:\n` +
          problems.map((line: string) => `  - ${line}`).join("\n"),
      );
    }

    if (strippedFence && !bool("quiet")) {
      status.note("-- stripped a markdown code fence from the response");
    }

    // Exclusive create: nothing can have appeared since the pre-flight check.
    await writeFile(absolute, proposed, { flag: "wx" });

    const lines = proposed.split("\n").length - 1;
    const summary = `created ${createPath}: ${lines} lines, ${formatBytes(
      Buffer.byteLength(proposed, "utf8"),
    )}`;
    status.note(`-- ${summary}`);
    // Shell quoting protects the shell; -- and literal pathspecs protect Git's
    // own parser from leading dashes, wildcard names, and :(...) magic.
    status.note(`-- untracked; review it, then: git --literal-pathspecs add -- ${shellQuote(createPath)}`);
    writeSummary = `(${summary})`;
  }

  // --write / --diff: the model returned a whole file, so check it and either
  // preview or replace. The model never chooses to write; this does.
  if (writeTarget !== undefined) {
    const targetFile = path.relative(process.cwd(), path.resolve(process.cwd(), writeTarget));
    const absolute = path.resolve(process.cwd(), writeTarget);
    const original =
      context.blocks.find((candidate) => candidate.path === targetFile)?.text ?? "";
    if (writeSnapshot === null) throw new ConfigError("cannot write: missing target snapshot");
    // Even an unchanged answer or a preview must refer to the file the model saw.
    await assertWriteTargetUnchanged(writeSnapshot, original);
    const { content, strippedFence } = stripCodeFence(result.text);
    // Preserve the file's trailing-newline convention.
    const proposed = original.endsWith("\n") && !content.endsWith("\n") ? `${content}\n` : content;

    const problems = checkWriteResponse({
      original,
      proposed,
      finishReason: result.finishReason,
      ...(bool("force") ? { shrinkFloor: 0 } : {}),
    });
    if (problems.length > 0) {
      throw new ConfigError(
        `refusing to write ${terminalField(targetFile)}:\n` +
          problems.map((line: string) => `  - ${line}`).join("\n"),
      );
    }

    if (strippedFence && !bool("quiet")) {
      status.note("-- stripped a markdown code fence from the response");
    }

    const change = summariseChange(original, proposed);
    if (proposed === original && !diffOnly) {
      status.note(`-- ${targetFile} unchanged`);
      writeSummary = `(no change to ${targetFile})`;
    }

    // Preview mode: show the diff, touch nothing.
    if (diffOnly) {
      // A private directory, not a predictable name in the shared temp dir:
      // another user could otherwise pre-create that path as a symlink and have
      // this write follow it.
      const scratch = await mkdtemp(path.join(tmpdir(), "ask-diff-"));
      try {
        const beforeDir = path.join(scratch, "before");
        const afterDir = path.join(scratch, "after");
        await mkdir(beforeDir);
        await mkdir(afterDir);
        const beforeFile = path.join(beforeDir, path.basename(targetFile));
        const afterFile = path.join(afterDir, path.basename(targetFile));
        // Compare the validated context snapshot, not a path that could be
        // swapped to a symlink before Git opens it.
        await writeFile(beforeFile, original, { flag: "wx" });
        await writeFile(afterFile, proposed, { flag: "wx" });
        // Git's ANSI cannot be distinguished from injected file-content ANSI.
        // Request a plain patch, sanitise for a TTY, then add our own colours.
        const diff = await gitDiffNoIndex(beforeFile, afterFile, false);
        const diffPalette = bool("no-color") ? NO_COLOUR : createPalette(supportsColour(process.stdout));
        process.stdout.write(
          (diff === null ? null : process.stdout.isTTY ? renderDiff(diff, diffPalette) : diff) ??
            `${terminalField(targetFile)}: ${change.beforeLines} → ${change.afterLines} lines ` +
              `(git unavailable, so no diff)\n`,
        );
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      status.note(`-- nothing written; drop --diff to apply`);
      return 0;
    }

    // Unchanged answers need no write at all.
    if (writeSummary === null) {
      // git is the undo button, so require that it can act as one.
      const state = await gitFileState(absolute);
      if (state !== "clean" && !bool("force")) {
        const detail =
          state === "dirty"
            ? "it has uncommitted changes, or its unfiltered bytes/mode differ from HEAD"
            : state === "untracked"
              ? "it is not tracked by git"
              : "it is not in a git repository, or Git is unavailable or lacks the required safety options";
        throw new ConfigError(
          `refusing to overwrite ${terminalField(targetFile)}: ${detail}, so the current contents ` +
            "could not be recovered. Commit or stash first, or pass --force.",
        );
      }

      await replaceWriteTarget(writeSnapshot, original, proposed);
      const summary =
        `wrote ${targetFile}: ${change.beforeLines} → ${change.afterLines} lines, ` +
        `${formatBytes(change.beforeBytes)} → ${formatBytes(change.afterBytes)}`;
      status.note(`-- ${summary}`);
      if (state === "clean") {
        status.note("-- review with 'git diff', undo with 'git checkout --'");
      }
      // The answer *is* the file, so the thread records what happened instead:
      // history must never accumulate file contents.
      writeSummary = `(${summary})`;
    }
  }

  // Record the turn. Only the question, the refs as typed, and the answer —
  // never file contents, which are re-read next turn.
  let saved: Session | null = null;
  let saveFailed = false;
  if (sessionsOn) {
    saved = appendTurn(history, {
      scope,
      name: sessionName,
      question: question || (stdinText ? "(piped input)" : ""),
      refs: turnRefs,
      skills: skills.map((skill) => skill.name),
      answer: writeSummary ?? result.text,
      usage: result.usage,
    });
    saved = { ...saved, selection: {
      refs: [...new Set(context.resolutions.flatMap(r => r.paths.map(file => scopedPath(scope, file))))],
      excluded: session?.selection?.excluded ?? [],
      skills: skills.map(s => ({ name: s.name, file: scopedPath(scope, s.file) })),
    } };
    try {
      await commitThread(sessionKey, saved, stored.revision);
    } catch (error) {
      // A concurrent save must not cost the user the answer they already paid for.
      saved = null;
      saveFailed = true;
      status.warn(`-- answer received but thread not saved: ${String(error)}`);
    }
  }

  if (bool("json")) {
    printJson({
      model: result.model,
      text: result.text,
      usage: result.usage,
      finishReason: result.finishReason,
      context: {
        files: context.blocks.map((block) => block.path),
        bytes: context.totalBytes,
        skipped: context.skipped,
        resolutions: context.resolutions.map((resolution) => ({
          ref: resolution.ref,
          kind: resolution.kind,
          paths: resolution.paths.map((absolute) => path.relative(process.cwd(), absolute)),
        })),
      },
      session: saved
        ? { name: sessionLabel(saved), turns: saved.turns.length, scope: saved.scope }
        : null,
    });
    return saveFailed ? 1 : 0;
  }

  // In write mode the answer is the file itself; it is on disk, not stdout.
  if (writeSummary === null) {
    // Markdown is rendered only for a terminal: redirected output must stay
    // byte-identical to what the model wrote.
    const answerPalette =
      !process.stdout.isTTY || bool("raw") || bool("no-color")
        ? NO_COLOUR : createPalette(supportsColour(process.stdout));
    // A pty can report 0 columns, which is not nullish, so ?? is not enough.
    const columns = process.stdout.columns;
    const width = typeof columns === "number" && columns >= 40 ? columns : 80;
    const shown = process.stdout.isTTY ? sanitizeForTerminal(result.text) : result.text;
    process.stdout.write(
      answerPalette.enabled
        ? renderMarkdown(shown, { palette: answerPalette, width })
        : `${shown}\n`,
    );
  }

  // What to do next. Computed here rather than asked of the model: every
  // suggestion is checked against the filesystem, so it can be unhelpful but
  // never wrong.
  if (!bool("quiet") && !bool("json") && settings.cli.next !== false) {
    const attached = context.blocks.map((block) => block.path);
    const mentioned = await mentionedButMissing(result.text, attached);
    const suggestions = suggestNext({
      question,
      answer: result.text,
      attached,
      mentioned,
      hitTokenCap: result.finishReason === "length",
      contextTruncated: context.truncated,
      sessionTokens: sessionTokens(saved),
      wrote: writeSummary !== null,
      editRequested: looksLikeEdit(question),
      outputTokens: result.usage.output,
    });
    printSuggestions(suggestions, status);
  }

  if (!bool("quiet")) {
    // Implicit state must be visible: say which thread and which turn.
    const thread = saved ? `thread ${sessionLabel(saved)} turn ${saved.turns.length} | ` : "";
    const skillNote =
      skills.length > 0 ? `skill ${skills.map((skill) => skill.name).join("+")} | ` : "";
    status.blank();
    status.note(
      `-- ${result.model} | ${thread}${skillNote}${context.blocks.length} file(s) ` +
        `${formatBytes(context.totalBytes)} | tokens in ${result.usage.input ?? "?"} ` +
        `out ${result.usage.output ?? "?"}`,
    );
    if (saved && saved.turns.length > 1) {
      // Implicit context compounds, so show what the thread has cost so far.
      const spent = sessionUsage(saved);
      status.note(
        `-- thread total: ${formatCount(spent.input)} in / ` +
          `${formatCount(spent.output)} out over ${spent.turns} turns ` +
          `(~${formatCount(sessionTokens(saved))} history resent next turn)`,
      );
    }
    if (result.finishReason === "length") {
      status.warn("-- warning: answer hit the token cap (--max-tokens)");
    }
    if (context.truncated) {
      status.warn("-- warning: some context was truncated (--show-context to inspect)");
    }
  }
  return saveFailed ? 1 : 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // The palette is rebuilt here: main() may have thrown before parsing flags.
  const palette = process.argv.includes("--no-color")
    ? NO_COLOUR
    : createPalette(supportsColour(process.stderr));
  const fail = (line: string): void => void process.stderr.write(`${palette.red(sanitizeForTerminal(line))}\n`);
  const hint = (line: string): void => void process.stderr.write(`${palette.dim(terminalField(line))}\n`);

  if (error instanceof ConfigError || error instanceof ConfigFileError || error instanceof WriteSafetyError) {
    fail(`ask: ${error.message}`);
    process.exitCode = 2;
  } else if (error instanceof SkillResolutionError) {
    fail(`ask: ${terminalField(error.message)}`);
    for (const candidate of error.candidates.slice(0, 10)) {
      hint(`      ${candidate}`);
    }
    hint(
      error.candidates.length > 0
        ? "      name one of them exactly"
        : "      'ask /skills' lists what is available",
    );
    process.exitCode = 2;
  } else if (error instanceof RefResolutionError) {
    fail(`ask: ${terminalField(error.message)}`);
    for (const candidate of error.candidates.slice(0, 10)) {
      hint(`      ${candidate}`);
    }
    if (error.candidates.length > 10) {
      hint(`      ... and ${error.candidates.length - 10} more`);
    }
    if (error.candidates.length > 0) {
      hint("      name one of them, use a glob, or pass --all-matches");
    }
    process.exitCode = 2;
  } else if (error instanceof UsageError) {
    fail(`ask: ${terminalField(error.message)}`);
    process.stderr.write(`\n${USAGE}`);
    process.exitCode = 2;
  } else {
    const httpStatus =
      error !== null && typeof error === "object" && "status" in error && error.status
        ? ` (HTTP ${String(error.status)})`
        : "";
    fail(`ask: ${terminalField(error instanceof Error ? error.message : String(error))}${terminalField(httpStatus)}`);
    process.exitCode = 1;
  }
}
