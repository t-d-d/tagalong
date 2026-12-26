// An owner gives a Claude a session they started themselves (#23): tagalong
// delivers into it and reads it as it does its own, and never replaces it.
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness } from "../../test/app-harness.ts";
import { GROUP, MEMBER, OTHER_GROUP, OWNER } from "../../test/bridge-db.ts";
import { answer, assistant, tagged } from "../../test/fake-claude-api.ts";
import type { Payload } from "./webhook.ts";

const MINE = "01SessionMineaaaaaaaaaaa";
const OWN = "01SessionOwnbbbbbbbbbbbb";
const LINK = `https://claude.ai/code/session_${MINE}`;

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function says(
  t: Harness,
  id: string,
  sender: string,
  content: string,
  chat = GROUP,
) {
  t.clock.now += 1000;
  t.db.message({ id, chat, sender, content, at: t.clock.now });
  await t.deliver({ messageId: id, sender, content, chatJID: chat });
}

const payload = (fields: {
  messageId: string;
  sender: string;
  content: string;
}): Payload => ({
  chatJID: GROUP,
  isFromMe: false,
  mentionedJids: [],
  ...fields,
});

/** An owner's command sent while a delivery is on its way, once it is answered. */
async function command(t: Harness, id: string, content: string) {
  t.clock.now += 1000;
  t.db.message({ id, chat: GROUP, sender: OWNER, content, at: t.clock.now });
  const sent = t.bridge.sent.length;
  t.app.onPayload(payload({ messageId: id, sender: OWNER, content }));
  while (t.bridge.sent.length === sent)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

/** Every request queued so far is done: a look at interjecting queues behind them. */
const landed = (t: Harness) => t.app.interjectOnce();

async function poll(t: Harness) {
  t.clock.now += 1000;
  await t.app.pollOnce();
}

/** A session the owner started, with a history of its own. */
function session(t: Harness, id = MINE, replies: unknown[][] = []) {
  t.api.sessions.set(id, {
    status: "idle",
    environmentId: "env_fake2",
    events: [assistant(tagged("from before", ""))],
    replies,
  });
}

const launches = (t: Harness) =>
  t.fake.calls.filter((call) => call.command === t.env.PYTHON);
const followUps = (t: Harness) =>
  t.fake.calls.filter((call) => call.command === t.env.CLAUDE_BIN);
const last = (t: Harness) => t.bridge.sent.at(-1)?.message;

describe("attaching a session an owner started", () => {
  it("delivers into it, briefed once, and posts what it tags after that", async () => {
    const t = (h = await harness());
    session(t, MINE, [answer("Hello."), answer("Again.")]);
    await says(t, "m1", MEMBER, "morning all");
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    expect(last(t)).toBe(
      "@podstow now uses that session in this chat, starting with the next message to it.\n\nEveryone who may ask @podstow here can reach everything that session can, its connectors included: Thomas, Ollie.\n\n`@claude fresh podstow` lets go of it.",
    );

    await says(t, "r1", MEMBER, "@podstow hi");
    expect(launches(t)).toEqual([]);
    const first = followUps(t)[0];
    expect(first?.args[2]).toBe(`session_${MINE}`);
    expect(first?.options.input).toContain(
      'This session is now also "podstow", one of the Claudes in the WhatsApp chat "Side projects"',
    );
    expect(first?.options.input).toContain("Ollie (may ask you): morning all");
    expect(first?.options.input).toContain("Ollie asks you, @podstow:");
    expect(first?.options.input).not.toContain("You are working in o/r");
    await poll(t);
    // What it wrote before it was attached stays out of the chat.
    expect(t.bridge.sent.slice(1)).toEqual([
      {
        recipient: GROUP,
        message: "*podstow:* Hello.",
        quoted_message_id: "r1",
      },
    ]);

    await says(t, "r2", MEMBER, "@podstow and now?");
    expect(followUps(t)[1]?.options.input).not.toContain("This session is now");
    await poll(t);
    expect(last(t)).toBe("*podstow:* Again.");
  });

  it("takes the session's id alone, and says in who that it is attached", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow session_${MINE}`);
    await says(t, "c2", OWNER, "@claude who");
    expect(last(t)).toContain(
      "  Uses a session an owner attached here: `@claude fresh podstow` lets go of it",
    );
    expect(last(t)).not.toContain("older version");
  });

  it("refuses what it cannot attach, and changes nothing", async () => {
    const t = (h = await harness());
    session(t);
    session(t, OWN);
    const refused = async (id: string, text: string, why: string) => {
      await says(t, id, OWNER, `@claude attach ${text}`);
      expect(last(t)).toContain(why);
    };
    await refused("c1", "podstow", "Which session?");
    await refused("c2", `podstow https://evil.test/session_${MINE}`, "Which");
    await refused("c3", LINK, "Which Claude?");
    await refused("c4", `critic ${LINK}`, "@critic isn't here");
    await refused("c5", `brainstorm ${LINK}`, "@brainstorm is read-only");
    await refused(
      "c6",
      "podstow session_01SessionNobodyzzzzzzz",
      "I can't open that session",
    );
    const mine = t.api.sessions.get(MINE);
    if (mine !== undefined) mine.status = "archived";
    await refused("c7", `podstow ${LINK}`, "is archived");
    expect(t.app.parts.state.state.threads).toEqual({});
    expect(t.app.parts.state.state.sessions).toEqual({});
  });

  it("says a session could not be checked when the API fails, not that it is another account's", async () => {
    const t = (h = await harness());
    session(t);
    t.app.parts.api.record = () => Promise.reject(new Error("offline"));
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    expect(last(t)).toBe("Couldn't do that: something went wrong on my side.");
  });

  it("keeps a session to one chat and one Claude", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "c2", OWNER, "@claude define ops o/r read-write");
    await says(t, "c3", OWNER, "@claude add ops");
    await says(t, "c4", OWNER, `@claude attach ops ${LINK}`);
    expect(last(t)).toContain("already in use");
    await says(t, "c5", OWNER, "@claude add podstow", OTHER_GROUP);
    await says(t, "c6", OWNER, `@claude attach podstow ${LINK}`, OTHER_GROUP);
    expect(last(t)).toContain("already in use");
  });

  it("still posts the answer to an open turn when it is let go and attached again", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "r1", MEMBER, "@podstow hi");
    await says(t, "c2", OWNER, "@claude fresh podstow");
    t.api.sessions.get(MINE)?.events.push(...answer("Hello."));
    await says(t, "c3", OWNER, `@claude attach podstow ${LINK}`);
    await poll(t);
    expect(last(t)).toBe("*podstow:* Hello.");
  });

  it("starts nothing in its place once it is archived, and says so", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    t.fake.followUps.set(MINE, "archived");
    t.fake.launches.push(OWN);
    await says(t, "r1", MEMBER, "@podstow hi");
    expect(launches(t)).toEqual([]);
    expect(last(t)).toBe(
      "The session attached to @podstow is archived or gone. An owner can attach another with `@claude attach podstow <session link>`, or let it start its own with `@claude fresh podstow`.",
    );
    expect(t.bridge.reactions.at(-1)).toMatchObject({
      message_id: "r1",
      emoji: "",
    });
  });

  it("is let go by fresh, which carries nothing over, and refuses update", async () => {
    const t = (h = await harness());
    session(t);
    session(t, OWN);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "c2", OWNER, "@claude update podstow");
    expect(last(t)).toContain("uses a session an owner attached");
    await says(t, "r1", MEMBER, "@podstow hi");
    expect(launches(t)).toEqual([]);
    await says(t, "c3", OWNER, "@claude fresh podstow");
    t.fake.launches.push(OWN);
    await says(t, "r2", MEMBER, "@podstow hi again");
    expect(launches(t)).toHaveLength(1);
    expect(launches(t)[0]?.prompt).not.toContain("carries on");
  });

  it("delivers nothing while its Claude is defined read-only", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "c2", OWNER, "@claude define podstow read-only");
    await says(t, "r1", MEMBER, "@podstow hi");
    expect(followUps(t)).toEqual([]);
    expect(launches(t)).toEqual([]);
    expect(last(t)).toContain("@podstow is read-only, but");
  });

  it("warns what allowing someone gives them", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "c2", OWNER, "@claude allow +447700900999 podstow");
    expect(last(t)).toContain(
      "@podstow uses an attached session, so whoever may ask it can reach everything that session can, its connectors included.",
    );
  });

  it("stays attached when a delivery to the old session ends after the attach", async () => {
    const t = (h = await harness());
    session(t);
    session(t, OWN);
    t.fake.launches.push(OWN);
    t.fake.duringLaunch = async () => {
      t.fake.duringLaunch = undefined;
      const at = t.clock.now;
      t.db.message({
        id: "c1",
        chat: GROUP,
        sender: OWNER,
        content: `@claude attach podstow ${LINK}`,
        at,
      });
      t.app.onPayload({
        chatJID: GROUP,
        messageId: "c1",
        sender: OWNER,
        content: `@claude attach podstow ${LINK}`,
        isFromMe: false,
        mentionedJids: [],
      });
      while (last(t) === undefined)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await says(t, "r1", MEMBER, "@podstow hi");
    // The command is the later work, so the ask may still be landing.
    while (t.app.parts.state.state.sessions[OWN] === undefined)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(t.app.parts.state.state.threads[`${GROUP} podstow`]?.session).toBe(
      MINE,
    );
  });

  it("stays let go when fresh runs while a delivery is going in", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    t.fake.during = () => {
      t.fake.during = undefined;
      return command(t, "c2", "@claude fresh podstow");
    };
    await says(t, "r1", MEMBER, "@podstow hi");
    await landed(t);
    t.fake.launches.push(OWN);
    await says(t, "r2", MEMBER, "@podstow hi again");
    expect(followUps(t)).toHaveLength(1);
    expect(launches(t)).toHaveLength(1);
  });

  it("delivers nothing when its Claude became read-only while the request waited", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    // The first ask is going in while the second waits its turn.
    t.fake.during = async () => {
      t.fake.during = undefined;
      t.clock.now += 1000;
      const ask = { sender: MEMBER, content: "@podstow and this?" };
      t.db.message({ id: "r2", chat: GROUP, at: t.clock.now, ...ask });
      t.app.onPayload(payload({ messageId: "r2", ...ask }));
      await command(t, "c2", "@claude define podstow read-only");
    };
    await says(t, "r1", MEMBER, "@podstow hi");
    await landed(t);
    expect(followUps(t)).toHaveLength(1);
    expect(last(t)).toContain("@podstow is read-only, but");
  });

  it("is not told of interjecting while its Claude is defined read-only", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "r1", MEMBER, "@podstow hi");
    await says(t, "c2", OWNER, "@claude define podstow read-only");
    await says(t, "c3", OWNER, "@claude interject podstow on");
    expect(followUps(t)).toHaveLength(1);
  });

  it("does not interject on what its Claude heard before it was attached", async () => {
    const t = (h = await harness());
    session(t);
    session(t, OWN);
    t.fake.launches.push(OWN);
    await says(t, "c1", OWNER, "@claude interject podstow on");
    await says(t, "r1", MEMBER, "@podstow hi");
    await poll(t);
    await says(t, "c2", OWNER, `@claude attach podstow ${LINK}`);
    t.clock.now += t.env.INTERJECT_QUIET_MS;
    await t.app.interjectOnce();
    expect(followUps(t)).toEqual([]);
    await says(t, "m1", MEMBER, "lunch?");
    t.clock.now += t.env.INTERJECT_QUIET_MS;
    await t.app.interjectOnce();
    expect(followUps(t)).toHaveLength(1);
  });

  it("posts the answer to a delivery that was going in as it was attached again", async () => {
    const t = (h = await harness());
    session(t, MINE, [answer("Hello.")]);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    t.fake.during = async () => {
      t.fake.during = undefined;
      await command(t, "c2", "@claude fresh podstow");
      await command(t, "c3", `@claude attach podstow ${LINK}`);
    };
    await says(t, "r1", MEMBER, "@podstow hi");
    await landed(t);
    await poll(t);
    expect(last(t)).toBe("*podstow:* Hello.");
  });

  it("asks the Claude that wrote an answer after its session goes to another", async () => {
    const t = (h = await harness());
    session(t, MINE, [answer("Hello.")]);
    t.fake.launches.push(OWN);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "r1", MEMBER, "@podstow hi");
    await poll(t);
    t.clock.now += 60_000;
    await poll(t);
    await says(t, "c2", OWNER, "@claude define ops o/r read-write");
    await says(t, "c3", OWNER, "@claude add ops");
    await says(t, "c4", OWNER, "@claude fresh podstow");
    await says(t, "c5", OWNER, `@claude attach ops ${LINK}`);
    expect(last(t)).toContain("@ops now uses that session");
    t.clock.now += 1000;
    t.db.message({
      id: "r2",
      chat: GROUP,
      sender: OWNER,
      content: "and then?",
      at: t.clock.now,
    });
    await t.deliver({
      messageId: "r2",
      sender: OWNER,
      content: "and then?",
      quotedIsFromMe: true,
      quotedContent: "*podstow:* Hello.",
    });
    expect(launches(t)).toHaveLength(1);
    expect(followUps(t)).toHaveLength(1);
  });

  it("is not given to another Claude while it is still answering one", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "r1", MEMBER, "@podstow hi");
    await says(t, "c2", OWNER, "@claude fresh podstow");
    await says(t, "c3", OWNER, "@claude define ops o/r read-write");
    await says(t, "c4", OWNER, "@claude add ops");
    await says(t, "c5", OWNER, `@claude attach ops ${LINK}`);
    expect(last(t)).toContain("still answering @podstow");
    t.api.sessions.get(MINE)?.events.push(...answer("Hello."));
    await poll(t);
    expect(last(t)).toBe("*podstow:* Hello.");
  });

  it("counts as having heard a chat when a delivery failed, since it may have arrived", async () => {
    const t = (h = await harness());
    session(t);
    await says(t, "c1", OWNER, `@claude attach podstow ${LINK}`);
    t.fake.during = () => Promise.reject(new Error("timed out"));
    await says(t, "r1", MEMBER, "@podstow hi");
    t.fake.during = undefined;
    await says(t, "c2", OWNER, "@claude fresh podstow");
    await says(t, "c3", OWNER, "@claude add podstow", OTHER_GROUP);
    await says(t, "c4", OWNER, `@claude attach podstow ${LINK}`, OTHER_GROUP);
    expect(last(t)).toContain("has heard another chat");
  });

  it("can go to another chat once let go, unless it has heard this one", async () => {
    const t = (h = await harness());
    session(t);
    session(t, OWN);
    await says(t, "c1", OWNER, "@claude add podstow", OTHER_GROUP);
    await says(t, "c2", OWNER, `@claude attach podstow ${LINK}`);
    await says(t, "c3", OWNER, "@claude fresh podstow");
    await says(t, "c4", OWNER, `@claude attach podstow ${LINK}`, OTHER_GROUP);
    expect(last(t)).toContain("@podstow now uses that session");

    const own = `session_${OWN}`;
    await says(t, "c5", OWNER, `@claude attach podstow ${own}`);
    await says(t, "r1", MEMBER, "@podstow hi");
    t.api.sessions.get(OWN)?.events.push(...answer("Hello."));
    await poll(t);
    await says(t, "c6", OWNER, "@claude fresh podstow");
    t.clock.now += 60_000;
    await poll(t);
    // Attached here again, it has still heard this chat.
    await says(t, "c7", OWNER, `@claude attach podstow ${own}`);
    await says(t, "c8", OWNER, "@claude fresh podstow");
    await says(t, "c9", OWNER, `@claude attach podstow ${own}`, OTHER_GROUP);
    expect(last(t)).toContain("has heard another chat");
  });
});
