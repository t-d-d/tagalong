// Reading a Claude's session and posting what it tags for its chat
// (cloud-sessions.md). Every session is read the same way, with no time
// limit: every POLL_MS while it reports running, otherwise less often the
// longer nothing happens, until it ends or, once replaced, until none of its
// deliveries' turns is open. Only text inside <whatsapp> tags is posted, from
// any message the Claude writes, whatever started its turn. A result posts
// nothing: it answers the deliveries it lists.
import type { Aws } from "./aws.ts";
import type { Bridge, Quote } from "./bridge.ts";
import { type ClaudeApi, type Payload, textOf } from "./claude-api.ts";
import { sessionLink, toWhatsApp } from "./format.ts";
import type { GroupsStore } from "./groups.ts";
import { HttpError, errorFields, log } from "./log.ts";
import {
  type Post,
  answering,
  asksIn,
  busy,
  close,
  forChat,
  heard,
  messageFor,
  spoke,
  waitedOn,
} from "./mailbox.ts";
import { sendUploads } from "./outgoing.ts";
import { answerText } from "./prompts.ts";
import { remember } from "./replies.ts";
import {
  type Delivery,
  type SessionState,
  type StateStore,
  eyesKey,
  threadKey,
  unsee,
} from "./state.ts";
import type { WhatsAppStore } from "./store.ts";

export interface RelayDeps {
  api: ClaudeApi;
  bridge: Bridge;
  groups: GroupsStore;
  state: StateStore;
  store: WhatsAppStore;
  now: () => number;
  /** Sessions with a message on its way in, left alone until it is. */
  sending: Set<string>;
  /** Sessions being read now, which a reminder waits for (reminding.ts). */
  reading: Set<string>;
  /** Requests, by eyesKey, still being delivered to their Claudes: their 👀 stays. */
  asking: Set<string>;
  /** Where a session's uploads are, and where the bridge sends files from; none without a bucket. */
  files?: { aws: Aws; bucket: string; outboxDir: string };
}

/** The ask an answer to these deliveries replies to: the latest they carry. */
const latestAsk = (deliveries: Delivery[]): Quote | undefined =>
  deliveries.flatMap(asksIn).at(-1);

/** How many answered deliveries a session keeps. */
const KEPT = 20;

const MINUTE = 60_000;
const GAPS = [0.5, 1, 2, 5, 10, 30].map((minutes) => minutes * MINUTE);

/** The wait before the next read of a session not running, after `idle` reads in a row that found nothing. */
export const readGap = (idle: number): number =>
  GAPS[Math.min(idle, GAPS.length - 1)] ?? 30 * MINUTE;

/** Whether this is its Claude's running session in its chat: one update or fresh replaced is not. */
const current = (
  id: string,
  session: SessionState,
  deps: Pick<RelayDeps, "state">,
): boolean =>
  deps.state.state.threads[threadKey(session.chat, session.claude)]?.session ===
  id;

/** Look at one session; post what it tagged for the chat, and end each turn that ended. */
export async function check(
  id: string,
  session: SessionState,
  deps: RelayDeps,
): Promise<void> {
  const { events, cursor } = await deps.api.eventsAfter(id, session.cursor);
  session.cursor = cursor;
  for (const event of events) {
    const text = textOf(event);
    if (event.type === "user" && event.uuid !== undefined && text !== "")
      heard(session, event.uuid, text);
    // What the session does after a delivery's user event shows its turn
    // began, unless a result then shows it was another's turn (end).
    if (event.type === "assistant" || event.type === "result")
      for (const delivery of session.deliveries)
        if (delivery.uuid !== null) delivery.started = true;
    if (event.type === "assistant" && text !== "")
      await postTagged(id, session, text, deps);
    if (event.type === "result") {
      await end(id, session, event, deps);
      turnOver(session);
    }
  }
  // A read that finds new events starts the gaps again.
  if (events.length > 0) session.idle = 0;
  await look(id, session, deps);
  // Every delivery still waiting is kept, and the latest answered ones, so
  // a late answer to one still finds it.
  const answered = session.deliveries.filter((delivery) => !waitedOn(delivery));
  const old = new Set(answered.slice(0, -KEPT));
  session.deliveries = session.deliveries.filter(
    (delivery) => !old.has(delivery),
  );
}

/** A turn that posted a message is over: the Claude may have missed something (interjecting.ts). */
function turnOver(session: SessionState): void {
  if (!session.posted) return;
  session.posted = false;
  session.catchUp = true;
}

/**
 * A result ends a turn. The deliveries it lists are answered and their 👀
 * comes off, unless a reminder is due (reminding.ts). Its text repeats the Claude's last message, so it posts
 * nothing; a failed turn that took a request gets tagalong's notice.
 */
