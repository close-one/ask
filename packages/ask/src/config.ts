// Layered JSON configuration, shared by the CLI and the TUI.
//
// Layers, lowest to highest precedence:
//   built-in defaults   OPENAI_* exports, via {env:} substitution
//   global              $XDG_CONFIG_HOME/ask/ (default ~/.config/ask/)
//   custom              --config <dir> or $ASK_CONFIG
//   project             <project root>/ask.json(c)
//   .ask                <project root>/.ask/
//   inline              $ASK_CONFIG_CONTENT
//   environment         ASK_MODEL, ASK_TIMEOUT, ... (one setting each)
//   flags               --model, --timeout, ...
//
// Instruction files: each config directory's AGENTS.md, the project root's
// AGENTS.md (never a parent directory's), and any `instructions` entries,
// which resolve against the directory of the file that lists them.
//
// Each directory may hold ask.json(c) (common settings), cli.json(c) and
// tui.json(c). Objects merge key by key, scalars are replaced, arrays are
// concatenated without duplicates, and null removes a lower layer's value.
//
// A project's files are written by whoever wrote the repository. Until the user
// runs `ask /trust`, project layers cannot choose the endpoint or key (where
// files and credentials are sent) and cannot use {env:} (which would copy any
// secret in the environment into a request). Trust is recorded with a hash of
// the files, so a changed file needs trusting again.

import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_BASE_URL, DEFAULT_MODEL } from "./chat.ts";
import { gitRoot } from "./git.ts";
import { stateDir } from "./session.ts";
import { terminalField } from "./terminal.ts";
import { timeoutSecondsToMs } from "./timeout.ts";

export class ConfigFileError extends Error {}

export interface EndpointSettings {
  readonly url?: string;
  readonly apiKey?: string;
  readonly organization?: string;
  readonly project?: string;
}

export interface ProviderModelSettings {
  readonly name?: string;
  readonly modelID?: string;
  readonly limit?: { readonly context?: number };
  readonly disabled?: boolean;
}

export interface ProviderSettings {
  readonly name?: string;
  readonly settings?: { readonly baseURL?: string; readonly apiKey?: string };
  readonly models?: Readonly<Record<string, ProviderModelSettings>>;
}

export type UpdateView = "search-replace" | "diff";

export interface Settings {
  readonly model?: string;
  readonly system?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  /** Seconds. */
  readonly timeout?: number;
  /** Instruction files or globs, resolved to absolute paths. */
  readonly instructions?: readonly string[];
  readonly endpoint: EndpointSettings;
  readonly providers: Readonly<Record<string, ProviderSettings>>;
  readonly cli: {
    readonly sessionMaxTokens?: number;
    /** Idle minutes before a thread starts fresh; 0 never expires. */
    readonly sessionTtlMinutes?: number;
    readonly next?: boolean;
    readonly spinner?: "auto" | "off" | "ascii";
  };
  readonly tui: { readonly theme?: string; readonly contextWindow?: number; readonly mouse?: boolean; readonly updateView?: UpdateView };
}

export type Kind = "string" | "stringArray" | "boolean" | "positiveInteger" | "nonNegativeNumber" | "timeout" | "temperature" | "spinner" | "updateView";
export interface MapShape { readonly entry: Shape; readonly keyPattern: string }
export interface Shape { readonly [key: string]: Kind | Shape | MapShape }

export function isMapShape(shape: Shape | MapShape): shape is MapShape {
  return typeof shape["keyPattern"] === "string" && typeof shape["entry"] === "object";
}

const ENDPOINT: Shape = { url: "string", apiKey: "string", organization: "string", project: "string" };
const PROVIDER_CONNECTION: Shape = { baseURL: "string", baseUrl: "string", apiKey: "string" };
const PROVIDERS: MapShape = {
  keyPattern: "^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]+$",
  entry: {
    name: "string", settings: PROVIDER_CONNECTION,
    models: {
      keyPattern: "^(?!(?:__proto__|constructor|prototype)$)\\S+$",
      entry: { name: "string", modelID: "string", limit: { context: "positiveInteger" }, disabled: "boolean" },
    },
  },
};
const COMMON: Shape = {
  model: "string", system: "string", temperature: "temperature", maxTokens: "positiveInteger",
  timeout: "timeout", instructions: "stringArray", endpoint: ENDPOINT, providers: PROVIDERS,
};
const CLI: Shape = { sessionMaxTokens: "positiveInteger", sessionTtlMinutes: "nonNegativeNumber", next: "boolean", spinner: "spinner" };
const TUI: Shape = { theme: "string", contextWindow: "positiveInteger", mouse: "boolean", updateView: "updateView" };
/** The whole configuration, as ASK_CONFIG_CONTENT and flags express it. */
const ALL: Shape = { ...COMMON, cli: CLI, tui: TUI };

/** Each file's accepted settings; schema/*.schema.json must describe exactly these. */
export const CONFIG_SHAPES: Readonly<Record<"ask" | "cli" | "tui", Shape>> = { ask: COMMON, cli: CLI, tui: TUI };

/** Which file fills which part of the configuration. */
const FILES = [
  { name: "ask", shape: COMMON, section: null },
  { name: "cli", shape: CLI, section: "cli" },
  { name: "tui", shape: TUI, section: "tui" },
] as const;

/** Named variables: one setting each, above ASK_CONFIG_CONTENT and below flags. */
export const NAMED_VARIABLES: readonly { readonly name: string; readonly path: readonly string[] }[] = [
  { name: "ASK_MODEL", path: ["model"] },
  { name: "ASK_SYSTEM", path: ["system"] },
  { name: "ASK_TIMEOUT", path: ["timeout"] },
  { name: "ASK_NEXT", path: ["cli", "next"] },
  { name: "ASK_SESSION_TTL", path: ["cli", "sessionTtlMinutes"] },
  { name: "ASK_SPINNER", path: ["cli", "spinner"] },
  { name: "ASK_THEME", path: ["tui", "theme"] },
  { name: "ASK_CONTEXT_WINDOW", path: ["tui", "contextWindow"] },
];

/** Settings an untrusted project layer may not set: where requests go, and with what key. */
const RESTRICTED = new Set(["endpoint", "providers"]);

type Plain = Record<string, unknown>;
const isPlain = (value: unknown): value is Plain =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// JSONC

/**
 * JSON with // and /* comments and trailing commas. Comments and dropped commas
 * become spaces, so JSON.parse positions still point into the original text.
 */
