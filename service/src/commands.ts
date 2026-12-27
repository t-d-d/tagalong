// Setting Claudes and groups up from inside WhatsApp (who-can-use-it.md).
// Only an owner's own number may, only in a message typed in the last ten
// minutes, and only one addressed to @claude. A command is never a request.
// The catalogue is global. Every other command acts on the chat it is sent
// in: a group, or a one-to-one chat with the number, which works the same.
import { isOwner } from "./access.ts";
import type { Bridge, Quote } from "./bridge.ts";
import type { ClaudeApi } from "./claude-api.ts";
import {
  type Claude,
  type ClaudeEntry,
  type Config,
  type Group,
  type GroupsFile,
  membersOf,
  openTo,
  versionOf,
  type GroupsStore,
  claudeSchema,
  isAccess,
  isInterjecting,
  isName,
  withoutGroup,
  withoutInterjecting,
  withoutReadWriteInterjecting,
} from "./groups.ts";
import { sessionNamed } from "./format.ts";
import { CommandError, HttpError, errorFields, log } from "./log.ts";
import { busy } from "./mailbox.ts";
import { type People, userPart } from "./people.ts";
import {
  type SessionState,
  type State,
  type StateStore,
  attachedTo,
  threadKey,
} from "./state.ts";
import { type WhatsAppStore, timeOf } from "./store.ts";

export const VERBS = [
  "help",
  "who",
  "add",
  "remove",
  "define",
  "undefine",
  "allow",
  "revoke",
  "interject",
  "set",
  "attach",
  "fresh",
  "update",
  "stop",
] as const;
export type Verb = (typeof VERBS)[number];

/** A message that is a command, whoever sent it: "@claude <verb> …" or a mention of the number. */
export const COMMAND =
  /^\s*@(claude|\d{6,})\b[\s,:]*(help|who|add|remove|define|undefine|allow|revoke|interject|set|attach|fresh|update|stop)\b(.*)$/isu;
export const FRESH_MS = 10 * 60_000;

export interface Command {
  verb: Verb;
  args: string;
}

const isVerb = (word: string): word is Verb =>
  (VERBS as readonly string[]).includes(word);

/** The command in `text`, addressed to tagalong (`self`: its numbers), or null. */
export function commandIn(
  text: string,
  self: ReadonlySet<string>,
): Command | null {
  const match = COMMAND.exec(text);
  const [, to, verb, args] = match ?? [];
  if (to === undefined || verb === undefined) return null;
  if (to.toLowerCase() !== "claude" && !self.has(to)) return null;
  const lower = verb.toLowerCase();
  return isVerb(lower) ? { verb: lower, args: (args ?? "").trim() } : null;
}

export interface Incoming {
  chat: string;
  sender: string;
  messageId: string;
  content: string;
  mentioned: string[];
}

export interface CommandDeps {
  groups: GroupsStore;
  people: People;
  store: WhatsAppStore;
  state: StateStore;
  api: ClaudeApi;
  bridge: Bridge;
  now: () => number;
  /** Queue the line telling a Claude's running session in a chat that interjecting turned on or off for it (#94). */
  tell: (chat: string, claude: string, on: boolean) => void;
  /** Drop what these Claudes have held in a chat (holding.ts). */
  drop: (chat: string, claudes: string[]) => Promise<void>;
}

/** Whether a command may run: an owner's number, and typed in the last ten minutes. */
export function mayRun(
  message: Incoming,
  deps: Pick<CommandDeps, "groups" | "people" | "store" | "now">,
): boolean {
  if (!isOwner(deps.groups.config, deps.people, message.sender)) return false;
  const row = deps.store.message(message.chat, message.messageId);
  if (row === undefined) return false;
  const sent = timeOf(row.timestamp);
  return Number.isFinite(sent) && deps.now() - sent <= FRESH_MS;
}

/** People a command names: its mentions (not tagalong) and any +44… numbers typed out. */
export function peopleIn(
  message: Incoming,
  args: string,
  people: People,
): string[] {
  const self = people.self;
  const mentioned = message.mentioned
    .map(userPart)
    .filter((user) => !self.has(user));
  const typed = args
    .split(/\s+/u)
    .map((token) => token.replace(/^\+/u, ""))
    .filter((token) => /^\d{8,15}$/u.test(token) && !self.has(token));
  return [
    ...new Set([...mentioned, ...typed].map((user) => people.canonical(user))),
  ];
}

