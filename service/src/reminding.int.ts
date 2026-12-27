// A Claude whose turn took a request and left nothing in the chat is reminded
// once (#182, cloud-sessions.md).
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness } from "../../test/app-harness.ts";
import { GROUP, MEMBER, OWNER } from "../../test/bridge-db.ts";
import {
  answer,
  assistant,
  result,
  selfAnswer,
  tagged,
  user,
} from "../../test/fake-claude-api.ts";
import { createApp } from "./app.ts";

const SESSION = "01SessionAaaaaaaaaaaaaaa";
const SECOND = "01SessionBbbbbbbbbbbbbbb";
const REMINDER = "Nothing has reached the chat";
const UNTAGGED = [assistant("It fails on lint."), result("It fails on lint.")];
const FAILS = { ...result(""), subtype: "error_during_execution" };

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function says(t: Harness, id: string, sender: string, content: string) {
  t.clock.now += 1000;
  t.db.message({ id, sender, content, at: t.clock.now });
  await t.deliver({ messageId: id, sender, content });
}

/** The two loops, once each: what the sessions did, then whatever is due. */
async function tick(t: Harness, ms = 1000) {
  t.clock.now += ms;
  await t.app.pollOnce();
  await t.app.interjectOnce();
}

const sessionOf = (t: Harness, id = SESSION) => {
  const session = t.api.sessions.get(id);
  if (session === undefined) throw new Error("no session");
  return session;
};
const does = (t: Harness, events: unknown[], id = SESSION) =>
  sessionOf(t, id).events.push(...events);

const followUps = (t: Harness) =>
  t.fake.calls
    .filter((call) => call.command === t.env.CLAUDE_BIN)
    .map((call) => call.options.input ?? "");
const reminders = (t: Harness) =>
  followUps(t).filter((text) => text.includes(REMINDER));
const posts = (t: Harness) => t.bridge.sent.map((sent) => sent.message);
const reactions = (t: Harness) =>
  t.bridge.reactions.map((each) => [each.message_id, each.emoji]);

const running = (t: Harness, id: string) =>
  t.api.sessions.set(id, {
    status: "running",
    environmentId: "env_fake1",
    events: [],
    replies: [],
  });

/** The label a chat line was given. */
const labelOf = (t: Harness, id: string): string => {
  const lines = t.app.parts.state.state.labels[GROUP]?.messages ?? {};
  const found = Object.entries(lines).find(([, line]) => line.id === id);
  if (found === undefined) throw new Error(`no label for ${id}`);
  return found[0];
};

/** podstow, asked once, its session working on it. */
async function asked(options: Parameters<typeof harness>[0] = {}) {
  const t = (h = await harness(options));
  t.fake.launches.push(SESSION);
  running(t, SESSION);
  await says(t, "r1", MEMBER, "@podstow why is the build red?");
  return t;
}

/** Do `work` once, while the next read of a session's events is under way. */
function duringRead(t: Harness, work: () => unknown) {
  const { api } = t.app.parts;
  const read = api.eventsAfter.bind(api);
  api.eventsAfter = async (...args) => {
    api.eventsAfter = read;
    const found = await read(...args);
    await work();
    return found;
  };
}

const restart = (t: Harness) =>
  createApp(t.env, {
    aws: t.aws,
    run: t.fake.run,
    now: () => t.clock.now,
    platform: "linux",
  });

