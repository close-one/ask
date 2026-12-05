import type { TuiChat } from "./chat.ts";
import type { ManagerMode } from "./completion.ts";
import { terminalField } from "@codehaus-au/ask/internal/terminal";
import { TEMPORARY_RESET_TARGET } from "./picker.ts";

export const TUI_HELP = `Chat: mention @files or @folders anywhere; quote paths with spaces.
Typed mentions must name an existing path or glob; use the @ menu to search. Type \\@ for a literal @.
Pasted @mentions work like typed mentions. Each submission makes one logical completion; no model tools.
Transient failures may retry the same request up to twice, without model-driven follow-ups.
/review [path...]  show pending diffs    /apply [path...]  write reviewed files
/reject [path...]  discard proposals     (no paths = every pending file)
/context  manage context    /detach [path]  remove a reference or file
/attach [term]  toggle attached files/folders locally
/skill [term] or /skills [term]  open the same searchable skill-selection popup
/unskill [name]  choose/remove an active skill (instructions only; no scripts)
/copy  copy the last answer (Markdown) to your terminal clipboard
/theme [name]  choose a theme; it is saved as your default in tui.json
/model [name]  browse models or switch by ID for this run
/switch  choose a saved thread    /switch <name>  save or resume by name    /sessions  list threads
/session  show details for the current thread
/compact  summarize model history and keep the full transcript visible
/clear  clear conversation and pending edits; keep attachments and skills
/reset  choose a thread to permanently delete    /reset <name>  delete that exact thread
/new [name]  create an empty saved thread    /rename <new-name>  rename this saved thread
/help    /quit
Enter selects an open mention, otherwise sends · Shift+Enter inserts a newline
Type / for searchable commands · /context, /detach and /unskill open management popups
Ctrl+C copies highlighted text (OSC52); without a selection it exits
Ctrl+D always exits · /copy copies the last answer as Markdown
Ctrl+V pastes local clipboard text · Command/Super+C copies · Command/Super+V pastes
Tab also selects a mention · Esc closes picker · Shift+drag uses native terminal selection
PageUp/PageDown scroll. Up/Down recall your prompts. Unnamed chats are temporary.
Updates only: use the existing ask /create command for new files.`;

/** Whitespace-separated paths; quote a path containing spaces. */
export function commandPaths(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]!);
}

export function threadContextSummary(chat: TuiChat): string {
  const names = (paths: readonly string[]) => paths.map(terminalField).join(", ") || "none";
  return `Attachments: ${names(chat.attachmentPaths)}\nExcluded: ${names(chat.excludedFilePaths)}\nSkills: ${names(chat.activeSkillNames)}`;
}