export function parseJsonc(text: string, file: string): unknown {
  let out = "";
  let i = 0;
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  while (i < text.length) {
    const char = text[i]!;
    if (char === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (char === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      out += blank(text.slice(i, stop));
      i = stop;
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new ConfigFileError(`${terminalField(file)}: unterminated /* comment`);
      out += blank(text.slice(i, end + 2));
      i = end + 2;
    } else {
      out += char;
      i++;
    }
  }
  try {
    return JSON.parse(withoutTrailingCommas(out));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const position = /position (\d+)/.exec(message);
    let where = "";
    if (position) {
      const before = text.slice(0, Number(position[1]));
      where = `:${before.split("\n").length}:${before.length - before.lastIndexOf("\n")}`;
    }
    throw new ConfigFileError(`${terminalField(file)}${where}: invalid JSON (${message.replace(/ in JSON at.*$/, "")})`);
  }
}

/** Blank a comma followed only by whitespace and } or ], outside strings. */
function withoutTrailingCommas(text: string): string {
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '"') {
      for (i++; i < chars.length && chars[i] !== '"'; i++) if (chars[i] === "\\") i++;
    } else if (chars[i] === ",") {
      let j = i + 1;
      while (j < chars.length && /\s/.test(chars[j]!)) j++;
      if (chars[j] === "}" || chars[j] === "]") chars[i] = " ";
    }
  }
  return chars.join("");
}

// ---------------------------------------------------------------------------
// Validation and substitution

function checkValue(kind: Kind, value: unknown, where: string): unknown {
  const fail = (expected: string) => { throw new ConfigFileError(`${where} must be ${expected}`); };
  switch (kind) {
    case "string": if (typeof value !== "string") fail("a string"); return value;
    case "stringArray":
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) fail("an array of strings");
      return value;
    case "boolean": if (typeof value !== "boolean") fail("true or false"); return value;
    case "positiveInteger":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) fail("a positive integer");
      return value;
    case "nonNegativeNumber":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail("a number of at least 0");
      return value;
    case "spinner":
      if (value !== "auto" && value !== "off" && value !== "ascii") fail('"auto", "off" or "ascii"');
      return value;
    case "updateView":
      if (value !== "search-replace" && value !== "diff") fail('"search-replace" or "diff"');
      return value;
    case "temperature":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 2) fail("a number from 0 to 2");
      return value;
    case "timeout":
      if (typeof value !== "number") fail("positive seconds");
      try { timeoutSecondsToMs(value as number); } catch { fail("positive seconds (at least 0.001, at most 2147483.647)"); }
      return value;
  }
}

/** Validate against a shape. Unknown keys are reported and dropped; wrong types throw. */
function validate(value: unknown, shape: Shape | MapShape, where: string, notes: string[], prefix = ""): Plain {
  if (!isPlain(value)) throw new ConfigFileError(`${where}${prefix ? ` ${terminalField(prefix)}` : ""} must be a JSON object`);
  const out: Plain = {};
  const map = isMapShape(shape) ? shape : undefined;
  const pattern = map && new RegExp(map.keyPattern);
  for (const [key, raw] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (key === "$schema" && !prefix) continue;
    if (pattern && !pattern.test(key)) throw new ConfigFileError(`${where}: invalid ID in ${terminalField(name)}`);
    const kind = map ? map.entry : Object.hasOwn(shape, key) ? (shape as Shape)[key] : undefined;
    if (kind === undefined) { notes.push(`${where}: unknown setting ${terminalField(name)} (ignored)`); continue; }
    if (raw === null) { out[key] = null; continue; }
    out[key] = typeof kind === "string"
      ? checkValue(kind, raw, `${where}: ${terminalField(name)}`)
      : validate(raw, kind, where, notes, name);
  }
  // Accept both spellings, but merge and pair credentials against one key.
  if (shape === PROVIDER_CONNECTION && Object.hasOwn(out, "baseUrl")) {
    if (!Object.hasOwn(out, "baseURL")) out["baseURL"] = out["baseUrl"];
    delete out["baseUrl"];
  }
  return out;
}

const ENV_REFERENCE = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const HAS_ENV_REFERENCE = /\{env:[A-Za-z_][A-Za-z0-9_]*\}/;

/** Resolve {env:NAME} in every string; unset variables become "". */
function substitute(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") return value.replace(ENV_REFERENCE, (_, name: string) => env[name] ?? "");
  if (Array.isArray(value)) return value.map((item) => substitute(item, env));
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, env)]));
  return value;
}

/** An empty string means "not set", so `"{env:UNSET}"` falls through to lower layers. */
function dropEmpty(value: Plain): Plain {
  const out: Plain = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === "") continue;
    out[key] = isPlain(item) ? dropEmpty(item) : item;
  }
  return out;
}

/** Remove what an untrusted project layer may not set, naming each removal. */
function restrict(value: Plain, label: string, notes: string[], prefix = ""): Plain {
  const out: Plain = {};
  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (!prefix && RESTRICTED.has(key)) {
      notes.push(`${label}: ignored ${name} (an untrusted project cannot choose the endpoint or key; see ask /trust)`);
    } else if (typeof item === "string" && HAS_ENV_REFERENCE.test(item)) {
      notes.push(`${label}: ignored ${name} ({env:} is not resolved in an untrusted project; see ask /trust)`);
    } else {
      out[key] = isPlain(item) ? restrict(item, label, notes, name) : item;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Files

/** `$XDG_CONFIG_HOME/ask`, else `~/.config/ask`. A relative XDG value is
 * ignored, as the XDG spec requires, so the location never depends on the cwd.
 */
export function globalConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env["XDG_CONFIG_HOME"];
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(homedir(), ".config"), "ask");
}

/** Persistent environment paths must not select files relative to a repository. */
export function environmentDirectory(value: string, name: string): string {
  if (value === "~" || value.startsWith("~/")) return path.resolve(homedir(), value.slice(2));
  if (!path.isAbsolute(value)) {
    throw new ConfigFileError(`${name} must be an absolute path or start with ~/` +
      (name === "ASK_CONFIG" ? "; use --config for a cwd-relative config directory." : "."));
  }
  return value;
}

/** Only an explicit --config may resolve relative to cwd; it overrides ASK_CONFIG. */
export function customConfigDir(cwd: string, env: NodeJS.ProcessEnv, configDir?: string): string | undefined {
  if (configDir !== undefined) {
    if (!configDir) return undefined;
    return configDir === "~" || configDir.startsWith("~/")
      ? path.resolve(homedir(), configDir.slice(2)) : path.resolve(cwd, configDir);
  }
  return env["ASK_CONFIG"] ? environmentDirectory(env["ASK_CONFIG"], "ASK_CONFIG") : undefined;
}

/** Like ssh, refuse a file that someone else could have written. */
function unsafeReason(info: Stats): string | null {
  if (!info.isFile()) return "not a regular file";
  if (process.platform === "win32") return null;
  if (info.mode & 0o002) return "writable by every user (run chmod o-w on it)";
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid && info.uid !== 0) return "owned by another user";
  return null;
}

async function readConfigFile(file: string, noFollow = false, check = unsafeReason): Promise<{ refused: string } | { text: string; mode: number }> {
  // Check and read the same opened file. Non-blocking open lets us reject FIFOs.
  try {
    const before = noFollow && !constants.O_NOFOLLOW ? await lstat(file) : undefined;
    if (before?.isSymbolicLink()) return { refused: "symbolic links are not allowed" };
    const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (noFollow ? constants.O_NOFOLLOW ?? 0 : 0));
    try {
      const info = await handle.stat();
      if (before && (before.dev !== info.dev || before.ino !== info.ino)) return { refused: "file changed while opening" };
      const refused = check(info);
      if (refused) return { refused };
      return { text: await handle.readFile("utf8"), mode: info.mode & 0o777 };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EISDIR") return { refused: "not a regular file" };
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false);
}

