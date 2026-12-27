// A Claude an owner set to interject in a chat (who-can-use-it.md). Once one
// of the people who may ask it has spoken and the chat has been quiet for
// INTERJECT_QUIET_MS, it is given what everyone said since it last heard,
// with no request, and posts only when it has something to add. Nothing its
// session does by itself starts one.
//
// Any Claude that has just posted is given what it missed the same way, once
// its turn ends, without waiting for quiet (#181).
//
// Nothing waits in memory: what is waiting is read from the bridge's store,
// after what the Claude last heard, so a restart loses no delivery. Only
// the hourly count is in memory, like MAX_PER_HOUR's.
import { allowed } from "./access.ts";
import { COMMAND } from "./commands.ts";
import { errorFields, log } from "./log.ts";
import { asksIn, busy } from "./mailbox.ts";
import { type RequestDeps, readWriteNow, unaskedTurn } from "./requests.ts";
import { type SessionState, threadKey } from "./state.ts";
import { type MessageRow, hearing, timeOf, upTo } from "./store.ts";

export interface CatchUpInput {
  /** The chat's messages after the Claude last heard, oldest first. */
  rows: MessageRow[];
  /** When each delivery nobody asked for to this Claude here in the last hour went. */
  hour: number[];
  perHour: number;
  /** Whether someone may ask this Claude here. */
  mayAsk: (sender: string) => boolean;
}

export interface DueInput extends CatchUpInput {
  now: number;
  quietMs: number;
}

const HOUR = 3_600_000;

/** When interjecting deliveries, catch-ups and held posts came for a Claude in its chat in the last hour, the older times dropped. */
function lastHour(
  interjected: Map<string, number[]>,
  key: string,
  now: number,
): number[] {
  const hour = (interjected.get(key) ?? []).filter((at) => now - at < HOUR);
  interjected.set(key, hour);
  return hour;
}

/** Whether a person who may ask the Claude spoke: nothing else starts a delivery nobody asked for. */
const started = ({ rows, mayAsk }: CatchUpInput): boolean =>
  rows.some(
    (row) => !row.isFromMe && !COMMAND.test(row.content) && mayAsk(row.sender),
  );

/** Whether a Claude whose turn posted and ended is due what it missed. */
export function catchUpDue(input: CatchUpInput): "nothing" | "capped" | "due" {
  if (!started(input)) return "nothing";
  return input.hour.length >= input.perHour ? "capped" : "due";
}

/**
 * Whether an interjecting delivery is due. Only a person who may ask the
 * Claude starts one: never a Claude's answer, a command, or its session's
 * own turn. It waits until the chat has been quiet.
 */
export function interjectDue(
  input: DueInput,
): "nothing" | "talking" | "capped" | "due" {
  if (!started(input)) return "nothing";
  const last = input.rows.at(-1);
  const latest = last === undefined ? 0 : timeOf(last.timestamp);
  if (input.now - latest < input.quietMs) return "talking";
  return input.hour.length >= input.perHour ? "capped" : "due";
}

/**
 * Whether a session's post is held (#185): someone who may ask its Claude has
 * spoken since it last heard. Each counts toward the hourly limit, and past
 * it, none is held. A session nothing may be delivered to holds none, nor
 * does one whose Claude was taken out of the chat.
 */
export function mustHold(
  id: string,
  { chat, claude, attached, deliveries }: SessionState,
  deps: Pick<
    InterjectDeps,
    "env" | "groups" | "state" | "store" | "people" | "now" | "interjected"
  >,
): boolean {
  const { config } = deps.groups;
  const key = threadKey(chat, claude);
  const thread = deps.state.state.threads[key];
  const group = config.groups.get(chat);
  if (
    deps.env.DRY_RUN ||
    thread?.session !== id ||
    group?.claudes.includes(claude) !== true ||
    (attached && !readWriteNow(claude, deps))
  )
    return false;
  const now = deps.now();
  const hour = lastHour(deps.interjected, key, now);
  // It has heard its own requests, though one that went in as an owner
  // attached the session again did not move on what it has heard.
  const asks = new Set(deliveries.flatMap(asksIn).map((ask) => ask.id));
  const due = catchUpDue({
    rows: deps.store
      .since(chat, thread, 200)
      .rows.filter((row) => !asks.has(row.id)),
    hour,
    perHour: deps.env.INTERJECT_PER_HOUR,
    mayAsk: (sender) => allowed(config, group, claude, deps.people, sender),
  });
  if (due === "due") hour.push(now);
  return due === "due";
}