async function end(
  id: string,
  session: SessionState,
  event: Payload,
  deps: RelayDeps,
): Promise<void> {
  const answers = answering(session, event.user_message_uuids ?? []) ?? [];
  for (const delivery of answers) close(delivery);
  // Listing some of tagalong's deliveries shows that what came before was
  // their turn, so the turn of any that went in after them has yet to begin
  // (#188). One that went in before them had its turn before theirs.
  const latest = answers.at(-1);
  if (latest !== undefined)
    for (const delivery of session.deliveries.slice(
      session.deliveries.indexOf(latest) + 1,
    ))
      if (!delivery.answered && delivery.uuid !== null)
        delivery.started = false;
  const failed =
    event.is_error === true ||
    (event.subtype !== undefined && event.subtype !== "success");
  // A failed turn is told, not reminded about.
  if (failed) for (const delivery of answers) delivery.remind = false;
  // Nobody waits on an interjecting delivery, so its failure is not told.
  const asked = answers.filter((delivery) => !delivery.interjecting);
  if (failed && asked.length > 0)
    await notice(
      id,
      session,
      `⚠️ The session stopped with an error (${event.subtype ?? "error"}).`,
      asked,
      deps,
    );
  await lookAway(session.chat, answers.flatMap(asksIn), deps);
}

type FinishDeps = Pick<RelayDeps, "bridge" | "state" | "store" | "asking">;

/** A session is over: it is read no more, and whoever still waits on it is told what became of it. */
async function finish(
  id: string,
  session: SessionState,
  what: string,
  deps: FinishDeps,
): Promise<void> {
  session.waiting = false;
  // One due a reminder is told of too: nothing can remind the Claude now.
  const left = session.deliveries.filter(waitedOn);
  for (const delivery of left)
    Object.assign(delivery, { answered: true, remind: false });
  const told = left.filter((delivery) => !delivery.interjecting);
  if (told.length > 0)
    await notice(
      id,
      session,
      `⚠️ The session ${what} without a reply.`,
      told,
      deps,
    );
  await lookAway(session.chat, left.flatMap(asksIn), deps);
}

/**
 * The CLI or the sessions API found a session gone. If someone still waits on
 * it, it is read once more, which posts what it left and tells them. One that
 * was deleted can never be read, so they are told here.
 */
export async function gone(
  id: string,
  session: SessionState,
  deps: FinishDeps & Pick<RelayDeps, "api">,
): Promise<void> {
  session.waiting = busy(session);
  if (!session.waiting) return;
  try {
    await deps.api.record(id);
  } catch (error) {
    // Any other failure may pass, so the next read looks again.
    if (!(error instanceof HttpError) || error.status !== 404) return;
    try {
      await finish(id, session, "was deleted", deps);
    } catch (failed) {
      log.warn("bridge-unreachable", errorFields(failed));
    }
  }
}

/** tagalong's own word on these deliveries, under the Claude's name, as a reply to the latest ask. */
async function notice(
  id: string,
  session: SessionState,
  text: string,
  deliveries: Delivery[],
  deps: Pick<RelayDeps, "bridge" | "state" | "store">,
): Promise<void> {
  const message = answerText(session.claude, text);
  await deps.bridge.send(session.chat, message, latestAsk(deliveries));
  remember(deps.state.state, deps.store, session.chat, message, id);
}

/**
 * A session's status after a read. One waiting for an approval is told
 * once. A turn that took a delivery and ended with no result that lists it
 * is over once the session is idle, and an archived or failed session takes
 * no more turns. Then the next read: at once while it reports running,
 * otherwise after a gap that grows while nothing happens.
 */
async function look(
  id: string,
  session: SessionState,
  deps: RelayDeps,
): Promise<void> {
  const waiting = session.deliveries.filter((delivery) => !delivery.answered);
  // Nobody waits on an interjecting delivery, so it gets no notices.
  const asked = waiting.filter((delivery) => !delivery.interjecting);
  const { status } = await deps.api.record(id);
  const ended = status === "archived" || status === "failed";
  // A turn may have ended, with its result, since the events were read:
  // the next poll reads it, before anything is closed.
  if (
    (ended || (status === "idle" && (waiting.length > 0 || session.posted))) &&
    (await deps.api.eventsAfter(id, session.cursor)).events.length > 0
  ) {
    session.readAt = 0;
    return;
  }
  if (status === "requires_action" && !session.nudged && asked.length > 0) {
    session.nudged = true;
    log.info("session-waiting-approval", { session: id });
    await deps.bridge.send(
      session.chat,
      answerText(
        session.claude,
        `waiting for an approval in the session.\n\n↗ ${sessionLink(id)}`,
      ),
      latestAsk(waiting),
    );
  }
  // A turn that ended with no result.
  if (ended || status === "idle") turnOver(session);
  if (ended) {
    await finish(
      id,
      session,
      status === "failed" ? "failed" : "was archived",
      deps,
    );
    return;
  }
  if (status === "idle") {
    // Just after a delivery the session can read idle before its turn
    // starts, so one with nothing yet after its user event, or only another
    // delivery's turn, gets until the next read. One whose user event is
    // not known by its text, or that was saved before turns were noted as
    // begun, is treated the same.
    const over = waiting.filter((delivery) => delivery.started);
    for (const delivery of waiting) delivery.started = true;
    for (const delivery of over) close(delivery);
    await lookAway(session.chat, over.flatMap(asksIn), deps);
  }
  if (!current(id, session, deps) && !busy(session)) {
    session.waiting = false;
    return;
  }
  if (status === "running") {
    session.idle = 0;
    session.readAt = 0;
    return;
  }
  session.readAt = deps.now() + readGap(session.idle);
  session.idle += 1;
}