/** `name.json` or `name.jsonc` in `dir`; both at once is ambiguous. */
async function findFile(dir: string, name: string): Promise<string | null> {
  const json = path.join(dir, `${name}.json`);
  const jsonc = path.join(dir, `${name}.jsonc`);
  const [hasJson, hasJsonc] = await Promise.all([exists(json), exists(jsonc)]);
  if (hasJson && hasJsonc) throw new ConfigFileError(`both ${terminalField(json)} and ${terminalField(jsonc)} exist; keep one`);
  return hasJson ? json : hasJsonc ? jsonc : null;
}

interface FileLayer { readonly file: string; readonly data: Plain }

/** Read the config files in a directory as one layer's worth of data. */
async function readDirectory(dir: string, names: readonly ("ask" | "cli" | "tui")[], notes: string[]): Promise<FileLayer[]> {
  const layers: FileLayer[] = [];
  for (const entry of FILES.filter((candidate) => names.includes(candidate.name))) {
    const file = await findFile(dir, entry.name);
    if (!file) continue;
    const config = await readConfigFile(file);
    if ("refused" in config) { notes.push(`not reading ${terminalField(file)}: ${config.refused}`); continue; }
    const parsed = parseJsonc(config.text, file);
    if (entry.section === null && isPlain(parsed) && ("cli" in parsed || "tui" in parsed)) {
      throw new ConfigFileError(`${terminalField(file)}: put CLI and TUI settings in cli.json and tui.json`);
    }
    const data = validate(parsed, entry.shape, terminalField(file), notes);
    layers.push({ file, data: entry.section ? { [entry.section]: data } : data });
  }
  return layers;
}

/** The project root: the Git work tree containing `cwd`, or `cwd` itself. */
export async function projectRoot(cwd: string): Promise<string> {
  return (await gitRoot(cwd)) ?? cwd;
}

/** Project config files in a stable order: ./ask.json(c), then .ask/{ask,cli,tui}.json(c). */
async function projectFiles(root: string, names: readonly string[] = ["ask", "cli", "tui"]): Promise<string[]> {
  const files: string[] = [];
  const top = await findFile(root, "ask");
  if (top) files.push(top);
  for (const name of ["ask", "cli", "tui"]) {
    // Inactive files still participate in trust, but ambiguity is only an error
    // when that interface is loaded (or during an explicit full check).
    if (!names.includes(name)) {
      for (const extension of ["json", "jsonc"]) {
        const file = path.join(root, ".ask", `${name}.${extension}`);
        if (await exists(file)) files.push(file);
      }
      continue;
    }
    const file = await findFile(path.join(root, ".ask"), name);
    if (file) files.push(file);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Saving a setting

interface Token { readonly kind: string; readonly start: number; readonly end: number }

/** Significant JSONC tokens with their positions; comments and whitespace are skipped. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (/\s/.test(char)) { i++; continue; }
    if (char === "/" && text[i + 1] === "/") { const end = text.indexOf("\n", i); i = end < 0 ? text.length : end; continue; }
    if (char === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); i = end < 0 ? text.length : end + 2; continue; }
    if (char === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      tokens.push({ kind: "string", start: i, end: j + 1 });
      i = j + 1;
      continue;
    }
    if ("{}[]:,".includes(char)) { tokens.push({ kind: char, start: i, end: i + 1 }); i++; continue; }
    let j = i;
    while (j < text.length && !/[\s,:[\]{}"/]/.test(text[j]!)) j++;
    tokens.push({ kind: "literal", start: i, end: Math.max(j, i + 1) });
    i = Math.max(j, i + 1);
  }
  return tokens;
}

/**
 * Set one top-level key in a JSON(C) object, changing only that value (or adding
 * it before the closing brace). Comments, formatting and other keys are kept.
 */
export function setTopLevelKey(text: string, key: string, value: unknown): string {
  const tokens = tokenize(text);
  if (tokens[0]?.kind !== "{") throw new ConfigFileError("the file must contain a JSON object");
  const encoded = JSON.stringify(value);
  let depth = 0;
  let replace: { start: number; end: number } | null = null;
  let close = -1;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "{" || token.kind === "[") depth++;
    else if (token.kind === "}" || token.kind === "]") {
      depth--;
      if (depth === 0) { close = i; break; }
    } else if (depth === 1 && token.kind === "string" && tokens[i + 1]?.kind === ":" &&
      JSON.parse(text.slice(token.start, token.end)) === key) {
      // The value runs to its matching bracket; the last duplicate wins, as in JSON.parse.
      const first = tokens[i + 2];
      if (!first) break;
      let end = first;
      if (first.kind === "{" || first.kind === "[") {
        let nested = 0;
        for (let j = i + 2; j < tokens.length; j++) {
          const kind = tokens[j]!.kind;
          if (kind === "{" || kind === "[") nested++;
          if (kind === "}" || kind === "]") nested--;
          if (nested === 0) { end = tokens[j]!; break; }
        }
      }
      replace = { start: first.start, end: end.end };
    }
  }
  if (close < 0) throw new ConfigFileError("the file's JSON object is not closed");
  let next: string;
  if (replace) {
    next = text.slice(0, replace.start) + encoded + text.slice(replace.end);
  } else {
    const last = tokens[close - 1]!;
    const firstKey = tokens.find((token, index) => index > 0 && token.kind === "string");
    const lineStart = firstKey ? text.lastIndexOf("\n", firstKey.start) + 1 : -1;
    const indent = firstKey && /^\s*$/.test(text.slice(lineStart, firstKey.start)) ? text.slice(lineStart, firstKey.start) : "  ";
    const entry = `${indent}${JSON.stringify(key)}: ${encoded}`;
    // A comma after the previous value if needed, then the new entry on its own
    // line before the closing brace, so trailing comments stay with their lines.
    const comma = last.kind === "{" || last.kind === "," ? "" : ",";
    const brace = tokens[close]!.start;
    const braceLine = text.lastIndexOf("\n", brace - 1) + 1;
    const ownLine = /^\s*$/.test(text.slice(braceLine, brace)) && braceLine > last.end;
    const at = ownLine ? braceLine : brace;
    next = text.slice(0, last.end) + comma + text.slice(last.end, at) +
      (ownLine ? `${entry}\n` : `\n${entry}\n`) + text.slice(at);
  }
  const parsed = parseJsonc(next, "edited file") as Plain;
  if (JSON.stringify(parsed[key]) !== encoded) throw new ConfigFileError("could not update the file safely");
  return next;
}

/** The URL editors use to check each file; ask itself ignores `$schema`. */
export function schemaUrl(name: "ask" | "cli" | "tui"): string {
  return `https://raw.githubusercontent.com/codehausau/ask/main/packages/ask/schema/${name}.schema.json`;
}

