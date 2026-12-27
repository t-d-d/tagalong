// Reading a Claude's session and posting what it tags for its chat
// (cloud-sessions.md). Every session is read the same way, with no time
// limit: every POLL_MS while it reports running, otherwise less often the
// longer nothing happens, until it ends or, once replaced, until none of its
// deliveries' turns is open. Only text inside <whatsapp> tags is posted, from
// any message the Claude writes, whatever started its turn. A result posts
// nothing: it answers the deliveries it lists.
//
// A message is held while someone who may ask the Claude has said something
// it has not heard, until it has been told and has answered (#185). Only the
// poll sends a held post, so it goes once; anything else that wants it sent
// marks it to go out.
import type { Aws } from "./aws.ts";
import type { Bridge, Quote } from "./bridge.ts";
import { type ClaudeApi, type Payload, textOf } from "./claude-api.ts";
import { sessionLink, toWhatsApp } from "./format.ts";
import type { GroupsStore } from "./groups.ts";
import { HttpError, errorFields, log } from "./log.ts";
import {
  type Post,
  aboutHeld,
  answering,
  asksIn,
  busy,
  close,
  forChat,
  heard,
  holding,
  messageFor,
  spoke,
  unread,
  waitedOn,
} from "./mailbox.ts";
import { sendUploads } from "./outgoing.ts";
import { answerText } from "./prompts.ts";
import { remember } from "./replies.ts";
import {
  type Delivery,
  type Held,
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
  /** How long a post is held before it goes out as written. */
  holdMs: number;
  /** Whether a post from this session is held now, counted if it is (interjecting.ts). */
  mustHold: (id: string, session: SessionState) => boolean;
  /** Where a session's uploads are, and where the bridge sends files from; none without a bucket. */
  files?: { aws: Aws; bucket: string; outboxDir: string };
}

/** The ask an answer to these deliveries replies to: the latest they carry. */
const latestAsk = (deliveries: Delivery[]): Quote | undefined =>
  deliveries.flatMap(asksIn).at(-1);

