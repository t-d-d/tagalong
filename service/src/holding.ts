// Telling a Claude that its post is held (#185, cloud-sessions.md). The relay
// holds a post while someone who may ask the Claude has said something it has
// not heard. Here the Claude is given what it missed and asked to send the
// post again, change it or drop it, and a command can drop it. The relay sends
// it, or lets go of it.
//
// What is held is kept with the session, so a restart neither loses it nor
// sends it twice.
import type { Quote } from "./bridge.ts";
import type { InterjectDeps } from "./interjecting.ts";
import { errorFields, log } from "./log.ts";
import { aboutHeld } from "./mailbox.ts";
import { WENT_OUT } from "./prompts.ts";
import { lookAway } from "./relay.ts";
import { type RequestDeps, readWriteNow, unaskedTurn } from "./requests.ts";
import { type SessionState, threadKey } from "./state.ts";
import { hearing } from "./store.ts";

/**
 * Give each Claude with a held post what it missed, once. If that cannot go
 * in, the post goes out at the next poll. Run in turn with deliveries, whether
 * or not another is open, since the post waits on it.
 */
export async function askAboutHeld(deps: InterjectDeps): Promise<void> {
  if (deps.env.DRY_RUN) return;
  for (const [id, session] of Object.entries(deps.state.state.sessions)) {
    if (session.wentOut) await tellWentOut(id, session, deps);
    const { chat, claude: name, held } = session;
    if (held === null || held.told || held.out) continue;
    const { config } = deps.groups;
    const thread = deps.state.state.threads[threadKey(chat, name)];
    const group = config.groups.get(chat);
    const claude = config.claudes.get(name);
    // The relay lets one out whose session was replaced.
    if (
      thread?.session !== id ||
      claude === undefined ||
      group?.claudes.includes(name) !== true
    )
      continue;
    try {
      const { rows } = deps.store.since(chat, thread, 200);
      await unaskedTurn(
        chat,
        claude,
        group,
        { upTo: hearing(thread, rows), catchUp: false, held },
        deps,
      );
      // Nothing went in, such as for an attached session now read-only.
      if (aboutHeld(session) === undefined) held.out = true;
    } catch (error) {
      // A send that failed may have arrived all the same.
      session.wentOut = held.told;
      Object.assign(held, { told: false, out: true });
      log.warn("hold-failed", {
        session: id,
        claude: name,
        ...errorFields(error),
      });
    }
    deps.state.save();
  }
}

/**
 * Tell a session that a post it was told was not sent has gone out, so the
 * chat does not get it twice. Like the line about interjecting
 * (requests.ts), it is not a delivery: it gets no 👀, counts toward no limit
 * and moves nothing on. It is tried once.
 */
async function tellWentOut(
  id: string,
  session: SessionState,
  deps: InterjectDeps,
): Promise<void> {
  const { chat, claude } = session;
  session.wentOut = false;
  deps.state.save();
  if (
    !session.waiting ||
    deps.groups.config.groups.get(chat)?.claudes.includes(claude) !== true ||
    (session.attached && !readWriteNow(claude, deps))
  )
    return;
  deps.sending.add(id);
  try {
    if ((await deps.cli.run(() => deps.cloud.send(id, WENT_OUT))) === "gone")
      log.info("session-gone", { session: id, claude });
    // Read at once, and the gaps start again, for its answer.
    Object.assign(session, { idle: 0, readAt: 0 });
    deps.state.save();
  } catch (error) {
    log.warn("session-told-failed", {
      session: id,
      claude,
      ...errorFields(error),
    });
  } finally {
    deps.sending.delete(id);
  }
}

/**
 * Drop what these Claudes have held in a chat, for a command that starts them
 * over or takes them out. Nobody waits on it then, so its requests get no
 * reminder, and their 👀 comes off once their turns are over.
 */
export async function dropHeld(
  chat: string,
  claudes: string[],
  deps: Pick<RequestDeps, "bridge" | "state" | "asking">,
): Promise<void> {
  const asks: Quote[] = [];
  // All at once, with nothing awaited, so the poll sends none of it meanwhile.
  for (const [id, session] of Object.entries(deps.state.state.sessions)) {
    const { held } = session;
    if (
      session.chat !== chat ||
      !claudes.includes(session.claude) ||
      held === null
    )
      continue;
    session.held = null;
    const had = new Set(held.posts.flatMap((post) => post.had));
    for (const delivery of session.deliveries)
      if (delivery.uuid !== null && had.has(delivery.uuid))
        delivery.remind = false;
    asks.push(...held.posts.flatMap((post) => post.asks));
    log.info("post-held-dropped", { session: id, posts: held.posts.length });
  }
  deps.state.save();
  await lookAway(chat, asks, deps);
}