/**
 * Save one setting in the user's global config file (never a project or --config
 * file), creating it if needed. Returns the file written.
 */
export async function saveGlobalSetting(
  name: "ask" | "cli" | "tui", key: string, value: unknown, env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const shape = CONFIG_SHAPES[name];
  const kind = Object.hasOwn(shape, key) ? shape[key] : undefined;
  if (typeof kind !== "string") throw new ConfigFileError(`${key} is not a ${name}.json setting`);
  checkValue(kind, value, `${name}.json: ${key}`);
  const dir = globalConfigDir(env);
  const existing = await findFile(dir, name);
  const file = existing ?? path.join(dir, `${name}.json`);
  let text: string;
  let mode = 0o600;
  if (existing) {
    const config = await readConfigFile(existing);
    if ("refused" in config) throw new ConfigFileError(`not writing ${terminalField(existing)}: ${config.refused}`);
    mode = config.mode;
    parseJsonc(config.text, existing);
    text = setTopLevelKey(config.text, key, value);
  } else {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    text = `{\n  "$schema": ${JSON.stringify(schemaUrl(name))},\n  ${JSON.stringify(key)}: ${JSON.stringify(value)}\n}\n`;
  }
  // Atomic: a crash mid-write never leaves a half-written config file.
  const temporary = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  await writeFile(temporary, text, { mode });
  await rename(temporary, file);
  return file;
}

// ---------------------------------------------------------------------------
// Trust

const PROVIDER_TRUST_VERSION = 1;
interface TrustStore { version: 1; projects: Record<string, { hash: string; files: string[]; providerTrustVersion?: number }> }
class InvalidTrustStoreError extends ConfigFileError {}

/** State that can select a request destination must not depend on the working directory. */
function routingStateDir(env: NodeJS.ProcessEnv, purpose: string): string {
  const variable = env["ASK_STATE_DIR"] ? "ASK_STATE_DIR" : "XDG_STATE_HOME";
  const root = env[variable];
  if (root && !path.isAbsolute(root)) throw new ConfigFileError(`${variable} must be absolute to ${purpose}`);
  return stateDir(env);
}

export function trustFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(routingStateDir(env, "use project trust"), "trust.json");
}

function unsafeTrustOwnership(info: Stats): string | null {
  if (process.platform === "win32") return null;
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) return "owned by another user; use a state location you own";
  return info.mode & 0o022 ? "writable by group or other users; remove those write permissions (chmod go-w)" : null;
}

async function checkTrustDirectory(file: string): Promise<void> {
  const info = await lstat(path.dirname(file));
  const reason = info.isDirectory() ? unsafeTrustOwnership(info) : "state directory is not a real directory; set ASK_STATE_DIR to the real, absolute directory";
  if (reason) throw new ConfigFileError(`unsafe project trust state directory: ${reason}`);
}

async function readTrust(env: NodeJS.ProcessEnv, notes?: string[]): Promise<TrustStore> {
  const empty: TrustStore = { version: 1, projects: {} };
  let file: string | undefined;
  try {
    file = trustFile(env);
    await checkTrustDirectory(file);
    const contents = await readConfigFile(file, true, (info) => info.isFile() ? unsafeTrustOwnership(info) : "not a regular file");
    if ("refused" in contents) throw new ConfigFileError(contents.refused);
    let parsed: unknown;
    try { parsed = JSON.parse(contents.text); } catch { throw new InvalidTrustStoreError("invalid JSON"); }
    if (isPlain(parsed) && typeof parsed["version"] === "number" && parsed["version"] !== 1) {
      throw new ConfigFileError("unsupported trust store version");
    }
    if (isPlain(parsed) && parsed["version"] === 1 && isPlain(parsed["projects"]) &&
        Object.values(parsed["projects"]).every((record) => isPlain(record) && typeof record["hash"] === "string" &&
          Array.isArray(record["files"]) && record["files"].every((item) => typeof item === "string"))) {
      return parsed as unknown as TrustStore;
    }
    throw new InvalidTrustStoreError("invalid trust record format");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return empty;
    const reason = error instanceof ConfigFileError ? error.message
      : code === "ELOOP" ? "symbolic links are not allowed" : `cannot read trust records${code ? ` (${code})` : ""}`;
    const message = `not reading ${file ? terminalField(file) : "project trust records"}: ${reason}`;
    if (!notes) {
      if (error instanceof InvalidTrustStoreError) throw new InvalidTrustStoreError(`${message}. Run ask /trust to rebuild it, or move it aside.`);
      throw new ConfigFileError(`${message}${file ? ". Fix the state location or move the unsafe trust.json aside, then run ask /trust again." : ""}`);
    }
    notes.push(message);
    return empty;
  }
}