/**
 * Take tagalong's 👀 off each of these asks that no delivery, in any
 * session, still waits on or is due a reminder of, once all its Claudes have
 * their deliveries.
 * One a Claude's reaction replaced is left.
 */
export async function lookAway(
  chat: string,
  asks: { id: string; sender: string }[],
  deps: Pick<RelayDeps, "bridge" | "state" | "asking">,
): Promise<void> {
  const { state } = deps.state;
  for (const ask of asks) {
    const key = eyesKey(chat, ask.id);
    if (!state.eyes.includes(key) || deps.asking.has(key)) continue;
    const waited = Object.values(state.sessions).some(
      (session) =>
        session.chat === chat &&
        session.deliveries.some(
          (delivery) =>
            waitedOn(delivery) &&
            asksIn(delivery).some(({ id }) => id === ask.id),
        ),
    );
    if (waited) continue;
    unsee(state, chat, ask.id);
    try {
      await deps.bridge.react(chat, ask, "");
    } catch (error) {
      log.warn("bridge-unreachable", errorFields(error));
    }
  }
}

/**
 * Post what one message from the Claude tagged for the chat, each pair in
 * turn, then the files uploaded with it. A pair the bridge refuses is lost,
 * and the rest still go, so the turn's result still answers its asks.
 */
async function postTagged(
  id: string,
  session: SessionState,
  text: string,
  deps: RelayDeps,
): Promise<void> {
  const { posts, unclosed } = forChat(text);
  if (unclosed) log.warn("session-unclosed-tag", { session: id });
  let posted = false;
  // The requests that were due a reminder until one of these reached the chat.
  const told: Quote[] = [];
  for (const each of posts) {
    try {
      await say(id, session, each, told, deps);
      posted = true;
    } catch (error) {
      log.warn("bridge-unreachable", errorFields(error));
    }
  }
  await lookAway(session.chat, told, deps);
  if (!posted || deps.files === undefined || session.link === null) return;
  // What the session uploaded with its link since its last message was posted.
  await sendUploads(session.chat, session.link, {
    ...deps.files,
    bridge: deps.bridge,
  });
}

/**
 * One tagged message: a reaction on the line it replies to for one emoji,
 * otherwise a message, a reply to that line while the chat knows it. Once it
 * reaches the chat, whatever fails after, no request the Claude had is due a
 * reminder: those that were go in `told`.
 */
async function say(
  id: string,
  session: SessionState,
  post: Post,
  told: Quote[],
  deps: RelayDeps,
): Promise<void> {
  const line =
    post.reply === undefined
      ? undefined
      : messageFor(deps.state.state, session.chat, post.reply);
  const target =
    line === undefined
      ? undefined
      : {
          ...line,
          content: deps.store.message(session.chat, line.id)?.content ?? "",
        };
  if (post.kind === "reaction" && target !== undefined) {
    await deps.bridge.react(session.chat, target, post.text);
    told.push(...spoke(session));
    // It replaces tagalong's 👀, if the message had one.
    unsee(deps.state.state, session.chat, target.id);
    log.info("session-relayed", { session: id, reaction: true });
    return;
  }
  const words = toWhatsApp(post.text);
  const message = words === "" ? "" : answerText(session.claude, words);
  if (message !== "") {
    await deps.bridge.send(session.chat, message, target);
    session.posted = true;
    told.push(...spoke(session));
    remember(deps.state.state, deps.store, session.chat, message, id);
  }
  log.info("session-relayed", { session: id, chars: message.length });
}

let polling = false;

/** One pass over the sessions still read, of groups still set up. */
export async function poll(deps: RelayDeps): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    for (const [id, session] of Object.entries(deps.state.state.sessions)) {
      const group = deps.groups.config.groups.get(session.chat);
      // Sessions of a Claude no longer in the group are left alone.
      if (
        !session.waiting ||
        deps.sending.has(id) ||
        group === undefined ||
        (session.claude !== "" && !group.claudes.includes(session.claude))
      )
        continue;
      // A session not running waits for its next read.
      if (deps.now() < session.readAt) continue;
      deps.reading.add(id);
      try {
        await check(id, session, deps);
      } catch (error) {
        log.warn("session-poll-failed", { session: id, ...errorFields(error) });
      } finally {
        deps.reading.delete(id);
      }
    }
    deps.state.save();
  } finally {
    polling = false;
  }
}