export interface InterjectDeps extends RequestDeps {
  /** Interjecting deliveries, catch-ups and held posts in the last hour, by threadKey. */
  interjected: Map<string, number[]>;
  /** The threads at their hourly limit, logged once each time. */
  capped: Set<string>;
  /** How many requests to each Claude are waiting to go in or going in, by threadKey. */
  requested: Map<string, number>;
}

/**
 * Give each Claude whose turn posted and has ended what was said since it
 * last heard, once (who-can-use-it.md). While another delivery to it is open
 * or waiting, it is left until that one is over. With nothing due, or past
 * the hourly limit, what was said waits for the next delivery.
 */
export async function catchUp(deps: InterjectDeps): Promise<void> {
  if (deps.env.DRY_RUN) return;
  for (const key of Object.keys(deps.state.state.threads)) {
    // Read for each: a command may have changed them while the last one went in.
    const { config } = deps.groups;
    const { state } = deps.state;
    const thread = state.threads[key];
    const session =
      thread?.session == null ? undefined : state.sessions[thread.session];
    if (thread === undefined || session?.catchUp !== true) continue;
    const { chat, claude: name } = session;
    const over = () => {
      session.catchUp = false;
      deps.state.save();
    };
    const group = config.groups.get(chat);
    const claude = config.claudes.get(name);
    if (
      group === undefined ||
      claude === undefined ||
      !group.claudes.includes(name)
    ) {
      over();
      continue;
    }
    if (busy(session) || (deps.requested.get(key) ?? 0) > 0) continue;
    const now = deps.now();
    const hour = lastHour(deps.interjected, key, now);
    const { rows } = deps.store.since(chat, thread, 200);
    const due = catchUpDue({
      rows,
      hour,
      perHour: deps.env.INTERJECT_PER_HOUR,
      mayAsk: (sender) => allowed(config, group, name, deps.people, sender),
    });
    if (due !== "due") {
      if (due === "capped")
        log.info("interject-capped", {
          group: group.label,
          claude: name,
          cap: deps.env.INTERJECT_PER_HOUR,
        });
      over();
      continue;
    }
    // Counted before it goes, so one that keeps failing stops at the limit.
    hour.push(now);
    try {
      await unaskedTurn(
        chat,
        claude,
        group,
        { upTo: hearing(thread, rows), catchUp: true },
        deps,
      );
      over();
    } catch (error) {
      log.warn("interject-failed", {
        group: group.label,
        claude: name,
        ...errorFields(error),
      });
    }
  }
}

/** One look at every interjecting Claude, delivering to each one that is due. */
export async function interject(deps: InterjectDeps): Promise<void> {
  if (deps.env.DRY_RUN) return;
  const { config } = deps.groups;
  const { state } = deps.state;
  for (const group of config.groups.values()) {
    for (const name of group.interjecting) {
      const claude = config.claudes.get(name);
      if (claude === undefined) continue;
      const key = threadKey(group.jid, name);
      const thread = state.threads[key];
      const session =
        thread?.session == null ? undefined : state.sessions[thread.session];
      // What waits goes in with the next delivery, once this one is answered.
      if (session !== undefined && busy(session)) continue;
      const now = deps.now();
      const hour = lastHour(deps.interjected, key, now);
      const on = state.interjecting[key] ?? 0;
      const from =
        thread !== undefined && thread.heard >= on ? thread : upTo(on);
      const { rows } = deps.store.since(group.jid, from, 200);
      const due = interjectDue({
        rows,
        now,
        quietMs: deps.env.INTERJECT_QUIET_MS,
        hour,
        perHour: deps.env.INTERJECT_PER_HOUR,
        mayAsk: (sender) => allowed(config, group, name, deps.people, sender),
      });
      if (due === "capped" && !deps.capped.has(key)) {
        deps.capped.add(key);
        log.info("interject-capped", {
          group: group.label,
          claude: name,
          cap: deps.env.INTERJECT_PER_HOUR,
        });
      }
      if (due !== "due") continue;
      deps.capped.delete(key);
      // Counted before it goes, so one that fails is not tried every poll.
      hour.push(now);
      try {
        await unaskedTurn(
          group.jid,
          claude,
          group,
          { upTo: hearing(from, rows), catchUp: false },
          deps,
        );
      } catch (error) {
        log.warn("interject-failed", {
          group: group.label,
          claude: name,
          ...errorFields(error),
        });
      }
    }
  }
}