/** The words of a command, a "quoted name" kept whole. */
export const tokens = (args: string): string[] =>
  // A phone's keyboard may turn straight quotes curly.
  (
    args
      .replace(/[\u201c\u201d\u201e\u201f]/gu, '"')
      .match(/\w+="[^"]*"|"[^"]*"|\S+/gu) ?? []
  ).map((token) => token.replace(/"/gu, ""));

/** Claude names in a command's words, with or without an @, less its own `keywords`. */
const namesIn = (args: string, keywords: string[] = []): string[] => [
  ...new Set(
    tokens(args)
      .map((word) => word.replace(/^@/u, "").toLowerCase())
      .filter((word) => isName(word) && !keywords.includes(word)),
  ),
];

/** The word that adds a Claude already interjecting: `@claude add brainstorm interjecting`. */
const INTERJECTING = "interjecting";

/** What `who` says of the catalogue-wide interjecting setting. */
const interjectingLine = (config: Config): string =>
  config.interjecting === "read-only"
    ? "Interjecting: read-only Claudes only"
    : "Interjecting: any Claude an owner sets";

/** Why a Claude may not be set to interject, or undefined if it may. */
function mayNotInterject(config: Config, name: string): string | undefined {
  if (config.interjecting === "all") return undefined;
  if (config.claudes.get(name)?.access !== "read-write") return undefined;
  return `only read-only Claudes may interject, and @${name} can change a repo. \`@claude set interjecting all\` lets every Claude interject.`;
}

/** One line about a Claude: its repo, access, environment, ref and model. */
export function line(claude: Claude, api: ClaudeApi): string {
  const extras = [
    claude.access,
    claude.environment === undefined
      ? "default environment"
      : (api.nameOf(claude.environment) ?? claude.environment),
    ...(claude.ref === "main" ? [] : [`from ${claude.ref}`]),
    ...(claude.model === undefined ? [] : [claude.model]),
    ...(claude.role === undefined
      ? []
      : [
          `role "${claude.role.length > 60 ? `${claude.role.slice(0, 60)}…` : claude.role}"`,
        ]),
  ];
  return `*@${claude.name}*: ${claude.repo}, ${extras.join(", ")}`;
}

export function describe(
  group: Group,
  config: Config,
  people: People,
  api: ClaudeApi,
  /** The running conversations, to mark one on an older version. */
  state?: State,
): string {
  const owners = config.owners.map((user) => people.nameOf(user));
  const here = group.claudes.flatMap((name) => {
    const claude = config.claudes.get(name);
    if (claude === undefined) return [];
    const askers = openTo(config, group, name)
      ? ["everyone here"]
      : [
          ...new Set(
            [...config.owners, ...membersOf(group, name)].map((user) =>
              people.nameOf(user),
            ),
          ),
        ];
    const thread = state?.threads[threadKey(group.jid, name)];
    const older =
      thread?.session != null &&
      thread.version !== "" &&
      thread.version !== versionOf(claude);
    return [
      line(claude, api),
      `  Asked by: ${askers.join(", ")}`,
      ...(group.interjecting.includes(name)
        ? ["  Interjecting: chips in without being asked"]
        : []),
      ...(state !== undefined && attachedTo(state, group.jid, name)
        ? [
            `  Uses a session an owner attached here: \`@claude fresh ${name}\` lets go of it`,
          ]
        : []),
      ...(older
        ? [`  Talking here on an older version: \`@claude update ${name}\``]
        : []),
    ];
  });
  const others = [...config.claudes.keys()].filter(
    (name) => !group.claudes.includes(name),
  );
  return [
    "Claudes here:",
    ...here,
    "",
    `Owners can ask them all: ${owners.join(", ")}`,
    ...(others.length > 0 ? [`Others you can add: ${others.join(", ")}`] : []),
    interjectingLine(config),
  ].join("\n");
}

const catalogue = (config: Config, api: ClaudeApi): string =>
  config.claudes.size === 0
    ? "No Claudes are defined yet."
    : [
        "Defined Claudes:",
        ...[...config.claudes.values()].map((claude) => line(claude, api)),
        interjectingLine(config),
      ].join("\n");

/** The catalogue entry `define` asks for, on top of the current one. */
export async function defineEntry(
  args: string,
  current: Claude | undefined,
  defaultEnvironment: string | undefined,
  api: ClaudeApi,
): Promise<ClaudeEntry> {
  const words = tokens(args).slice(1);
  const option = (key: string) =>
    words.find((word) => word.startsWith(`${key}=`))?.slice(key.length + 1);
  const wanted = option("env") ?? words.find((word) => /^env_\w+$/u.test(word));
  const repo =
    words.find((word) => /^[\w.-]+\/[\w.-]+$/u.test(word)) ?? current?.repo;
  if (repo === undefined)
    throw new CommandError(
      "Which repo? `@claude define <name> owner/repo read-only`",
    );
  const environment =
    wanted === undefined
      ? (current?.environment ?? defaultEnvironment)
      : await api.resolve(wanted);
  const model = option("model") ?? current?.model;
  const ref = option("ref") ?? current?.ref;
  // role="" clears it.
  const role = option("role") ?? current?.role;
  return claudeSchema.parse({
    repo,
    ...(environment === undefined ? {} : { environment }),
    access: words.find(isAccess) ?? current?.access ?? "read-only",
    ...(ref === undefined || ref === "main" ? {} : { ref }),
    ...(model === undefined ? {} : { model }),
    ...(role === undefined || role.trim() === "" ? {} : { role }),
  });
}

/** The group's entry in the file, kept when it has no Claudes left so its people are remembered. */
const entryOf = (file: GroupsFile, chat: string) => file.groups?.[chat];

const help = async (
  chat: string,
  group: Group | undefined,
  deps: CommandDeps,
  reply: (text: string) => Promise<void>,
) => {
  const { config } = deps.groups;
  const names = [...config.claudes.keys()];
  const environments = (await deps.api.environments().catch(() => []))
    .map((entry) => entry.name)
    .filter((name) => name !== "");
  await reply(
    [
      group === undefined
        ? `No Claudes here yet, so I'm ignoring this chat.\n\n${catalogue(config, deps.api)}`
        : describe(group, config, deps.people, deps.api, deps.state.state),
      "",
      `Ask a Claude by name, like @${group?.claudes[0] ?? names[0] ?? "podstow"} what should we build next?`,
      "",
      "Copy one of the next messages, edit it, and send it. Only your number can run them, within 10 minutes of typing.",
      "To let someone ask, type @ and pick them from the list, or put their number, like +447700900123.",
      ...(environments.length > 0
        ? [`Your environments: ${environments.join(", ")}`]
        : []),
    ].join("\n"),
  );
  const unused = names.find(
    (name) => !(group?.claudes.includes(name) ?? false),
  );
  const templates = [
    `@claude add ${unused ?? "podstow"}`,
    "@claude define critic owner/repo read-only",
    "@claude allow @",
    "@claude revoke @",
    `@claude interject ${group?.claudes[0] ?? "podstow"} on`,
    `@claude set interjecting ${config.interjecting === "all" ? "read-only" : "all"}`,
    `@claude attach ${group?.claudes[0] ?? "podstow"} <session link>`,
    `@claude update ${group?.claudes[0] ?? "podstow"}`,
    `@claude fresh ${group?.claudes[0] ?? "podstow"}`,
    "@claude who",
    "@claude stop",
  ];
  for (const template of templates) await deps.bridge.send(chat, template);
};

/**
 * Only what is said once a Claude is set to interject starts a delivery. Setting
 * it again keeps the first time, so nothing waiting is skipped.
 */
function interjectFrom(deps: CommandDeps, chat: string, names: string[]): void {
  for (const name of names)
    deps.state.state.interjecting[threadKey(chat, name)] ??= deps.now();
  deps.state.save();
}

/** Forget when these Claudes started interjecting here. */
function stopInterjecting(
  deps: CommandDeps,
  chat: string,
  names: string[],
): void {
  const gone = new Set(names.map((name) => threadKey(chat, name)));
  deps.state.state.interjecting = Object.fromEntries(
    Object.entries(deps.state.state.interjecting).filter(
      ([key]) => !gone.has(key),
    ),
  );
  deps.state.save();
}

/**
 * Stop every read-write Claude interjecting, in every chat, when only
 * read-only Claudes may. Returns the names it stopped.
 */
function keepToReadOnly(
  deps: CommandDeps,
  mutate: (file: GroupsFile) => GroupsFile,
): string[] {
  let stopped: { chat: string; claude: string }[] = [];
  deps.groups.update((file) => {
    const kept = withoutReadWriteInterjecting(mutate(file));
    stopped = kept.stopped;
    return kept.file;
  });
  const byChat = new Map<string, string[]>();
  for (const { chat, claude } of stopped)
    byChat.set(chat, [...(byChat.get(chat) ?? []), claude]);
  for (const [chat, names] of byChat) stopInterjecting(deps, chat, names);
  return [...new Set(stopped.map(({ claude }) => claude))];
}

/** Every Claude set to interject, by threadKey, in every chat. */
const interjectingNow = (config: Config): Set<string> =>
  new Set(
    [...config.groups.values()].flatMap((group) =>
      group.interjecting.map((name) => threadKey(group.jid, name)),
    ),
  );

/** What an owner is told of a session they attach, or let someone ask. */
const REACH = "everything that session can, its connectors included";

/**
 * Have a Claude use a session its owner started, in this chat (#23). It is
 * read from its latest event, so nothing it wrote before reaches the chat.
 */
async function attach(
  args: string,
  chat: string,
  group: Group | undefined,
  deps: CommandDeps,
): Promise<string> {
  const id = tokens(args).map(sessionNamed).find(Boolean);
  const [name] = namesIn(args);
  if (name === undefined)
    throw new CommandError(
      "Which Claude? `@claude attach podstow <session link>`",
    );
  if (id === undefined)
    throw new CommandError(
      `Which session? \`@claude attach ${name} <session link>\``,
    );
  const claude = deps.groups.config.claudes.get(name);
  if (
    group === undefined ||
    claude === undefined ||
    !group.claudes.includes(name)
  )
    throw new CommandError(
      `@${name} isn't here. Add it first: \`@claude add ${name}\``,
    );
  if (claude.access !== "read-write")
    throw new CommandError(
      `@${name} is read-only, and I can't hold a session you started to that. Attach it to a read-write Claude.`,
    );
  // A session that has heard one chat never goes to another, and one session
  // is one Claude. One attached elsewhere and let go of before anything was
  // delivered to it has heard nothing.
  const refuseUsed = () => {
    const { sessions, threads } = deps.state.state;
    if (Object.values(threads).some((thread) => thread.session === id))
      throw new CommandError(
        "that session is already in use by a Claude, here or elsewhere.",
      );
    const known = sessions[id];
    if (
      known !== undefined &&
      known.chat !== chat &&
      !(known.attached && known.deliveries.length === 0)
    )
      throw new CommandError(
        "that session has heard another chat, so it can't be used in this one.",
      );
  };
  refuseUsed();
  let status: string;
  try {
    ({ status } = await deps.api.record(id));
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 403)
    )
      throw new CommandError(
        "I can't open that session. It has to be a cloud session on the Claude account I use.",
      );
    throw error;
  }
  if (status === "archived" || status === "failed")
    throw new CommandError(
      `that session ${status === "failed" ? "failed" : "is archived"}.`,
    );
  const cursor = await deps.api.latest(id);
  refuseUsed();
  const { state } = deps.state;
  const before = state.sessions[id];
  // Its answer would be posted under this Claude's name.
  if (before !== undefined && before.claude !== name && busy(before))
    throw new CommandError(
      `that session is still answering @${before.claude}. Try again once it has.`,
    );
  // One let go of in this chat with a turn still open is read on from there,
  // and so is one a delivery is still going into.
  const open =
    before?.claude === name && (before.waiting || busy(before))
      ? before
      : undefined;
  const session: SessionState = {
    chat,
    claude: name,
    cursor: open === undefined ? cursor : open.cursor,
    // A new one is read once something is delivered to it.
    waiting: open !== undefined,
    nudged: false,
    // Kept once answered too: they show that it has heard this chat.
    deliveries: before?.deliveries ?? [],
    link: open?.link ?? null,
    tags: false,
    attached: true,
    idle: 0,
    readAt: 0,
    posted: open?.posted ?? false,
    catchUp: false,
    held: open?.held ?? null,
    wentOut: open?.wentOut ?? false,
  };
  // Changed in place: a read or a delivery under way holds the same object.
  state.sessions[id] =
    before === undefined ? session : Object.assign(before, session);
  const key = threadKey(chat, name);
  state.threads[key] = {
    session: id,
    // Kept, so an interjecting Claude is not given again what it has heard.
    // The first delivery briefs the session with the last messages anyway.
    heard: state.threads[key]?.heard ?? 0,
    heardIds: state.threads[key]?.heardIds ?? null,
    version: "",
    carry: null,
  };
  deps.state.save();
  const { config } = deps.groups;
  const askers = [
    ...new Set(
      [...config.owners, ...membersOf(group, name)].map((user) =>
        deps.people.nameOf(user),
      ),
    ),
  ];
  return `@${name} now uses that session in this chat, starting with the next message to it.\n\nEveryone who may ask @${name} here can reach ${REACH}: ${askers.join(", ")}.\n\n\`@claude fresh ${name}\` lets go of it.`;
}

