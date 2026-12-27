// A Claude can answer in its session and forget the tags, and only tagged
// text is posted, so whoever asked sees nothing. When a turn that took a
// request ends with nothing from the Claude in the chat since, the Claude is
// reminded once (#182, cloud-sessions.md). The request keeps its 👀 until the
// reminder's turn ends.
//
// What is due is kept with each delivery (owed in mailbox.ts), so a restart
// neither loses a reminder nor sends it twice.
import { textOf } from "./claude-api.ts";
import type { InterjectDeps } from "./interjecting.ts";
import { HttpError, errorFields, log } from "./log.ts";
import {
  asksIn,
  deliveryOf,
  forChat,
  holding,
  labelFor,
  owed,
} from "./mailbox.ts";
import { reminder } from "./prompts.ts";
import { gone, lookAway } from "./relay.ts";
import { readWriteNow } from "./requests.ts";
import { type SessionState, threadKey } from "./state.ts";

export interface RemindDeps extends InterjectDeps {
  /** Sessions being read now: what they posted is not all noted yet (relay.ts). */
  reading: Set<string>;
}

const inChat = ({ chat, claude }: SessionState, deps: RemindDeps): boolean =>
  deps.groups.config.groups.get(chat)?.claudes.includes(claude) === true;

/**
 * A Claude taken out of the chat is reminded of nothing it was asked before,
 * even once it is added again: nobody waits on that by then.
 */
async function drop(session: SessionState, deps: RemindDeps): Promise<void> {
  const left = session.deliveries.filter((delivery) => delivery.remind);
  if (left.length === 0) return;
  const asks = left.filter(owed).flatMap(asksIn);
  for (const delivery of left) delivery.remind = false;
  await lookAway(session.chat, asks, deps);
  deps.state.save();
}

/**
 * Whether a reminder may go into this session now: one is due, no delivery to
 * it is open or waiting to go in, no post of its is held, and its Claude is
 * still in the chat.
 */
const ready = (session: SessionState, deps: RemindDeps): boolean => {
  const { chat, claude } = session;
  return (
    session.waiting &&
    session.deliveries.some(owed) &&
    session.deliveries.every((delivery) => delivery.answered) &&
    holding(session) === undefined &&
    (deps.requested.get(threadKey(chat, claude)) ?? 0) === 0 &&
    inChat(session, deps)
  );
};

/**
 * Remind each Claude of the requests its turns left with nothing in the chat,
 * all in one message. It waits while a delivery to the session is open or
 * waiting. It counts toward no hourly limit and moves nothing on, so what was
 * said goes in with the next delivery. Run in turn with deliveries.
 */
export async function remind(deps: RemindDeps): Promise<void> {
  if (deps.env.DRY_RUN) return;
  for (const [id, session] of Object.entries(deps.state.state.sessions)) {
    if (deps.reading.has(id)) continue;
    if (!inChat(session, deps)) await drop(session, deps);
    if (!ready(session, deps)) continue;
    // The relay leaves it alone until the reminder is in.
    deps.sending.add(id);
    try {
      await remindOne(id, session, deps);
    } catch (error) {
      log.warn("session-remind-failed", {
        session: id,
        claude: session.claude,
        ...errorFields(error),
      });
      // Deleted, perhaps, so nothing can remind it.
      if (error instanceof HttpError && error.status === 404) {
        await gone(id, session, deps);
        deps.state.save();
      }
    } finally {
      deps.sending.delete(id);
    }
  }
}

async function remindOne(
  id: string,
  session: SessionState,
  deps: RemindDeps,
): Promise<void> {
  const { chat, claude } = session;
  // Something it tagged since it was last read may be the answer: the next
  // read posts it first.
  const { events } = await deps.api.eventsAfter(id, session.cursor);
  if (
    events.some(
      (event) =>
        event.type === "assistant" && forChat(textOf(event)).posts.length > 0,
    )
  ) {
    session.readAt = 0;
    return;
  }
  // A request may have come, or a command taken the Claude out, meanwhile.
  if (!ready(session, deps)) return;
  const due = session.deliveries.filter(owed);
  const asks = due.flatMap(asksIn);
  // Before it goes, so no request is reminded about twice: a send that fails
  // may have arrived all the same.
  for (const delivery of due) delivery.remind = false;
  // An attached session is given nothing while its Claude is read-only (#23).
  if (session.attached && !readWriteNow(claude, deps)) {
    await lookAway(chat, asks, deps);
    deps.state.save();
    return;
  }
  const text = reminder(
    asks.map((ask) => labelFor(deps.state.state, chat, ask)),
  );
  const delivery = deliveryOf(text, null, deps.now(), { reminds: asks });
  session.deliveries.push(delivery);
  // Read at once, and the gaps start again.
  Object.assign(session, { nudged: false, idle: 0, readAt: 0 });
  deps.state.save();
  try {
    const sent = await deps.cli.run(() => deps.cloud.send(id, text));
    if (sent === "gone") {
      log.info("session-gone", { session: id, claude });
      await gone(id, session, deps);
      deps.state.save();
    } else
      log.info("session-reminded", {
        session: id,
        claude,
        requests: asks.length,
      });
  } catch (error) {
    delivery.answered = true;
    await lookAway(chat, asks, deps);
    deps.state.save();
    throw error;
  }
}