/** Hash of every project config file's path and contents. */
async function hashFiles(root: string, files: readonly string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${path.relative(root, file)}\0${await readFile(file, "utf8")}\0`);
  return hash.digest("hex");
}

export interface TrustResult {
  readonly root: string;
  readonly files: readonly string[];
  /** Restricted settings those files set, which trust now allows. */
  readonly unlocks: readonly string[];
  readonly rebuilt?: true;
}

/** Record the project's current config files as trusted. */
export async function trustProject(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<TrustResult> {
  const root = await realpath(await projectRoot(cwd));
  const files = await projectFiles(root);
  if (!files.length) throw new ConfigFileError(`no project config in ${terminalField(root)} (ask.json, ask.jsonc or .ask/)`);
  const unlocks: string[] = [];
  for (const file of files) {
    const notes: string[] = [];
    const name = path.basename(file).replace(/\.jsonc?$/, "") as "ask" | "cli" | "tui";
    const [layer] = await readDirectory(path.dirname(file), [name], notes);
    if (layer) restrict(layer.data, path.relative(root, file), unlocks);
  }
  let rebuilt = false;
  const store = await readTrust(env).catch((error: unknown): TrustStore => {
    if (!(error instanceof InvalidTrustStoreError)) throw error;
    rebuilt = true;
    return { version: 1, projects: {} };
  });
  store.projects[root] = {
    hash: await hashFiles(root, files), files: files.map((file) => path.relative(root, file)),
    providerTrustVersion: PROVIDER_TRUST_VERSION,
  };
  await writeTrust(store, env);
  return { root, files, unlocks: unlocks.map((note) => note.replace(/ \(.*\)$/, "")), ...(rebuilt ? { rebuilt: true as const } : {}) };
}

export async function untrustProject(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const root = await realpath(await projectRoot(cwd));
  const store = await readTrust(env);
  if (!(root in store.projects)) return null;
  delete store.projects[root];
  await writeTrust(store, env);
  return root;
}

async function writeTrust(store: TrustStore, env: NodeJS.ProcessEnv): Promise<void> {
  const file = trustFile(env);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await checkTrustDirectory(file);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

// ---------------------------------------------------------------------------
// Loading

export interface LayerInfo {
  readonly label: string;
  readonly files: readonly string[];
  /** Project layers only: whether `ask /trust` covers the current files. */
  readonly trusted?: boolean;
  /** Old project trust records don't authorize provider changes. */
  readonly providersTrusted?: boolean;
}

/** One instruction file or glob, with where it came from. */
export interface InstructionEntry {
  /** Absolute path, or an absolute glob. */
  readonly pattern: string;
  /** The layer that listed it (or found AGENTS.md), for notes and --show-config. */
  readonly source: string;
  /** Untrusted project entries must stay inside this directory, after symlinks. */
  readonly within: string | null;
  /** An AGENTS.md found by convention, rather than listed in `instructions`. */
  readonly implicit: boolean;
  /** Selected by project configuration, independent of endpoint trust. */
  readonly project?: boolean;
}

export interface LoadedSettings {
  readonly settings: Settings;
  /** Setting path (e.g. "tui.theme") → the layer that supplied it. */
  readonly sources: ReadonlyMap<string, string>;
  readonly layers: readonly LayerInfo[];
  /** Ignored settings, refused files, unknown keys and the like. */
  readonly notes: readonly string[];
  /** Legacy destination before applying an explicit --base-url. */
  readonly legacyBaseURLBeforeFlags?: string;
  readonly projectRoot: string;
  readonly hasGitRoot?: boolean;
  /** Inspection can report an unusable pin without allowing a request to fall back. */
  readonly modelSelectionError?: string;
  /** Instruction files in precedence order (lowest first), not yet read. */
  readonly instructions: readonly InstructionEntry[];
  /** Config directories, lowest precedence first (global, custom, project .ask/),
   * whether or not they exist; for files such as themes/. */
  readonly directories: readonly string[];
}

export interface LoadOptions {
  /** Discover project instructions (default true); the one-shot CLI opts in explicitly. */
  readonly projectInstructions?: boolean;
  /** Common settings plus this interface; "all" is for explicit config checks. Defaults to CLI. */
  readonly interface?: "cli" | "tui" | "all";
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** --config <dir>; overrides $ASK_CONFIG. */
  readonly configDir?: string | undefined;
  /** Already-parsed flag values, in the shape of the whole configuration. */
  readonly flags?: Plain;
}

/** Parse a named variable's or flag's text into its setting's type. */
function settingValue(name: string, raw: string, kind: Kind): unknown {
  const invalid = (expected: string) => new ConfigFileError(`Invalid ${name}: must be ${expected}`);
  switch (kind) {
    case "string": return raw;
    case "stringArray": return [raw];
    case "updateView": return checkValue(kind, raw, name);
    case "boolean": return raw !== "0" && raw.toLowerCase() !== "false";
    case "positiveInteger": {
      const number = Number(raw);
      if (!raw.trim() || !Number.isSafeInteger(number) || number <= 0) throw invalid("a positive integer");
      return number;
    }
    case "nonNegativeNumber": {
      const number = Number(raw);
      if (!raw.trim() || !Number.isFinite(number) || number < 0) throw invalid("a number of at least 0");
      return number;
    }
    // As before: 0 (or off/false) disables, ascii forces ASCII frames, anything else is automatic.
    case "spinner": {
      const value = raw.trim().toLowerCase();
      return ["0", "off", "false"].includes(value) ? "off" : value === "ascii" ? "ascii" : "auto";
    }
    case "temperature": {
      const number = Number(raw);
      if (!raw.trim() || !Number.isFinite(number) || number < 0 || number > 2) throw invalid("a number from 0 to 2");
      return number;
    }
    case "timeout": {
      const number = Number(raw);
      try { timeoutSecondsToMs(number); } catch { throw invalid("positive seconds (at least 0.001, at most 2147483.647)"); }
      if (!raw.trim()) throw invalid("positive seconds");
      return number;
    }
  }
}

/** The flags layer from `[--flag, raw value, setting path]` entries; unset flags are skipped. */
export function flagLayer(entries: readonly (readonly [string, string | undefined, readonly string[]])[]): Plain {
  const layer: Plain = {};
  for (const [flag, raw, segments] of entries) {
    if (raw !== undefined) setPath(layer, segments, settingValue(flag, raw, kindAt(segments)));
  }
  return layer;
}

function kindAt(segments: readonly string[]): Kind {
  let shape: Kind | Shape | MapShape = ALL;
  const invalid = () => new ConfigFileError(`Unknown setting path: ${terminalField(segments.join("."))}`);
  for (const segment of segments) {
    if (typeof shape === "string" || isMapShape(shape) || !Object.hasOwn(shape, segment)) throw invalid();
    shape = shape[segment]!;
  }
  if (typeof shape !== "string") throw invalid();
  return shape;
}

function setPath(target: Plain, segments: readonly string[], value: unknown): void {
  let node = target;
  for (const [index, key] of segments.entries()) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") throw new ConfigFileError("Invalid setting path");
    if (index === segments.length - 1) node[key] = value;
    else node = (node[key] ??= {}) as Plain;
  }
}

/** Hybrid merge: objects by key, scalars replaced, arrays joined without duplicates, null removes. */
function merge(target: Plain, layer: Plain, label: string, sources: Map<string, string>, prefix = ""): void {
  const removeSources = (value: unknown, name: string) => {
    if (isPlain(value)) for (const [key, item] of Object.entries(value)) removeSources(item, `${name}.${key}`);
    else sources.delete(name);
  };
  for (const [key, value] of Object.entries(layer)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const name = prefix ? `${prefix}.${key}` : key;
    if (value === null) {
      removeSources(target[key], name);
      delete target[key];
    } else if (isPlain(value)) {
      if (!isPlain(target[key])) target[key] = {};
      merge(target[key] as Plain, value, label, sources, name);
    } else if (Array.isArray(value)) {
      const previous = Array.isArray(target[key]) ? target[key] as unknown[] : [];
      const seen = new Set(previous.map((item) => JSON.stringify(item)));
      target[key] = [...previous, ...value.filter((item) => !seen.has(JSON.stringify(item)) && seen.add(JSON.stringify(item)))];
      sources.set(name, previous.length ? `${sources.get(name)} + ${label}` : label);
    } else {
      target[key] = value;
      sources.set(name, label);
    }
  }
}

/**
 * A layer that points the endpoint somewhere new without giving a key must not
 * inherit a lower layer's key: that key belongs to the other endpoint.
 */
function pairEndpoint(target: Plain, layer: Plain, label: string, sources: Map<string, string>, notes: string[]): void {
  const next = isPlain(layer["endpoint"]) ? layer["endpoint"] : null;
  const current = isPlain(target["endpoint"]) ? target["endpoint"] : null;
  const pair = (next: unknown, current: unknown, prefix: string, urlKey: string, keys: string[], fallback?: string) => {
    if (!isPlain(next) || !isPlain(current) || !Object.hasOwn(next, urlKey)) return;
    if ((next[urlKey] ?? fallback) === (current[urlKey] ?? fallback)) return;
    for (const key of keys) {
      if (next[key] !== undefined || current[key] === undefined) continue;
      const name = `${prefix}.${key}`;
      const advice = label === "flag" && key === "apiKey" ? "pass --api-key for the new URL" : `set ${name} in the same place`;
      notes.push(`${label} changes ${prefix}.${urlKey}, so ${name} from ${sources.get(name)} is not used; ${advice}`);
      delete current[key];
      sources.delete(name);
    }
  };
  pair(next, current, "endpoint", "url", ["apiKey", "organization", "project"], DEFAULT_BASE_URL);
  const providers = layer["providers"];
  const previous = target["providers"];
  if (!isPlain(providers) || !isPlain(previous)) return;
  for (const [id, provider] of Object.entries(providers)) {
    const prior = previous[id];
    if (isPlain(provider) && isPlain(prior)) pair(provider["settings"], prior["settings"], `providers.${id}.settings`, "baseURL", ["apiKey"]);
  }
}

/** A slash is also valid in a legacy model ID (e.g. on OpenRouter). */
function providerPrefix(model: unknown): string | undefined {
  if (typeof model !== "string") return undefined;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : undefined;
}

export interface ModelRoute {
  readonly model: string;
  readonly label: string;
  readonly contextWindow: number | undefined;
  readonly endpoint: EndpointSettings;
  readonly apiKeySetting: string;
  readonly provider?: string;
  readonly retargeted?: true;
}

export function retargetedKeyHint(route: ModelRoute): string {
  const alternative = route.provider
    ? `To keep the key off the command line, set providers.${route.provider}.settings.baseURL and reference an exported variable in its apiKey, then omit --base-url.`
    : "To keep the key off the command line, export OPENAI_BASE_URL alongside OPENAI_API_KEY and omit --base-url. Make sure no endpoint config overrides the URL.";
  return `no API key: --base-url changes the destination; pass --api-key for the new URL (inherited credentials are not sent). ${alternative}`;
}

export interface ModelChoice { readonly id: string; readonly label: string; readonly name?: string }

export function selectedModel(loaded: LoadedSettings): string {
  return loaded.settings.model ?? DEFAULT_MODEL;
}

function configuredProvider(loaded: LoadedSettings, model: string): string | undefined {
  const prefix = providerPrefix(model);
  return prefix && Object.hasOwn(loaded.settings.providers, prefix) ? prefix : undefined;
}

function modelEntry(provider: ProviderSettings, key: string): ProviderModelSettings | undefined {
  return provider.models && Object.hasOwn(provider.models, key) ? provider.models[key] : undefined;
}

/** Local catalog only: do not contact providers or include explicitly disabled rows. */
export function modelChoices(loaded: LoadedSettings, current = selectedModel(loaded), env = process.env): ModelChoice[] {
  const ids = new Set([current, selectedModel(loaded), ...(env["ASK_MODELS"] ?? "").split(/\s+/)]);
  for (const [provider, settings] of Object.entries(loaded.settings.providers)) {
    for (const key of Object.keys(settings.models ?? {})) ids.add(`${provider}/${key}`);
  }
  const choices: ModelChoice[] = [];
  for (const id of ids) {
    if (!isModelSelection(id)) continue;
    const prefix = configuredProvider(loaded, id);
    if (!prefix) { choices.push({ id, label: id }); continue; }
    const provider = loaded.settings.providers[prefix]!;
    const key = id.slice(prefix.length + 1);
    const entry = modelEntry(provider, key);
    if (key && !entry?.disabled) {
      const name = entry?.name;
      choices.push({ id, label: `${provider.name ?? prefix} / ${name ?? key}`, ...(name ? { name } : {}) });
    }
  }
  return choices;
}

const MODEL_COMMAND = "/model selection";
const isModelSelection = (value: unknown): value is string => typeof value === "string" && /^\S+$/u.test(value) && !/[\x00-\x1f\x7f]/u.test(value);

export function selectModel(loaded: LoadedSettings, model: string): LoadedSettings {
  if (!isModelSelection(model)) throw new ConfigFileError("/model expects a single model ID");
  const { modelSelectionError: _error, ...config } = loaded;
  return { ...config, settings: { ...loaded.settings, model }, sources: new Map(loaded.sources).set("model", MODEL_COMMAND) };
}

function modelSelectionFile(root: string, dir: string): string {
  const scope = createHash("sha256").update(root).digest("hex");
  return path.join(dir, "model-selections", `${scope}.json`);
}

/** A saved project selection sits below explicit launch overrides and above config. */
export async function loadModelSelection(loaded: LoadedSettings, env = process.env, inspect = false): Promise<LoadedSettings> {
  const source = loaded.sources.get("model");
  if (source === "flag" || source === "env ASK_MODEL") return loaded;
  let dir: string;
  try { dir = routingStateDir(env, "use a saved model selection"); } catch (error) {
    if (!(error instanceof ConfigFileError)) throw error;
    return { ...loaded, notes: [...loaded.notes, `not reading saved model selections: ${error.message}; using configured model selection`] };
  }
  let root = loaded.projectRoot;
  let filename: string;
  const invalid = (reason: string): LoadedSettings => {
    const message =
      `saved model selection in ${terminalField(filename)}: ${reason}. Refusing to fall back to another model. ` +
      "Use --model or ASK_MODEL for this run, or run ask /model <name> to replace the saved selection.";
    if (inspect) return { ...loaded, modelSelectionError: message };
    throw new ConfigFileError(message);
  };
  let file: Awaited<ReturnType<typeof readConfigFile>>;
  for (;;) {
    filename = modelSelectionFile(root, dir);
    try { file = await readConfigFile(filename, true); break; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") return invalid(code === "ELOOP" ? "symbolic links are not allowed" : `cannot read the saved file${code ? ` (${code})` : ""}`);
      const parent = path.dirname(root);
      if (loaded.hasGitRoot || parent === root) return loaded;
      // Even if Git can't report its root, don't inherit from outside a checkout.
      // Treat any .git entry (including a worktree file) as a boundary.
      const boundary = await lstat(path.join(root, ".git")).then(() => true,
        (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
      if (boundary) return loaded;
      root = parent;
    }
  }
  if ("refused" in file) return invalid(file.refused);
  let value: unknown;
  try { value = JSON.parse(file.text); } catch { return invalid("invalid JSON"); }
  if (!isPlain(value) || !isModelSelection(value["model"]) ||
      (value["provider"] !== null && (typeof value["provider"] !== "string" || value["provider"] !== providerPrefix(value["model"])))) {
    return invalid("invalid model or provider record");
  }
  const current = configuredProvider(loaded, value["model"]) ?? null;
  // Don't reroute a saved ID if a provider is added or removed.
  if (value["provider"] !== current) {
    const model = terminalField(value["model"]);
    return invalid(value["provider"] === null
      ? `${model} was saved for the legacy endpoint but now selects provider ${terminalField(current!)}`
      : `${model} refers to provider ${terminalField(value["provider"])}, which is no longer configured`);
  }
  const selection = selectModel(loaded, value["model"]);
  return root === loaded.projectRoot ? selection : {
    ...selection, notes: [...selection.notes, `using saved model selection from ${terminalField(root)} (no Git root detected)`],
  };
}

export async function saveModelSelection(loaded: LoadedSettings, env = process.env): Promise<void> {
  const model = selectedModel(loaded);
  const file = modelSelectionFile(loaded.projectRoot, routingStateDir(env, "save a model selection"));
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ model, provider: configuredProvider(loaded, model) ?? null })}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

/** Resolve the wire model ID and its endpoint together, without borrowing legacy credentials. */
export function resolveModel(loaded: LoadedSettings): ModelRoute {
  if (loaded.modelSelectionError) throw new ConfigFileError(loaded.modelSelectionError);
  const { settings, sources } = loaded;
  const selection = selectedModel(loaded);
  const id = configuredProvider(loaded, selection);
  if (!id) {
    const retargeted = sources.get("endpoint.url") === "flag" &&
      (settings.endpoint.url ?? DEFAULT_BASE_URL) !== (loaded.legacyBaseURLBeforeFlags ?? DEFAULT_BASE_URL);
    return {
      model: selection, label: selection, contextWindow: settings.tui.contextWindow,
      endpoint: settings.endpoint, apiKeySetting: "endpoint.apiKey",
      ...(retargeted ? { retargeted: true as const } : {}),
    };
  }
  const provider = settings.providers[id]!;
  const key = selection.slice(id.length + 1);
  if (!key) throw new ConfigFileError(`model ID missing after ${terminalField(id)}/`);
  const entry = modelEntry(provider, key);
  const source = sources.get("model");
  if (entry?.disabled && source !== "flag" && source !== "env ASK_MODEL" && source !== MODEL_COMMAND) {
    throw new ConfigFileError(`model ${terminalField(selection)} is disabled as a config default; select it explicitly with /model, --model or ASK_MODEL`);
  }
  const prefix = `providers.${id}.settings`;
  const overrideURL = sources.get("endpoint.url") === "flag";
  const url = overrideURL ? settings.endpoint.url : provider.settings?.baseURL;
  if (!url) throw new ConfigFileError(`set ${prefix}.baseURL or pass --base-url to use ${terminalField(selection)}`);
  const retargeted = overrideURL && url !== provider.settings?.baseURL;
  const apiKey = sources.get("endpoint.apiKey") === "flag" ? settings.endpoint.apiKey : retargeted ? undefined : provider.settings?.apiKey;
  return {
    model: entry?.modelID ?? key, label: `${provider.name ?? id} / ${entry?.name ?? key}`,
    contextWindow: settings.tui.contextWindow ?? entry?.limit?.context,
    endpoint: apiKey === undefined ? { url } : { url, apiKey }, apiKeySetting: `${prefix}.apiKey`,
    provider: id, ...(retargeted ? { retargeted: true as const } : {}),
  };
}

/** Load common and active-interface layers. Throws ConfigFileError for invalid active files or values. */
export async function loadSettings(options: LoadOptions = {}): Promise<LoadedSettings> {
  const active = options.interface ?? "cli";
  const names: readonly ("ask" | "cli" | "tui")[] = active === "all" ? ["ask", "cli", "tui"] : ["ask", active];
  // Drop inactive sections before validation, including incorrectly typed ones.
  const scoped = (value: unknown): unknown => isPlain(value) && active !== "all"
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== (active === "cli" ? "tui" : "cli")))
    : value;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const custom = customConfigDir(cwd, env, options.configDir);
  const notes: string[] = [];
  const instructions: InstructionEntry[] = [];
  /** A directory's AGENTS.md, by convention. Missing is fine. */
  const agents = async (dir: string, source: string, within: string | null, project = false) => {
    if (project && options.projectInstructions === false) return;
    const file = path.join(dir, "AGENTS.md");
    if (await exists(file)) instructions.push({ pattern: file, source, within, implicit: true, project });
  };
  /**
   * Resolve a layer's `instructions` against its own directory, record them, and
   * rewrite them as absolute paths so --show-config shows what will be read.
   * An untrusted project may only name relative paths inside the project.
   */
  const listInstructions = (data: Plain, base: string, source: string, within: string | null, project = false): Plain => {
    if (project && options.projectInstructions === false) {
      const selected = { ...data };
      delete selected["instructions"];
      return selected;
    }
    const listed = data["instructions"];
    if (listed === null) {
      // null clears earlier `instructions`; conventional AGENTS.md files stay.
      for (let i = instructions.length - 1; i >= 0; i--) if (!instructions[i]!.implicit) instructions.splice(i, 1);
      return data;
    }
    if (!Array.isArray(listed)) return data;
    const resolved: string[] = [];
    for (const entry of listed as string[]) {
      if (!entry) continue;
      const home = entry === "~" || entry.startsWith("~/");
      if (within && (home || path.isAbsolute(entry))) {
        notes.push(`${source}: ignored instruction ${terminalField(entry)} (an untrusted project may only name files inside it)`);
        continue;
      }
      const absolute = home ? path.join(homedir(), entry.slice(2)) : path.resolve(base, entry);
      const relative = within ? path.relative(within, absolute) : "";
      if (within && (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
        notes.push(`${source}: ignored instruction ${terminalField(entry)} (outside the project)`);
        continue;
      }
      if (!instructions.some((item) => item.pattern === absolute)) instructions.push({ pattern: absolute, source, within, implicit: false, project });
      resolved.push(absolute);
    }
    return { ...data, instructions: resolved };
  };
  const layers: LayerInfo[] = [];
  const merged: Plain = {};
  const sources = new Map<string, string>();
  const modelLayers: { label: string; data: Plain; providersTrusted: boolean | undefined }[] = [];
  const ignoredProviders = new Set<string>();
  const mergeLayer = (data: Plain, label: string, providersTrusted?: boolean) => {
    const { model, ...rest } = data;
    if (model !== undefined) modelLayers.push({ label, data: { model }, providersTrusted });
    merge(merged, rest, label, sources);
  };
  const apply = (label: string, data: Plain, files: readonly string[], info: Partial<LayerInfo> = {}) => {
    const clean = dropEmpty(data);
    pairEndpoint(merged, clean, label, sources, notes);
    mergeLayer(clean, label, info.providersTrusted);
    layers.push({ label, files, ...info });
  };

  // OPENAI_* are other tools' conventions too, so they are only defaults.
  apply("environment default", dropEmpty(substitute({
    endpoint: { url: "{env:OPENAI_BASE_URL}", apiKey: "{env:OPENAI_API_KEY}", organization: "{env:OPENAI_ORG_ID}", project: "{env:OPENAI_PROJECT_ID}" },
  }, env) as Plain), []);

  const global = globalConfigDir(env);
  await agents(global, "global AGENTS.md", null);
  for (const layer of await readDirectory(global, names, notes)) {
    const label = `global ${path.basename(layer.file)}`;
    apply(label, listInstructions(substitute(layer.data, env) as Plain, global, label, null), [layer.file]);
  }

  const directories = [global];
  if (custom) {
    const dir = custom;
    directories.push(dir);
    if (!await stat(dir).then((info) => info.isDirectory(), () => false)) {
      throw new ConfigFileError(`${options.configDir ? "--config" : "ASK_CONFIG"} ${terminalField(dir)} is not a directory`);
    }
    await agents(dir, "custom AGENTS.md", null);
    for (const layer of await readDirectory(dir, names, notes)) {
      const label = `custom ${path.basename(layer.file)}`;
      apply(label, listInstructions(substitute(layer.data, env) as Plain, dir, label, null), [layer.file]);
    }
  }

  const git = await gitRoot(cwd);
  const root = await realpath(git ?? cwd).catch(() => path.resolve(cwd));
  const files = await projectFiles(root, names);
  let trusted = false;
  let providersTrusted = false;
  if (files.length) {
    const recorded = (await readTrust(env, notes)).projects[root];
    trusted = recorded !== undefined && recorded.hash === await hashFiles(root, files);
    providersTrusted = trusted && recorded?.providerTrustVersion === PROVIDER_TRUST_VERSION;
    if (recorded && !trusted) notes.push(`project config in ${terminalField(root)} changed since it was trusted; run ask /trust again to allow its endpoint, providers and {env:} settings`);
  }
  // Project instructions are the repository's content: read them, but keep an
  // untrusted project's files inside it.
  const within = trusted ? null : root;
  directories.push(path.join(root, ".ask"));
  await agents(root, "project AGENTS.md", within, true);
  let dotAskAgents = false;
  for (const file of files) {
    const name = path.basename(file).replace(/\.jsonc?$/, "") as "ask" | "cli" | "tui";
    if (!names.includes(name)) continue;
    const inDotAsk = path.dirname(file) !== root;
    if (inDotAsk && !dotAskAgents) { dotAskAgents = true; await agents(path.dirname(file), "project .ask/AGENTS.md", within, true); }
    const [layer] = await readDirectory(path.dirname(file), [name], notes);
    if (!layer) continue;
    const label = `project ${path.relative(root, file)}`;
    if (!providersTrusted && isPlain(layer.data["providers"])) {
      for (const id of Object.keys(layer.data["providers"])) ignoredProviders.add(id);
    }
    let data: Plain;
    if (trusted && !providersTrusted) {
      const { providers, ...legacy } = layer.data;
      if (providers !== undefined) notes.push(`${label}: ignored providers (run ask /trust again to authorize project providers)`);
      data = substitute(legacy, env) as Plain;
    } else data = trusted ? substitute(layer.data, env) as Plain : restrict(layer.data, label, notes);
    apply(label, listInstructions(data, path.dirname(file), label, within, true), [file], { trusted, providersTrusted });
  }
  if (!dotAskAgents) await agents(path.join(root, ".ask"), "project .ask/AGENTS.md", within, true);

  const inline = env["ASK_CONFIG_CONTENT"];
  if (inline?.trim()) {
    const data = substitute(validate(scoped(parseJsonc(inline, "ASK_CONFIG_CONTENT")), ALL, "ASK_CONFIG_CONTENT", notes), env) as Plain;
    apply("ASK_CONFIG_CONTENT", listInstructions(data, cwd, "ASK_CONFIG_CONTENT", null), []);
  }

  // One layer per named variable, so --show-config can name each one.
  for (const { name, path: segments } of NAMED_VARIABLES) {
    if ((segments[0] === "cli" || segments[0] === "tui") && !names.includes(segments[0])) continue;
    const raw = env[name];
    if (raw === undefined) continue;
    const single: Plain = {};
    setPath(single, segments, settingValue(name, raw, kindAt(segments)));
    apply(`env ${name}`, single, []);
  }

  const legacyBaseURLBeforeFlags = (merged["endpoint"] as EndpointSettings | undefined)?.url;
  if (options.flags) {
    const flags = dropEmpty(validate(scoped(options.flags), ALL, "flags", notes));
    pairEndpoint(merged, flags, "flag", sources, notes);
    mergeLayer(flags, "flag");
    layers.push({ label: "flags", files: [] });
  }

  // An untrusted model preference can change the model, not the destination.
  // Check against the final provider map, including providers from inline config.
  const providers = (merged["providers"] ?? {}) as Settings["providers"];
  const route = (model: unknown) => {
    const id = providerPrefix(model);
    return id && Object.hasOwn(providers, id) ? id : undefined;
  };
  for (const { label, data, providersTrusted: maySwitch } of modelLayers) {
    const id = providerPrefix(data["model"]);
    if (maySwitch === false && (route(data["model"]) !== route(merged["model"]) ||
        (id && !Object.hasOwn(providers, id) && ignoredProviders.has(id)))) {
      notes.push(`${label}: ignored model (${trusted ? "run ask /trust again to authorize switching providers" : "an untrusted project cannot change providers; see ask /trust"})`);
      continue;
    }
    merge(merged, data, label, sources);
  }

  return {
    settings: {
      ...merged,
      endpoint: (merged["endpoint"] ?? {}) as EndpointSettings,
      providers,
      cli: (merged["cli"] ?? {}) as Settings["cli"],
      tui: (merged["tui"] ?? {}) as Settings["tui"],
    } as Settings,
    sources, layers, notes, projectRoot: root, hasGitRoot: git !== null, instructions, directories,
    ...(legacyBaseURLBeforeFlags === undefined ? {} : { legacyBaseURLBeforeFlags }),
  };
}

/** Human-readable layers, settings and their sources. API keys are never shown. */
export function describeSettings(loaded: LoadedSettings): string {
  const lines = ["Config layers (lowest precedence first):"];
  for (const layer of loaded.layers) {
    const trust = layer.trusted === undefined ? "" : !layer.trusted ? " (untrusted: endpoint, providers and {env:} ignored)"
      : layer.providersTrusted ? " (trusted)" : " (trusted; provider changes require ask /trust again)";
    lines.push(`  ${terminalField(layer.label)}${trust}${layer.files.length ? `: ${layer.files.map(terminalField).join(", ")}` : ""}`);
  }
  lines.push("", "Settings:");
  const walk = (value: Plain, prefix: string) => {
    for (const [key, item] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      if (isPlain(item)) { walk(item, name); continue; }
      const shown = key === "apiKey" ? "(set)" : JSON.stringify(item);
      lines.push(`  ${terminalField(name)} = ${terminalField(shown)}  (${terminalField(loaded.sources.get(name) ?? "default")})`);
    }
  };
  walk(loaded.settings as unknown as Plain, "");
  if (loaded.instructions.length) {
    lines.push("", "Instruction files (in order):");
    for (const entry of loaded.instructions) {
      lines.push(`  ${terminalField(entry.pattern)}  (${terminalField(entry.source)}${entry.within ? ", kept inside the project" : ""})`);
    }
  }
  if (loaded.notes.length) lines.push("", "Notes:", ...loaded.notes.map((note) => `  ${note}`));
  if (loaded.modelSelectionError) lines.push("", `Model selection unavailable: ${loaded.modelSelectionError}`);
  return lines.join("\n");
}