/** A group chat's JID ends @g.us; anything else is a one-to-one chat. */
export const isGroupChat = (chat: string): boolean => chat.endsWith("@g.us");
export const DIRECT_LABEL = "direct chat";

/**
 * Run a command, then tell each Claude it turned interjecting on or off for,
 * in a chat the Claude is still in, at once (who-can-use-it.md). One it took
 * out of a chat hears nothing more from there.
 */
export async function runCommand(
  message: Incoming,
  command: Command,
  deps: CommandDeps,
): Promise<void> {
  const before = interjectingNow(deps.groups.config);
  try {
    await runOne(message, command, deps);
  } finally {
    // A change that stuck is told even when its reply could not be sent.
    const { config } = deps.groups;
    const after = interjectingNow(config);
    for (const group of config.groups.values())
      for (const name of group.claudes) {
        const key = threadKey(group.jid, name);
        if (before.has(key) !== after.has(key))
          deps.tell(group.jid, name, after.has(key));
      }
  }
}

async function runOne(
  message: Incoming,
  command: Command,
  deps: CommandDeps,
): Promise<void> {
  const { chat } = message;
  const group = deps.groups.config.groups.get(chat);
  const quote: Quote = {
    id: message.messageId,
    sender: message.sender,
    content: message.content,
  };
  const reply = (text: string) => deps.bridge.send(chat, text, quote);
  log.info("command", {
    verb: command.verb,
    group: group?.label ?? "not set up",
  });
  await deps.api.environments().catch((error: unknown) => {
    log.warn("environments-failed", errorFields(error));
  });
  try {
    switch (command.verb) {
      case "help":
        await help(chat, group, deps, reply);
        return;
      case "who":
        await reply(
          group === undefined
            ? catalogue(deps.groups.config, deps.api)
            : describe(
                group,
                deps.groups.config,
                deps.people,
                deps.api,
                deps.state.state,
              ),
        );
        return;
      case "define": {
        const first = tokens(command.args)[0]?.replace(/^@/u, "").toLowerCase();
        const name = first !== undefined && isName(first) ? first : undefined;
        if (name === undefined)
          throw new CommandError(
            "Name it first: `@claude define critic owner/repo read-only`",
          );
        const current = deps.groups.config.claudes.get(name);
        const entry = await defineEntry(
          command.args,
          current,
          deps.groups.config.defaultEnvironment,
          deps.api,
        );
        const stopped = keepToReadOnly(deps, (file) => ({
          ...file,
          claudes: { ...file.claudes, [name]: entry },
        }));
        const defined = deps.groups.config.claudes.get(name);
        if (defined === undefined)
          throw new CommandError("the definition did not stick");
        // Running conversations keep the version they started on, until
        // an owner updates them in their chat (cloud-sessions.md).
        await reply(
          current === undefined
            ? `Defined.\n${line(defined, deps.api)}\n\nAdd it to a group with \`@claude add ${name}\` there.`
            : `Updated.\n${line(defined, deps.api)}\n\nChats already talking to @${name} keep the old version until \`@claude update ${name}\` there.${stopped.includes(name) ? `\n\n@${name} stopped interjecting, since only read-only Claudes may.` : ""}`,
        );
        return;
      }
      case "undefine": {
        const names = namesIn(command.args);
        const unknown = names.filter(
          (name) => !deps.groups.config.claudes.has(name),
        );
        if (names.length === 0 || unknown.length > 0)
          throw new CommandError(
            `${names.length === 0 ? "Which Claude?" : `No Claude called ${unknown.join(", ")}.`} ${catalogue(deps.groups.config, deps.api)}`,
          );
        // A Claude still in a chat is removed there first, so nobody loses
        // one in a chat they cannot see.
        const file = deps.groups.read();
        for (const name of names) {
          const chats = Object.values(file.groups ?? {})
            .filter((entry) => Object.hasOwn(entry.claudes, name))
            .map((entry) => entry.label ?? "a chat");
          if (chats.length > 0) {
            await reply(
              `@${name} is still in ${chats.join(", ")}. Remove it there first: \`@claude remove ${name}\``,
            );
            return;
          }
        }
        const config = deps.groups.update((current) => ({
          ...current,
          claudes: Object.fromEntries(
            Object.entries(current.claudes ?? {}).filter(
              ([name]) => !names.includes(name),
            ),
          ),
        }));
        // A Claude defined again under the same name starts afresh.
        deps.state.state.threads = Object.fromEntries(
          Object.entries(deps.state.state.threads).filter(
            ([key]) => !names.some((name) => key.endsWith(` ${name}`)),
          ),
        );
        deps.state.save();
        await reply(
          `Undefined ${names.map((name) => `@${name}`).join(" and ")}, and forgot ${names.length === 1 ? "its" : "their"} conversations.\n\n${catalogue(config, deps.api)}`,
        );
        return;
      }
      case "add": {
        const names = namesIn(command.args, [INTERJECTING]);
        const interjecting = tokens(command.args).some(
          (word) => word.toLowerCase() === INTERJECTING,
        );
        const unknown = names.filter(
          (name) => !deps.groups.config.claudes.has(name),
        );
        if (names.length === 0 || unknown.length > 0)
          throw new CommandError(
            `${names.length === 0 ? "Which Claude?" : `No Claude called ${unknown.join(", ")}.`} ${catalogue(deps.groups.config, deps.api)}`,
          );
        // Interjecting is never turned on for several Claudes at once (who-can-use-it.md).
        if (interjecting && names.length > 1)
          throw new CommandError(
            `Set one Claude at a time to interject: \`@claude add ${names[0] ?? ""} interjecting\``,
          );
        const refused = interjecting
          ? mayNotInterject(deps.groups.config, names[0] ?? "")
          : undefined;
        if (refused !== undefined) throw new CommandError(refused);
        // A one-to-one chat's name is a person's, so it is never a label (logging.md).
        const label = isGroupChat(chat)
          ? (deps.store.chatName(chat) ?? group?.label ?? chat)
          : DIRECT_LABEL;
        // A Claude added to a chat starts with only the owners able to ask it.
        const config = deps.groups.update((file) => {
          const entry = entryOf(file, chat);
          const claudes = { ...entry?.claudes };
          for (const name of names) {
            const askers = claudes[name] ?? { members: [] };
            claudes[name] = interjecting ? { ...askers, interjecting } : askers;
          }
          return {
            ...file,
            groups: { ...file.groups, [chat]: { ...entry, label, claudes } },
          };
        });
        const updated = config.groups.get(chat);
        if (updated === undefined)
          throw new CommandError("the change did not stick");
        if (interjecting) interjectFrom(deps, chat, names);
        await reply(
          `${describe(updated, config, deps.people, deps.api, deps.state.state)}\n\nOnly owners can ask ${names.map((name) => `@${name}`).join(" and ")} until you allow someone: \`@claude allow @Name ${names[0] ?? ""}\``,
        );
        return;
      }
      case "remove": {
        const names = namesIn(command.args);
        if (group === undefined || names.length === 0) {
          await reply(
            group === undefined
              ? "No Claudes here."
              : "Which Claude? `@claude remove critic`",
          );
          return;
        }
        // Who could ask a removed Claude goes with it.
        const config = deps.groups.update((file) => {
          const entry = entryOf(file, chat);
          return entry === undefined
            ? file
            : {
                ...file,
                groups: {
                  ...file.groups,
                  [chat]: {
                    ...entry,
                    claudes: Object.fromEntries(
                      Object.entries(entry.claudes).filter(
                        ([name]) => !names.includes(name),
                      ),
                    ),
                  },
                },
              };
        });
        stopInterjecting(deps, chat, names);
        await deps.drop(chat, names);
        const updated = config.groups.get(chat);
        await reply(
          updated === undefined
            ? "No Claudes left here, so I'll ignore this chat."
            : describe(
                updated,
                config,
                deps.people,
                deps.api,
                deps.state.state,
              ),
        );
        return;
      }
      case "attach":
        await reply(await attach(command.args, chat, group, deps));
        return;
      case "fresh":
      case "update": {
        const names = namesIn(command.args).filter(
          (name) => group?.claudes.includes(name) ?? false,
        );
        if (names.length === 0) {
          await reply(
            `Which Claude here? \`@claude ${command.verb} brainstorm\``,
          );
          return;
        }
        // A new session would have none of the attached one's connectors.
        const attached = names.find((name) =>
          attachedTo(deps.state.state, chat, name),
        );
        if (command.verb === "update" && attached !== undefined)
          throw new CommandError(
            `@${attached} uses a session an owner attached, which has no version to update. \`@claude fresh ${attached}\` lets go of it.`,
          );
        // fresh forgets the conversation; update carries it into a session
        // on the current definition and repo.
        for (const name of names) {
          const thread = deps.state.state.threads[threadKey(chat, name)];
          if (thread === undefined) continue;
          thread.carry =
            command.verb === "update" ? (thread.session ?? thread.carry) : null;
          thread.session = null;
        }
        deps.state.save();
        // What update leaves held goes out at the next poll (relay.ts).
        if (command.verb === "fresh") await deps.drop(chat, names);
        const who = names.map((name) => `@${name}`).join(" and ");
        await reply(
          command.verb === "fresh"
            ? `Next time, ${who} starts afresh, with only the last messages here.`
            : `Next time, ${who} starts on its current version and repo, with its whole conversation here carried over.`,
        );
        return;
      }
      case "interject": {
        const names = namesIn(command.args, ["on", "off"]);
        const words = tokens(command.args).map((word) => word.toLowerCase());
        const on = words.includes("on");
        const off = words.includes("off");
        const name = names[0];
        if (name === undefined)
          throw new CommandError(
            "Which Claude? `@claude interject brainstorm on`",
          );
        if (!(group?.claudes.includes(name) ?? false))
          throw new CommandError(
            `@${name} isn't here. Add it first: \`@claude add ${name} interjecting\``,
          );
        if (on === off)
          throw new CommandError(`On or off? \`@claude interject ${name} on\``);
        const refused = on
          ? mayNotInterject(deps.groups.config, name)
          : undefined;
        if (refused !== undefined) throw new CommandError(refused);
        deps.groups.update((file) => {
          const entry = entryOf(file, chat);
          const askers = entry?.claudes[name];
          if (entry === undefined || askers === undefined) return file;
          const rest = withoutInterjecting(askers);
          return {
            ...file,
            groups: {
              ...file.groups,
              [chat]: {
                ...entry,
                claudes: {
                  ...entry.claudes,
                  [name]: on ? { ...rest, interjecting: true } : rest,
                },
              },
            },
          };
        });
        if (on) interjectFrom(deps, chat, [name]);
        else stopInterjecting(deps, chat, [name]);
        await reply(
          on
            ? `@${name} interjects here now: it chips in when it has something to add.`
            : `@${name} answers only when asked here now.`,
        );
        return;
      }
      case "set": {
        const [setting, value] = tokens(command.args).map((word) =>
          word.toLowerCase(),
        );
        if (
          setting !== INTERJECTING ||
          value === undefined ||
          !isInterjecting(value)
        )
          throw new CommandError(
            "Which? `@claude set interjecting read-only` or `@claude set interjecting all`",
          );
        // Setting it back to all turns nothing back on: any read-write
        // Claude a file set by hand left on is stopped before it is lifted.
        const stopped = keepToReadOnly(deps, (file) =>
          value === "read-only" ? { ...file, interjecting: value } : file,
        );
        if (value === "all")
          deps.groups.update((file) => {
            const rest = { ...file };
            delete rest.interjecting;
            return rest;
          });
        await reply(
          value === "all"
            ? "Any Claude may interject now. None was turned back on: `@claude interject <name> on` in a chat."
            : `Only read-only Claudes may interject now.${stopped.length > 0 ? ` ${stopped.map((name) => `@${name}`).join(" and ")} stopped interjecting.` : ""}`,
        );
        return;
      }
      case "stop":
        if (deps.groups.read().groups?.[chat] === undefined) {
          await reply("I'm not set up in this group.");
          return;
        }
        deps.groups.update((file) => withoutGroup(file, chat));
        stopInterjecting(deps, chat, group?.claudes ?? []);
        await deps.drop(chat, group?.claudes ?? []);
        await reply(
          "Stopped, and forgot who could ask here. I'll ignore this group until a Claude is added again.",
        );
        return;
      case "allow":
      case "revoke": {
        if (group === undefined) {
          await reply("Add a Claude first: `@claude add <name>`");
          return;
        }
        const words = tokens(command.args).map((word) => word.toLowerCase());
        const everyone = words.includes("everyone");
        const people = peopleIn(message, command.args, deps.people);
        const named = namesIn(command.args).filter((name) =>
          group.claudes.includes(name),
        );
        // Allowing needs a Claude named, unless there is only one here.
        // Revoking with none named takes the person off every Claude here.
        const claudes =
          named.length > 0
            ? named
            : command.verb === "revoke" || group.claudes.length === 1
              ? group.claudes
              : [];
        if (claudes.length === 0) {
          await reply(
            `Which Claude? \`@claude allow @Name ${group.claudes[0] ?? ""}\`. Allowing someone for one Claude does not let them ask the others.`,
          );
          return;
        }
        if (!everyone && people.length === 0) {
          await reply(
            `Who? Mention them, or say everyone: \`@claude ${command.verb} @Name ${claudes[0] ?? ""}\``,
          );
          return;
        }
        const readWrite = claudes.filter(
          (name) =>
            deps.groups.config.claudes.get(name)?.access === "read-write",
        );
        if (everyone && command.verb === "allow" && readWrite.length > 0)
          throw new CommandError(
            `everyone is only for read-only Claudes. ${readWrite.map((name) => `@${name}`).join(" and ")} can change a repo, so allow people by name.`,
          );
        const config = deps.groups.update((file) => {
          const entry = entryOf(file, chat);
          if (entry === undefined) return file;
          const next = { ...entry.claudes };
          for (const name of claudes) {
            const askers = next[name] ?? { members: [] };
            const members =
              command.verb === "allow"
                ? [...new Set([...askers.members, ...people])]
                : askers.members.filter(
                    (member) =>
                      !people.some((person) =>
                        deps.people.sameUser(member, person),
                      ),
                  );
            const open = everyone
              ? command.verb === "allow"
              : askers.everyone === true;
            next[name] = {
              members,
              ...(open ? { everyone: true } : {}),
              ...(askers.interjecting === true ? { interjecting: true } : {}),
            };
          }
          return {
            ...file,
            groups: { ...file.groups, [chat]: { ...entry, claudes: next } },
          };
        });
        const updated = config.groups.get(chat);
        const reaching =
          command.verb === "allow"
            ? claudes.filter((name) => attachedTo(deps.state.state, chat, name))
            : [];
        const warning = reaching
          .map(
            (name) =>
              `\n\n@${name} uses an attached session, so whoever may ask it can reach ${REACH}.`,
          )
          .join("");
        await reply(
          updated === undefined
            ? "Done."
            : `${describe(
                updated,
                config,
                deps.people,
                deps.api,
                deps.state.state,
              )}${warning}`,
        );
        return;
      }
    }
  } catch (error) {
    log.warn("command-failed", { verb: command.verb, ...errorFields(error) });
    await reply(
      error instanceof CommandError
        ? `Couldn't do that: ${error.why.replace(/^groups\.json: /u, "")}`
        : "Couldn't do that: something went wrong on my side.",
    );
  }
}