export async function dispatchCommand(text: string, chat: TuiChat, actions: {
  quit(): void; clear(): void; review(paths: readonly string[]): void; copy(text: string | null): void;
  addText(text: string, color?: string): void; openManager(mode: ManagerMode, query?: string): void;
  rejected(paths: readonly string[]): void;
  applied(paths: readonly string[]): void;
  restored?(): void;
  compacting?(): void;
  compacted(summary: string): void;
  modelChanged?(label: string): void;
}, resetRevision?: string): Promise<"handled" | "return" | "prompt"> {
  if (text === "/quit" || text === "/exit") { actions.quit(); return "return"; }
  if (text === "/help") actions.addText(TUI_HELP);
  else if (text === "/session") actions.addText(chat.sessionReport());
  else if (text === "/compact") actions.compacted((await chat.compactThread(actions.compacting)).answer);
  else if (text === "/sessions") actions.addText(await chat.threads());
  else if (text === "/model") actions.openManager("model");
  else if (/^\/model\s/.test(text)) {
    const id = text.slice(6).trim();
    const label = await chat.switchModel(id);
    actions.modelChanged?.(label);
    actions.addText(`Model: ${terminalField(id)} (this run).`);
  }
  else if (text === "/switch") actions.openManager("switch");
  else if (/^\/switch(?:\s|$)/.test(text)) {
    await chat.switchThread(text.slice(7).trim());
    actions.clear();
    actions.restored?.();
    actions.addText(`Thread: ${terminalField(chat.threadName!)}\n${threadContextSummary(chat)}`);
  }
  else if (/^\/rename(?:\s|$)/.test(text)) {
    const name = text.slice(7).trim();
    const previous = chat.threadName;
    await chat.renameThread(name);
    actions.addText(previous === name ? `Already named ${terminalField(name)}.` : `Renamed ${terminalField(previous!)} to ${terminalField(name)}.`);
  }
  else if (text === "/clear") {
    await chat.clearConversation(); actions.clear();
    actions.addText("Conversation, transcript and pending edits cleared; attachments and skills kept.");
  }
  else if (text === "/reset") actions.openManager("reset");
  else if (/^\/reset\s/.test(text)) {
    const target = text.slice(7).trim();
    const name = target === TEMPORARY_RESET_TARGET ? null : target;
    const { current, startError } = await chat.resetThread(name, resetRevision);
    if (current) actions.clear();
    actions.addText(name === null ? "Temporary chat discarded. The new chat is temporary." : `Deleted thread: ${terminalField(name)}.`);
    if (startError) actions.addText(`Could not save a new thread: ${terminalField(startError)}. The new chat is temporary.`, "#fcd34d");
    else if (current && name !== null) actions.addText(`Created thread: ${terminalField(chat.threadName!)}.`);
  }
  else if (/^\/new(?:\s|$)/.test(text)) {
    await chat.newThread(text.slice(4).trim() || undefined);
    actions.clear();
    actions.addText(`Created thread: ${terminalField(chat.threadName!)}. Use /switch to return to it.`);
  } else if (/^\/skills?(?:\s|$)/.test(text)) actions.openManager("skills", text.replace(/^\/skills?\s*/, ""));
  else if (text === "/unskill") actions.openManager("unskill");
  else if (text.startsWith("/unskill ")) {
    await chat.removeSkill(text.slice(9).trim().replace(/^(["'])(.*)\1$/, "$2"));
    actions.addText("Skill removed from future requests. Earlier answers remain in chat history.");
  } else if (text === "/context") actions.openManager("context");
  else if (/^\/theme(?:\s|$)/.test(text)) actions.openManager("theme", text.replace(/^\/theme\s*/, ""));
  else if (/^\/attach(?:\s|$)/.test(text)) actions.openManager("attach", text.replace(/^\/attach\s*/, ""));
  else if (text === "/copy") { actions.copy(chat.lastAnswer); return "return"; }
  else if (text === "/detach") actions.openManager("detach");
  else if (text.startsWith("/detach ")) {
    await chat.detach(text.slice(8).replace(/^(["'])(.*)\1$/, "$2")); actions.addText("Reference/file removed from future file context.");
  } else if (/^\/review(?:\s|$)/.test(text)) actions.review(commandPaths(text.slice(7)));
  else if (/^\/reject(?:\s|$)/.test(text)) {
    const rejected = await chat.rejectAndSave(commandPaths(text.slice(7)));
    actions.rejected(rejected);
    actions.addText(`Rejected ${JSON.stringify(rejected)}; nothing written.${chat.pendingCount ? ` ${chat.pendingCount} file(s) still pending.` : ""}`);
  } else if (/^\/apply(?:\s|$)/.test(text)) {
    const applied = await chat.apply(commandPaths(text.slice(6)));
    actions.applied(applied);
    actions.addText(`Applied updates to ${JSON.stringify(applied)}. Review with git diff.${chat.pendingCount ? ` ${chat.pendingCount} file(s) still pending.` : ""}`, "#a7f3d0");
  }
  else if (text.startsWith("/")) throw new Error("Unknown command. Use /help.");
  else return "prompt";
  return "handled";
}