describe("reminding a Claude that left a request with nothing in the chat (#182)", () => {
  it("sends one reminder naming the line, keeps the 👀 until its turn ends, and posts the answer", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(followUps(t)[0]).toContain(REMINDER);
    expect(followUps(t)[0]).toContain(`[${labelOf(t, "r1")}]`);
    expect(reactions(t)).toEqual([["r1", "👀"]]);
    await tick(t);
    expect(reactions(t)).toEqual([["r1", "👀"]]);
    does(t, answer("It fails on lint.", labelOf(t, "r1")));
    await tick(t);
    expect(t.bridge.sent).toEqual([
      expect.objectContaining({
        message: "*podstow:* It fails on lint.",
        quoted_message_id: "r1",
      }),
    ]);
    expect(reactions(t)).toEqual([
      ["r1", "👀"],
      ["r1", ""],
    ]);
    expect(t.lines).toContainEqual(
      expect.objectContaining({ event: "session-reminded", requests: 1 }),
    );
  });

  it("takes the 👀 off when the reminder's turn ends with nothing posted, and reminds no more", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    await tick(t);
    does(t, UNTAGGED);
    await tick(t);
    await tick(t, 3_600_000);
    expect(followUps(t)).toHaveLength(1);
    expect(posts(t)).toEqual([]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("reminds after a turn that ended with no result, once the session is idle", async () => {
    const t = await asked();
    does(t, [assistant("It fails on lint.")]);
    sessionOf(t).status = "idle";
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    expect(reactions(t)).toEqual([["r1", "👀"]]);
    does(t, [assistant("Told them already.")]);
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("sends none after a turn that posted a message or a reaction", async () => {
    const t = await asked();
    does(t, answer("Lint."));
    await tick(t);
    await says(t, "r2", MEMBER, "@podstow please rerun it");
    does(t, answer("👍"));
    await tick(t);
    await tick(t);
    expect(reminders(t)).toEqual([]);
    expect(reactions(t).at(-1)).toEqual(["r2", "👍"]);
  });

  it("does not count what it posted before the request was delivered", async () => {
    const t = await asked();
    does(t, [assistant(tagged("Lint."))]);
    // Written before the second request went in, though read after.
    await says(t, "r2", MEMBER, "@podstow and the deploy?");
    does(t, [assistant("It waits on CI."), result("")]);
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    expect(reminders(t)[0]).toContain(`[${labelOf(t, "r2")}]`);
    expect(reminders(t)[0]).not.toContain(`[${labelOf(t, "r1")}]`);
  });

  it("counts a message the bridge refused as nothing posted", async () => {
    const t = await asked();
    t.bridge.refusing = 1;
    does(t, answer("It fails on lint."));
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
  });

  it("covers several requests one turn left with one reminder", async () => {
    const t = await asked();
    await says(t, "r2", MEMBER, "@podstow and the deploy?");
    does(t, UNTAGGED);
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    for (const id of ["r1", "r2"])
      expect(reminders(t)[0]).toContain(`[${labelOf(t, id)}]`);
    does(t, UNTAGGED);
    await tick(t);
    expect(reactions(t).slice(-2)).toEqual([
      ["r1", ""],
      ["r2", ""],
    ]);
  });

  it("waits while another delivery is open, and names every line still waiting", async () => {
    const t = await asked();
    await says(t, "r2", MEMBER, "@podstow and the deploy?");
    does(t, [
      assistant("It fails on lint."),
      { ...result(""), user_message_uuids: ["u1"] },
    ]);
    await tick(t);
    await tick(t);
    expect(reminders(t)).toEqual([]);
    expect(reactions(t)).not.toContainEqual(["r1", ""]);
    does(t, [{ ...result(""), user_message_uuids: ["u2"] }]);
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    expect(reminders(t)[0]).toContain(`[${labelOf(t, "r1")}]`);
    expect(reminders(t)[0]).toContain(`[${labelOf(t, "r2")}]`);
  });

  it("is dropped, and the 👀 comes off, when the Claude posts while it waits", async () => {
    const t = await asked();
    await says(t, "r2", MEMBER, "@podstow and the deploy?");
    does(t, [{ ...result(""), user_message_uuids: ["u1"] }]);
    await tick(t);
    does(t, [assistant(tagged("Lint, and so CI."))]);
    await tick(t);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
    does(t, [{ ...result(""), user_message_uuids: ["u2"] }]);
    await tick(t);
    await tick(t);
    expect(reminders(t)).toEqual([]);
  });

  it("is dropped when the Claude posted since the session was last read", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    does(t, selfAnswer("It fails on lint."));
    await t.app.interjectOnce();
    await tick(t, 60_000);
    expect(posts(t)).toEqual(["*podstow:* It fails on lint."]);
    expect(reminders(t)).toEqual([]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("is dropped when the Claude's answer is still being posted", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    does(t, selfAnswer("It fails on lint."));
    t.clock.now += 1000;
    await Promise.all([t.app.pollOnce(), t.app.interjectOnce()]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* It fails on lint."]);
    expect(reminders(t)).toEqual([]);
  });

  it("lets a request that is waiting its turn go in first", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    const looked = t.app.interjectOnce();
    await says(t, "r2", MEMBER, "@podstow hello?");
    await looked;
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(reminders(t)).toEqual([]);
  });

  it("lets a request that comes while it looks at the session go in first", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    let second: Promise<void> | undefined;
    duringRead(t, () => {
      second = says(t, "r2", MEMBER, "@podstow hello?");
    });
    await t.app.interjectOnce();
    await second;
    expect(followUps(t)).toHaveLength(1);
    expect(reminders(t)).toEqual([]);
  });

  it("goes into no session of a Claude taken out of the chat while it looks", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    duringRead(t, () => says(t, "c1", OWNER, "@claude remove podstow"));
    await t.app.interjectOnce();
    expect(followUps(t)).toEqual([]);
  });

  it("sends none of an old request once its Claude is added to the chat again", async () => {
    const t = await asked();
    // Taken out while it works, and its turn ends with nothing in the chat.
    await says(t, "c1", OWNER, "@claude stop");
    does(t, UNTAGGED);
    sessionOf(t).status = "idle";
    await tick(t);
    await tick(t, 7 * 24 * 3_600_000);
    await says(t, "c2", OWNER, "@claude add podstow");
    await tick(t);
    await tick(t, 60_000);
    expect(followUps(t)).toEqual([]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("takes the 👀 off a request due a reminder when its Claude is taken out of the chat", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    await says(t, "c1", OWNER, "@claude remove podstow");
    await tick(t);
    expect(followUps(t)).toEqual([]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("tells the chat of a request still waiting when the next one finds the session deleted, and reads it no more", async () => {
    const t = await asked();
    does(t, [assistant("Looking.")]);
    await tick(t);
    t.api.sessions.delete(SESSION);
    t.fake.followUps.set(SESSION, "archived");
    t.fake.launches.push(SECOND);
    running(t, SECOND);
    await says(t, "r2", MEMBER, "@podstow well?");
    await tick(t);
    await tick(t);
    // Only its dialogue, for the next session, was looked for.
    expect(
      t.lines.filter((line) => line.event === "session-poll-failed"),
    ).toHaveLength(1);
    expect(t.bridge.sent).toEqual([
      expect.objectContaining({ quoted_message_id: "r1" }),
    ]);
    expect(posts(t)[0]).toContain("without a reply");
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
    expect(t.app.parts.state.state.sessions[SECOND]?.waiting).toBe(true);
  });

  it("tells the chat when the session was deleted before its reminder", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    t.api.sessions.delete(SESSION);
    await t.app.interjectOnce();
    await tick(t);
    expect(followUps(t)).toEqual([]);
    expect(t.bridge.sent).toEqual([
      expect.objectContaining({ quoted_message_id: "r1" }),
    ]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("sends none for an answer that was posted but could not be remembered", async () => {
    const t = await asked();
    does(t, answer("It fails on lint."));
    t.app.parts.store.sentId = () => {
      throw new Error("database is locked");
    };
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* It fails on lint."]);
    expect(reminders(t)).toEqual([]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("sends none for a reaction on an answer", async () => {
    const t = await asked();
    does(t, answer("Shall I fix it?"));
    await tick(t);
    const id = "sent-1";
    t.clock.now += 1000;
    await t.deliver({
      eventType: "reaction",
      messageId: "x1",
      sender: MEMBER,
      content: "❤️",
      mediaType: "reaction",
      reactionEmoji: "❤️",
      reactionToMessageId: id,
      reactionRemoved: false,
    });
    expect(followUps(t)).toHaveLength(1);
    does(t, UNTAGGED);
    await tick(t);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(reactions(t).at(-1)).toEqual([id, ""]);
  });

  it("sends none for a catch-up", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "it was green yesterday");
    does(t, answer("Lint."));
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    does(t, UNTAGGED);
    await tick(t);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
  });

  it("sends none for an interjecting delivery", async () => {
    const t = await asked();
    does(t, answer("Lint."));
    await says(t, "c1", OWNER, "@claude interject podstow on");
    await tick(t);
    await says(t, "m1", MEMBER, "it was green yesterday");
    const before = followUps(t).length;
    await tick(t, 200_000);
    expect(followUps(t)).toHaveLength(before + 1);
    expect(followUps(t).at(-1)).toContain("you are set to interject");
    does(t, UNTAGGED);
    await tick(t);
    await tick(t);
    expect(followUps(t)).toHaveLength(before + 1);
  });

  it("sends none after a turn that failed, which gets the notice alone", async () => {
    const t = await asked();
    does(t, [assistant("Looking."), FAILS]);
    await tick(t);
    await tick(t);
    expect(followUps(t)).toEqual([]);
    expect(posts(t)).toHaveLength(1);
    expect(posts(t)[0]).toContain("stopped with an error");
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("sends none into a session that ended, and tells the chat", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    sessionOf(t).status = "archived";
    await tick(t);
    await tick(t);
    expect(followUps(t)).toEqual([]);
    expect(t.bridge.sent).toEqual([
      expect.objectContaining({
        message: "*podstow:* ⚠️ The session was archived without a reply.",
        quoted_message_id: "r1",
      }),
    ]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("tells the chat when the reminder's turn fails, or its session ends first", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    await tick(t);
    does(t, [FAILS]);
    await tick(t);
    expect(t.bridge.sent.at(-1)).toMatchObject({ quoted_message_id: "r1" });
    expect(posts(t).at(-1)).toContain("stopped with an error");

    await says(t, "r2", MEMBER, "@podstow well?");
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    // Archived between the read and the reminder.
    sessionOf(t).status = "archived";
    t.fake.followUps.set(SESSION, "archived");
    await t.app.interjectOnce();
    await tick(t);
    expect(t.bridge.sent.at(-1)).toMatchObject({ quoted_message_id: "r2" });
    expect(posts(t).at(-1)).toContain("was archived without a reply");
    expect(reactions(t).at(-1)).toEqual(["r2", ""]);
  });

  it("tells the chat of a request still waiting when the next one finds the session gone", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    sessionOf(t).status = "archived";
    t.fake.followUps.set(SESSION, "archived");
    t.fake.launches.push(SECOND);
    running(t, SECOND);
    await says(t, "r2", MEMBER, "@podstow well?");
    await tick(t);
    expect(t.bridge.sent.at(-1)).toMatchObject({ quoted_message_id: "r1" });
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("reminds once over a restart, before it goes and after", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    await restart(t).interjectOnce();
    expect(reminders(t)).toHaveLength(1);
    const again = restart(t);
    await again.pollOnce();
    await again.interjectOnce();
    does(t, UNTAGGED);
    await again.pollOnce();
    await again.interjectOnce();
    expect(reminders(t)).toHaveLength(1);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });

  it("does not try again when sending it failed, since it may have arrived", async () => {
    const t = await asked();
    does(t, UNTAGGED);
    t.fake.during = () => Promise.reject(new Error("timed out"));
    await tick(t);
    t.fake.during = undefined;
    await tick(t);
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
    expect(t.lines).toContainEqual(
      expect.objectContaining({ event: "session-remind-failed" }),
    );
  });

  it("counts toward no hourly limit, and leaves what was said to the next delivery", async () => {
    const t = await asked({
      env: { INTERJECT_PER_HOUR: "1", MAX_PER_HOUR: "2" },
    });
    await says(t, "m1", MEMBER, "it was green yesterday");
    does(t, UNTAGGED);
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    expect(reminders(t)[0]).not.toContain("green yesterday");
    does(t, UNTAGGED);
    await tick(t);
    // The second turn MAX_PER_HOUR allows still goes, with what was said.
    await says(t, "r2", MEMBER, "@podstow well?");
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain("green yesterday");
    // And so does the one catch-up INTERJECT_PER_HOUR allows.
    await says(t, "m2", MEMBER, "now it is green");
    does(t, answer("Lint."));
    await tick(t);
    expect(followUps(t)).toHaveLength(3);
    expect(followUps(t)[2]).toContain("now it is green");
  });

  it("goes into a session fresh let go of, and into none of a Claude taken out of the chat", async () => {
    const t = await asked();
    await says(t, "c1", OWNER, "@claude fresh podstow");
    does(t, UNTAGGED);
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    does(t, answer("It fails on lint."));
    await tick(t);
    expect(posts(t).at(-1)).toBe("*podstow:* It fails on lint.");

    t.fake.launches.push(SECOND);
    running(t, SECOND);
    await says(t, "r2", MEMBER, "@podstow and the deploy?");
    does(t, UNTAGGED, SECOND);
    t.clock.now += 1000;
    await t.app.pollOnce();
    await says(t, "c2", OWNER, "@claude remove podstow");
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
  });

  it("goes into no attached session while its Claude is read-only, and the 👀 comes off", async () => {
    const t = (h = await harness());
    running(t, SESSION);
    await says(t, "c1", OWNER, `@claude attach podstow session_${SESSION}`);
    await says(t, "r1", MEMBER, "@podstow why is the build red?");
    does(t, UNTAGGED);
    t.clock.now += 1000;
    await t.app.pollOnce();
    await says(t, "c2", OWNER, "@claude define podstow o/r read-only");
    await tick(t);
    expect(reminders(t)).toEqual([]);
    expect(reactions(t).at(-1)).toEqual(["r1", ""]);
  });
});

describe("a request delivered while another's turn runs (#188)", () => {
  /** podstow asked twice, its first turn over with a result that lists only the first request. */
  async function askedTwice() {
    const t = await asked();
    does(t, [assistant(tagged("Lint.", ""))]);
    await says(t, "r2", MEMBER, "@podstow and the deploy?");
    // What the first turn does next follows the second request.
    does(t, [
      assistant("That is the build."),
      { ...result(""), user_message_uuids: ["u1"] },
    ]);
    return t;
  }

  it("keeps its 👀 and gets no reminder when the session reads idle once before its own turn starts", async () => {
    const t = await askedTwice();
    sessionOf(t).status = "idle";
    await tick(t);
    expect(reactions(t)).toContainEqual(["r1", ""]);
    expect(reactions(t)).not.toContainEqual(["r2", ""]);
    expect(reminders(t)).toEqual([]);
    // Its own turn starts, and is over once it ends.
    sessionOf(t).status = "running";
    does(t, [assistant("Looking at the deploy.")]);
    await tick(t, 60_000);
    expect(reactions(t)).not.toContainEqual(["r2", ""]);
    does(t, [
      assistant(tagged("It waits on CI.", labelOf(t, "r2"))),
      { ...result(""), user_message_uuids: ["u2"] },
    ]);
    await tick(t);
    expect(posts(t).at(-1)).toBe("*podstow:* It waits on CI.");
    expect(reactions(t).at(-1)).toEqual(["r2", ""]);
    expect(reminders(t)).toEqual([]);
  });

  it("is over when the next read finds the session still idle with nothing new", async () => {
    const t = await askedTwice();
    sessionOf(t).status = "idle";
    await tick(t);
    expect(reminders(t)).toEqual([]);
    await tick(t, 60_000);
    expect(reminders(t)).toHaveLength(1);
    expect(reminders(t)[0]).toContain(`[${labelOf(t, "r2")}]`);
  });

  it("is over at the first idle read when its own turn, begun after that result, ends with none", async () => {
    const t = await askedTwice();
    does(t, [assistant("It waits on CI.")]);
    sessionOf(t).status = "idle";
    await tick(t);
    expect(reminders(t)).toHaveLength(1);
    expect(reminders(t)[0]).toContain(`[${labelOf(t, "r2")}]`);
  });

  it("is over at the first idle read when its turn ended with no result before a later request's turn", async () => {
    const t = await asked();
    // The first turn stops with no result, and the second request's turn runs.
    does(t, [assistant("Looking at the build.")]);
    await says(t, "r2", MEMBER, "@podstow and the deploy?");
    does(t, [
      assistant(tagged("It waits on CI.", labelOf(t, "r2"))),
      { ...result(""), user_message_uuids: ["u2"] },
    ]);
    sessionOf(t).status = "idle";
    await tick(t);
    expect(reactions(t)).toContainEqual(["r2", ""]);
    expect(reactions(t)).toContainEqual(["r1", ""]);
  });

  it.each([
    ["only messages from elsewhere", ["x1"]],
    ["no messages", []],
  ])(
    "is over at the first idle read after a result that lists %s",
    async (_, uuids) => {
      const t = await asked();
      does(t, [
        user("From the Claude app.", "x1"),
        assistant("It fails on lint."),
        { ...result(""), user_message_uuids: uuids },
      ]);
      sessionOf(t).status = "idle";
      await tick(t);
      expect(reminders(t)).toHaveLength(1);
      expect(reminders(t)[0]).toContain(`[${labelOf(t, "r1")}]`);
    },
  );
});