/** The requests what is held answers. */
const asksHeld = (held: Held | null): Quote[] =>
  held?.posts.flatMap(({ asks }) => asks) ?? [];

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
  const { events, cursors, cursor } = await deps.api.eventsAfter(
    id,
    session.cursor,
  );
  for (const [index, event] of events.entries()) {
    // Moved on one at a time: a held post is saved as it is kept or sent, and
    // a restart then must still read what comes after.
    session.cursor = cursors[index] ?? session.cursor;
    const text = textOf(event);
    if (event.type === "user" && event.uuid !== undefined && text !== "")
      heard(session, event.uuid, text);
    // What the session does after a delivery's user event shows its turn
    // began, unless a result then shows it was another's turn (end).
    if (event.type === "assistant" || event.type === "result")
      for (const delivery of session.deliveries)
        if (delivery.uuid !== null) delivery.started = true;
    if (event.type === "assistant" && text !== "")
      await postTagged(id, session, text, events.slice(index + 1), deps);
    if (event.type === "result") {
      await end(id, session, event, deps);
      turnOver(session);
    }
  }
  session.cursor = cursor;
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
  const later = unread(session, answers);
  for (const delivery of later)
    if (!delivery.answered && delivery.uuid !== null) delivery.started = false;
  const about = aboutHeld(session);
  // What it posted or reacted to before it read of the held post was not in
  // answer to that.
  if (session.held !== null && about !== undefined && later.includes(about))
    Object.assign(session.held, { replaced: false, reacted: [] });
  const failed =
    event.is_error === true ||
    (event.subtype !== undefined && event.subtype !== "success");
  // A failed turn is told, not reminded about.
  if (failed) for (const delivery of answers) delivery.remind = false;
  if (about !== undefined && answers.includes(about))
    await settle(id, session, failed, deps);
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
  // A held post goes out at once now, or was replaced.
  const replaced = session.held?.replaced === true ? session.held : null;
  const held = holding(session);
  if (held === undefined) session.held = null;
  else held.out = true;
  const answered = new Set(
    held?.posts.flatMap(({ asks }) => asks.map((ask) => ask.id)),
  );
  // One whose answer was held gets that, not a notice that there was none.
  const told = left.filter(
    (delivery) =>
      !delivery.interjecting &&
      !asksIn(delivery).every((ask) => answered.has(ask.id)),
  );
  if (told.length > 0)
    await notice(
      id,
      session,
      `⚠️ The session ${what} without a reply.`,
      told,
      deps,
    );
  await lookAway(
    session.chat,
    [...left.flatMap(asksIn), ...asksHeld(replaced)],
    deps,
  );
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
  if (ended) {
    turnOver(session);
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
    const about = aboutHeld(session);
    if (about !== undefined && over.includes(about))
      await settle(id, session, false, deps);
    // A turn that ended with no result.
    turnOver(session);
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
 * session, still waits on or is due a reminder of, and whose answer is not
 * held, once all its Claudes have their deliveries.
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
        [
          ...session.deliveries.filter(waitedOn).flatMap(asksIn),
          ...(holding(session)?.posts.flatMap(({ asks }) => asks) ?? []),
        ].some(({ id }) => id === ask.id),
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

/** Whether the Claude had read this delivery, still open, by the time it wrote what comes before `later`. */
function hadRead(
  session: SessionState,
  delivery: Delivery | undefined,
  later: Payload[],
): boolean {
  if (delivery === undefined || delivery.answered || delivery.uuid === null)
    return false;
  // A result already read can show it was still in an earlier turn.
  const next = later.find((event) => event.type === "result");
  const answers = answering(session, next?.user_message_uuids ?? []) ?? [];
  return !unread(session, answers).includes(delivery);
}

/** Whether a post must be held. If the chat cannot be read, it goes out rather than being lost. */
function unheard(id: string, session: SessionState, deps: RelayDeps): boolean {
  try {
    return deps.mustHold(id, session);
  } catch (error) {
    log.warn("hold-failed", {
      session: id,
      claude: session.claude,
      ...errorFields(error),
    });
    return false;
  }
}

/** Hold this message, if it must wait for the Claude to hear what was said (#185). */
function hold(
  id: string,
  session: SessionState,
  post: Post,
  later: Payload[],
  deps: RelayDeps,
): boolean {
  if (toWhatsApp(post.text) === "") return false;
  const { held } = session;
  if (held !== null && !hadRead(session, aboutHeld(session), later)) {
    // What seemed to replace it was written before the Claude read of it.
    if (held.replaced) Object.assign(held, { replaced: false, reacted: [] });
  } else {
    // An answer to a delivery about a held post is never held itself.
    const answers = session.deliveries.some(
      (delivery) => delivery.holds && hadRead(session, delivery, later),
    );
    if (answers || !unheard(id, session, deps)) return false;
    session.held = {
      posts: [],
      at: deps.now(),
      told: false,
      replaced: false,
      reacted: [],
      out: false,
    };
  }
  const line = targetOf(session, post, deps);
  // A reply to a request answers that one, asked in this session or in one it
  // carries on from, while that delivery is kept. Anything else answers what
  // the Claude is working on.
  const asked = Object.values(deps.state.state.sessions)
    .filter(
      ({ chat, claude }) => chat === session.chat && claude === session.claude,
    )
    .flatMap(({ deliveries }) => deliveries)
    .flatMap(asksIn)
    .find((ask) => ask.id === line?.id);
  const had = session.deliveries.filter((delivery) => delivery.uuid !== null);
  session.held?.posts.push({
    reply: post.reply,
    text: post.text,
    asks: asked === undefined ? had.filter(waitedOn).flatMap(asksIn) : [asked],
    had: had.flatMap(({ remind, uuid }) =>
      remind && uuid !== null ? [uuid] : [],
    ),
  });
  deps.state.save();
  log.info("post-held", { session: id, chars: post.text.length });
  return true;
}

/**
 * The turn that read of the held post is over. If the Claude posted something
 * else, that took its place. If it posted nothing, an answer to a request it
 * did not react to goes out as written, and anything else is dropped. All of
 * it goes out if the turn failed, or the delivery was never seen to arrive.
 */
async function settle(
  id: string,
  session: SessionState,
  failed: boolean,
  deps: RelayDeps,
): Promise<void> {
  const { held } = session;
  if (held === null) return;
  if (held.replaced) {
    session.held = null;
    // Their own turns may be over already, so nothing else takes the 👀 off.
    await lookAway(session.chat, asksHeld(held), deps);
    return;
  }
  if (!failed && aboutHeld(session)?.uuid !== null) {
    const kept = held.posts.filter(({ asks }) =>
      asks.some((ask) => !held.reacted.includes(ask.id)),
    );
    const dropped = held.posts.length - kept.length;
    if (dropped > 0)
      log.info("post-held-dropped", { session: id, posts: dropped });
    held.posts = kept;
  }
  await sendHeld(id, session, held, deps);
}

/** Send what is held as it was written, in order, then the files uploaded with it. */
async function sendHeld(
  id: string,
  session: SessionState,
  held: Held,
  deps: RelayDeps,
): Promise<void> {
  // So no delivery that says it was not sent goes in meanwhile (holding.ts).
  held.out = true;
  // Told that it was not sent, the Claude would send it again.
  if (aboutHeld(session)?.answered === false && held.posts.length > 0)
    session.wentOut = true;
  const asks = held.posts.flatMap((post) => post.asks);
  let sent = 0;
  // One dropped by a command meanwhile is no longer the session's.
  for (
    let post = held.posts[0];
    post !== undefined && session.held === held;
    post = held.posts[0]
  ) {
    try {
      const { reply, text, had } = post;
      await say(id, session, { kind: "message", reply, text }, asks, deps, had);
      sent += 1;
    } catch (error) {
      log.warn("bridge-unreachable", errorFields(error));
    }
    // Each is let go of as it goes, so a restart does not send it twice.
    held.posts.shift();
    deps.state.save();
  }
  if (session.held === held) session.held = null;
  // Read at once: its turn may be over, and a catch-up due.
  session.readAt = 0;
  await lookAway(session.chat, asks, deps);
  deps.state.save();
  if (sent === 0) return;
  log.info("post-held-sent", { session: id, posts: sent });
  await uploads(session, deps);
}

/** Send what the session uploaded with its link since its last message was posted. */
async function uploads(session: SessionState, deps: RelayDeps): Promise<void> {
  if (deps.files === undefined || session.link === null) return;
  await sendUploads(session.chat, session.link, {
    ...deps.files,
    bridge: deps.bridge,
  });
}

/**
 * Post what one message from the Claude tagged for the chat, each pair in
 * turn, then the files uploaded with it. A pair the bridge refuses is lost,
 * and the rest still go, so the turn's result still answers its asks. A
 * message may be held instead, and then the files wait too.
 */
async function postTagged(
  id: string,
  session: SessionState,
  text: string,
  later: Payload[],
  deps: RelayDeps,
): Promise<void> {
  const { posts, unclosed } = forChat(text);
  if (unclosed) log.warn("session-unclosed-tag", { session: id });
  let posted = false;
  // The requests that were due a reminder until one of these reached the chat.
  const told: Quote[] = [];
  for (const each of posts) {
    try {
      const target = targetOf(session, each, deps);
      const reacting = each.kind === "reaction" && target !== undefined;
      if (!reacting && hold(id, session, each, later, deps)) continue;
      await say(id, session, each, told, deps);
      posted = true;
      const { held } = session;
      if (held !== null && hadRead(session, aboutHeld(session), later)) {
        if (reacting) held.reacted.push(target.id);
        else if (toWhatsApp(each.text) !== "") held.replaced = true;
      }
    } catch (error) {
      log.warn("bridge-unreachable", errorFields(error));
    }
  }
  await lookAway(session.chat, told, deps);
  if (posted && holding(session) === undefined) await uploads(session, deps);
}

/** The line a post replies to, while the chat knows it. */
const targetOf = (
  session: SessionState,
  post: Post,
  deps: Pick<RelayDeps, "state">,
) =>
  post.reply === undefined
    ? undefined
    : messageFor(deps.state.state, session.chat, post.reply);

/**
 * One tagged message: a reaction on the line it replies to for one emoji,
 * otherwise a message, a reply to that line while the chat knows it. Once it
 * reaches the chat, whatever fails after, no request the Claude had is due a
 * reminder: those that were go in `told`. For a held post, `had` lists the
 * requests it had by then.
 */
async function say(
  id: string,
  session: SessionState,
  post: Post,
  told: Quote[],
  deps: RelayDeps,
  had?: string[],
): Promise<void> {
  const line = targetOf(session, post, deps);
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
    told.push(...spoke(session, had));
    remember(deps.state.state, deps.store, session.chat, message, id);
  }
  log.info("session-relayed", { session: id, chars: message.length });
}

let polling = false;

/** Whether what a session has held goes out now, as written. */
function heldTooLong(
  id: string,
  session: SessionState,
  deps: RelayDeps,
): boolean {
  const held = holding(session);
  return (
    held !== undefined &&
    // One update or attach replaced hears no more of the chat.
    (held.out ||
      deps.now() - held.at >= deps.holdMs ||
      !current(id, session, deps))
  );
}

/** One pass over the sessions still read, of groups still set up. */
export async function poll(deps: RelayDeps): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    for (const [id, session] of Object.entries(deps.state.state.sessions)) {
      const group = deps.groups.config.groups.get(session.chat);
      // Sessions of a Claude no longer in the group are left alone.
      if (
        (!session.waiting && !heldTooLong(id, session, deps)) ||
        deps.sending.has(id) ||
        group === undefined ||
        (session.claude !== "" && !group.claudes.includes(session.claude))
      )
        continue;
      // A session not running waits for its next read.
      if (deps.now() < session.readAt && !heldTooLong(id, session, deps))
        continue;
      deps.reading.add(id);
      try {
        // Read first: it may have answered what it was told of a held post.
        if (session.waiting) await check(id, session, deps);
      } catch (error) {
        log.warn("session-poll-failed", { session: id, ...errorFields(error) });
      }
      try {
        const { held } = session;
        if (held !== null && heldTooLong(id, session, deps))
          await sendHeld(id, session, held, deps);
      } finally {
        deps.reading.delete(id);
      }
    }
    deps.state.save();
  } finally {
    polling = false;
  }
}
