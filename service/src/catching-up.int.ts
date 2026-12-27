// A Claude that has just posted is given what it missed in the chat (#181,
// who-can-use-it.md), whether or not it is set to interject.
import { afterEach, describe, expect, it } from "vitest";
import {
  type Harness,
  harness,
  standardGroups,
} from "../../test/app-harness.ts";
import { GROUP, MEMBER, OWNER, STRANGER } from "../../test/bridge-db.ts";
import {
  answer,
  assistant,
  result,
  selfAnswer,
  selfStarted,
  tagged,
} from "../../test/fake-claude-api.ts";
import { createApp } from "./app.ts";

const SESSION = "01SessionAaaaaaaaaaaaaaa";
const SECOND = "01SessionBbbbbbbbbbbbbbb";
const NOTE = "came in before or around your last post";
const HOUR = 3_600_000;
const PASSES = [assistant("Nothing to add."), result("Nothing to add.")];
/** A turn that posts no message, but a reaction, so its request gets no reminder (#182). */
const REACTS = answer("👍");

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** A message from `sender`, a second after the last, stored but not yet handed to the app. */
function stores(
  t: Harness,
  id: string,
  sender: string,
  content: string,
  mediaType = "",
) {
  t.clock.now += 1000;
  t.db.message({ id, sender, content, at: t.clock.now, mediaType });
}

async function says(t: Harness, id: string, sender: string, content: string) {
  stores(t, id, sender, content);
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

const launches = (t: Harness) =>
  t.fake.calls.filter((call) => call.command === t.env.PYTHON);
const followUps = (t: Harness) =>
  t.fake.calls
    .filter((call) => call.command === t.env.CLAUDE_BIN)
    .map((call) => call.options.input ?? "");
const posts = (t: Harness) => t.bridge.sent.map((sent) => sent.message);

/** podstow, asked once, its session working on it. */
async function asked(options: Parameters<typeof harness>[0] = {}) {
  const t = (h = await harness(options));
  t.fake.launches.push(SESSION);
  t.api.sessions.set(SESSION, {
    status: "running",
    environmentId: "env_fake1",
    events: [],
    replies: [],
  });
  await says(t, "r1", MEMBER, "@podstow plan the launch for Friday");
  return t;
}

/**
 * podstow posts an answer, `meanwhile` happens once it is in the chat, and its
 * turn ends. What is said before a post is read holds it instead (#185).
 */
async function postsThen(
  t: Harness,
  meanwhile: () => unknown,
  text = "Planned for Friday.",
) {
  does(t, [assistant(tagged(text))]);
  t.clock.now += 1000;
  await t.app.pollOnce();
  await meanwhile();
  does(t, [result("")]);
}

describe("catching up just after a post (#181)", () => {
  it("gives a Claude not set to interject what was said after its answer was posted, once, when its turn ends", async () => {
    const t = await asked();
    await postsThen(t, async () => {
      // Posted before anything else goes in.
      expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
      await says(t, "m1", MEMBER, "actually make it Monday");
      await says(t, "s1", STRANGER, "Tuesday suits me");
      await tick(t);
      expect(followUps(t)).toEqual([]);
    });
    t.clock.now += 1000;
    await t.app.pollOnce();
    expect(followUps(t)).toEqual([]);

    await t.app.interjectOnce();
    const [text = ""] = followUps(t);
    expect(text).toContain("Ollie (may ask you): actually make it Monday");
    expect(text).toContain("Sam (may not ask you): Tuesday suits me");
    expect(text).toContain("podstow (you): Planned for Friday.");
    expect(text).not.toContain("plan the launch");
    expect(text).toContain("Nobody asked you");
    expect(text).toContain(NOTE);
    expect(t.lines).toContainEqual(
      expect.objectContaining({
        event: "session-followup",
        interjecting: true,
        catchUp: true,
      }),
    );

    // It answers, and nobody has spoken since: that post causes no other.
    does(t, answer("Moved to Monday.", ""));
    await tick(t);
    await tick(t, 600_000);
    expect(posts(t).at(-1)).toBe("*podstow:* Moved to Monday.");
    expect(followUps(t)).toHaveLength(1);
    // The 👀 is the request's alone.
    expect(t.bridge.reactions.map((each) => each.message_id)).toEqual([
      "r1",
      "r1",
    ]);

    // The next delivery does not repeat what the catch-up carried.
    await says(t, "r2", MEMBER, "@podstow thanks, and the venue?");
    expect(followUps(t)[1]).not.toContain("actually make it Monday");
    expect(followUps(t)[1]).not.toContain("Tuesday suits me");
  });

  it("follows a turn the session started by itself, and one catch-up covers several posts", async () => {
    const t = await asked();
    does(t, answer("On it."));
    await tick(t);
    expect(followUps(t)).toEqual([]);
    does(t, [
      assistant(tagged("The build is done.", "")),
      assistant(tagged("Launch page is up.", "")),
    ]);
    await tick(t);
    expect(posts(t)).toHaveLength(3);
    await says(t, "m1", OWNER, "we dropped the launch");
    await tick(t);
    // Its turn is not over yet.
    expect(followUps(t)).toEqual([]);
    does(t, [selfStarted("")]);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(followUps(t)[0]).toContain("we dropped the launch");
    does(t, PASSES);
    await tick(t);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
  });

  it("follows a turn that posted and ended with no result, once the session is idle", async () => {
    const t = await asked();
    does(t, answer("On it."));
    await tick(t);
    does(t, [assistant(tagged("The build is done.", ""))]);
    await tick(t);
    await says(t, "m1", MEMBER, "we dropped the launch");
    sessionOf(t).status = "idle";
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(followUps(t)[0]).toContain(NOTE);
  });

  it("follows no turn that posted nothing or only reacted, then or later", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, PASSES);
    await tick(t);
    // The reminder of the request (#182), which ends in nothing too.
    does(t, PASSES);
    await tick(t);
    does(t, selfAnswer("👍", "m1"));
    await tick(t);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(followUps(t)[0]).not.toContain(NOTE);
  });

  it("is not caused by a Claude, a command or someone who may not ask, nor by what is said after the look", async () => {
    const t = await asked();
    await says(t, "s1", STRANGER, "make it Tuesday");
    await says(t, "c1", OWNER, "@claude who");
    stores(t, "x1", MEMBER, "@claude help");
    t.clock.now += 1000;
    t.db.message({
      id: "b1",
      sender: OWNER,
      content: "*brainstorm:* or a podcast",
      at: t.clock.now,
      fromMe: true,
    });
    does(t, answer("Planned for Friday."));
    await tick(t);
    expect(followUps(t)).toEqual([]);
    await says(t, "m1", MEMBER, "lovely");
    await tick(t);
    expect(followUps(t)).toEqual([]);
  });

  it("waits while another delivery is open, and does not go once that one carried everything", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [assistant(tagged("Planned for Friday."))]);
    await says(t, "r2", MEMBER, "@podstow and book a room");
    expect(followUps(t)).toHaveLength(1);
    // The first turn ends, listing only the first ask.
    does(t, [{ ...result(""), user_message_uuids: ["u1"] }]);
    await tick(t);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    does(t, REACTS);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
  });

  it("goes once the open delivery's turn is over, with what was said after that delivery", async () => {
    const t = await asked();
    await says(t, "r2", MEMBER, "@podstow and book a room");
    does(t, [assistant(tagged("Planned for Friday."))]);
    await tick(t);
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [{ ...result(""), user_message_uuids: ["u1"] }]);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    does(t, [{ ...result(""), user_message_uuids: ["u2"] }]);
    await tick(t);
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain("actually make it Monday");
    expect(followUps(t)[1]).toContain(NOTE);
  });

  it("does not go in ahead of a request that is waiting its turn", async () => {
    const t = await asked();
    await postsThen(t, () => says(t, "m1", MEMBER, "actually make it Monday"));
    t.clock.now += 1000;
    await t.app.pollOnce();
    // The look is queued just before the request, so it runs first.
    const looked = t.app.interjectOnce();
    await says(t, "r2", MEMBER, "@podstow and book a room");
    await looked;
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(followUps(t)[0]).toContain("asks you, @podstow");
    expect(followUps(t)[0]).toContain("actually make it Monday");
  });

  it("does not repeat what a request's own delivery carried, said while it waited to go in", async () => {
    const t = (h = await harness());
    t.fake.launches.push(SESSION, SECOND);
    for (const id of [SESSION, SECOND])
      t.api.sessions.set(id, {
        status: "running",
        environmentId: "env_fake1",
        events: [],
        replies: [answer("Friday.")],
      });
    let stored = false;
    t.fake.duringLaunch = () => {
      if (!stored) stores(t, "m1", MEMBER, "actually make it Monday");
      stored = true;
      return Promise.resolve();
    };
    await says(t, "r1", MEMBER, "@podstow @brainstorm pick a day");
    expect(launches(t)[0]?.prompt).not.toContain("make it Monday");
    expect(launches(t)[1]?.prompt).toContain("make it Monday");
    await tick(t);
    // Only podstow, launched first, missed it.
    expect(followUps(t)).toHaveLength(1);
    expect(t.fake.calls.at(-1)?.args[2]).toBe(`session_${SESSION}`);
  });

  it("leaves for the next delivery what is said while its files are fetched, and repeats none of it", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    t.bridge.media.set("v1", {
      filename: "audio_1.ogg",
      bytes: Buffer.from("ogg bytes"),
    });
    await postsThen(t, () => {
      stores(t, "v1", MEMBER, "", "audio");
    });
    t.clock.now += 1000;
    await t.app.pollOnce();
    const looking = t.app.interjectOnce();
    // The look has read what is due and is fetching the note.
    await new Promise((resolve) => setImmediate(resolve));
    stores(t, "m2", MEMBER, "said during the fetch");
    await looking;
    expect(followUps(t)[0]).toContain(NOTE);
    expect(followUps(t)[0]).toContain("audio_1.ogg");
    expect(followUps(t)[0]).not.toContain("said during the fetch");
    await says(t, "r2", MEMBER, "@podstow go on");
    expect(followUps(t)[1]).toContain("said during the fetch");
  });

  it("counts toward INTERJECT_PER_HOUR and not MAX_PER_HOUR, and past the limit leaves it to the next delivery", async () => {
    const t = await asked({
      env: { INTERJECT_PER_HOUR: "1", MAX_PER_HOUR: "2" },
    });
    await postsThen(t, () => says(t, "m1", MEMBER, "actually make it Monday"));
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    does(t, answer("Moved to Monday.", ""));
    await says(t, "m2", MEMBER, "no, Wednesday");
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(t.lines).toContainEqual(
      expect.objectContaining({ event: "interject-capped", claude: "podstow" }),
    );

    // The second and last turn MAX_PER_HOUR allows still goes, with it.
    await says(t, "r2", MEMBER, "@podstow well?");
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain("no, Wednesday");
  });

  it("does not come back an hour after the limit held it", async () => {
    const t = await asked({ env: { INTERJECT_PER_HOUR: "1" } });
    await postsThen(t, () => says(t, "m1", MEMBER, "actually make it Monday"));
    await tick(t);
    does(t, answer("Moved to Monday.", ""));
    await says(t, "m2", MEMBER, "no, Wednesday");
    await tick(t);
    await tick(t, 2 * HOUR);
    expect(followUps(t)).toHaveLength(1);
  });

  it("shares the hour's count with interjecting deliveries", async () => {
    const t = await asked({
      groups: {
        ...standardGroups,
        groups: {
          [GROUP]: {
            label: "Side projects",
            claudes: { podstow: { members: [MEMBER], interjecting: true } },
          },
        },
      },
      env: { INTERJECT_PER_HOUR: "1" },
    });
    await postsThen(t, () => says(t, "m1", MEMBER, "actually make it Monday"));
    await tick(t);
    expect(followUps(t)[0]).toContain(NOTE);
    does(t, PASSES);
    await tick(t);
    await says(t, "m2", MEMBER, "or Wednesday");
    await tick(t, 200_000);
    expect(followUps(t)).toHaveLength(1);
  });

  it("tells nobody when its turn waits for an approval, fails, or its session ends", async () => {
    const t = await asked();
    await postsThen(t, () => says(t, "m1", MEMBER, "actually make it Monday"));
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    sessionOf(t).status = "requires_action";
    await tick(t);
    does(t, [{ ...result(""), subtype: "error_during_execution" }]);
    await tick(t, HOUR);
    sessionOf(t).status = "archived";
    await tick(t, HOUR);
    expect(posts(t)).toHaveLength(1);
  });

  it("goes to a new session that carries on when its own was archived after the post", async () => {
    const t = await asked();
    await postsThen(t, () => says(t, "m1", MEMBER, "actually make it Monday"));
    sessionOf(t).status = "archived";
    t.fake.followUps.set(SESSION, "archived");
    t.fake.launches.push(SECOND);
    t.api.sessions.set(SECOND, {
      status: "running",
      environmentId: "env_fake1",
      events: [],
      replies: [PASSES],
    });
    await tick(t);
    await tick(t);
    expect(launches(t)).toHaveLength(2);
    expect(launches(t)[1]?.prompt).toContain("actually make it Monday");
    expect(launches(t)[1]?.prompt).toContain(NOTE);
    expect(launches(t)[1]?.options.env).toMatchObject({
      CLAUDE_SESSION_NAME: "WhatsApp podstow: catching up",
    });
  });

  it("starts nothing for a session fresh let go of", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    await says(t, "c1", OWNER, "@claude fresh podstow");
    does(t, answer("Planned for Friday."));
    await tick(t);
    await tick(t);
    expect(posts(t)).toContain("*podstow:* Planned for Friday.");
    expect(t.fake.calls).toHaveLength(1);
  });

  it("starts nothing for a session fresh let go of while the catch-up's files are fetched", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    t.bridge.media.set("v1", {
      filename: "audio_1.ogg",
      bytes: Buffer.from("ogg bytes"),
    });
    await postsThen(t, () => {
      stores(t, "v1", MEMBER, "", "audio");
    });
    t.clock.now += 1000;
    await t.app.pollOnce();
    t.fake.launches.push(SECOND);
    const looking = t.app.interjectOnce();
    await new Promise((resolve) => setImmediate(resolve));
    const thread = Object.values(t.app.parts.state.state.threads)[0];
    if (thread === undefined) throw new Error("no thread");
    thread.session = null;
    await looking;
    expect(t.fake.calls).toHaveLength(1);
  });

  it("gives nothing to a Claude taken out of the chat while another's catch-up went in", async () => {
    const t = (h = await harness());
    t.fake.launches.push(SESSION, SECOND);
    for (const id of [SESSION, SECOND])
      t.api.sessions.set(id, {
        status: "running",
        environmentId: "env_fake1",
        events: [],
        replies: [[assistant(tagged("Friday."))]],
      });
    await says(t, "r1", MEMBER, "@podstow @brainstorm pick a day");
    t.clock.now += 1000;
    await t.app.pollOnce();
    expect(posts(t)).toHaveLength(2);
    await says(t, "m1", MEMBER, "actually make it Monday");
    for (const id of [SESSION, SECOND]) does(t, [result("")], id);
    const { onDeliver } = t.fake;
    t.fake.onDeliver = (id, text) => {
      onDeliver(id, text);
      t.app.parts.groups.update((file) => ({
        ...file,
        groups: {
          [GROUP]: {
            label: "Side projects",
            claudes: { podstow: { members: [MEMBER] } },
          },
        },
      }));
    };
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
  });

  it("gives an interjecting Claude a file sent after it was asked and before it was set to interject", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    t.bridge.media.set("v1", {
      filename: "audio_1.ogg",
      bytes: Buffer.from("ogg bytes"),
    });
    await postsThen(t, async () => {
      stores(t, "v1", MEMBER, "", "audio");
      await says(t, "c1", OWNER, "@claude interject podstow on");
    });
    await tick(t);
    expect(followUps(t).at(-1)).toContain(NOTE);
    expect(followUps(t).at(-1)).toContain("audio_1.ogg");
  });

  it("goes after a request's turn with what was said while that request went in", async () => {
    const t = await asked();
    does(t, answer("Planned for Friday."));
    t.clock.now += 1000;
    await t.app.pollOnce();
    const { onDeliver } = t.fake;
    t.fake.onDeliver = (id, text) => {
      onDeliver(id, text);
      t.fake.onDeliver = onDeliver;
      stores(t, "m2", MEMBER, "said as it went in");
    };
    await says(t, "r2", MEMBER, "@podstow and book a room");
    expect(followUps(t)[0]).not.toContain("said as it went in");
    does(t, REACTS);
    await tick(t);
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain("said as it went in");
  });

  it("gives a request what was said while its files were fetched, but leaves a file sent meanwhile for later", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    does(t, REACTS);
    await tick(t);
    for (const [id, bytes] of [
      ["v1", "first note"],
      ["v2", "second note"],
    ] as const)
      t.bridge.media.set(id, {
        filename: `${id}.ogg`,
        bytes: Buffer.from(bytes),
      });
    stores(t, "v1", MEMBER, "", "audio");
    t.aws.transcribe = () => {
      t.aws.transcribe = () => Promise.resolve("and a projector");
      stores(t, "m1", MEMBER, "actually make it Monday");
      stores(t, "v2", MEMBER, "", "audio");
      return Promise.resolve("book the big room");
    };
    await says(t, "r2", MEMBER, "@podstow and book a room");
    expect(followUps(t)[0]).toContain("actually make it Monday");
    expect(followUps(t)[0]?.match(/\[audio\]/gu)).toHaveLength(1);
    does(t, answer("Booked."));
    await tick(t);
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain("v2.ogg");
    expect(followUps(t)[1]).not.toContain("actually make it Monday");
  });

  it("neither loses nor repeats it over a restart between the post and the catch-up", async () => {
    const t = await asked();
    await postsThen(t, () => says(t, "m1", MEMBER, "actually make it Monday"));
    t.clock.now += 1000;
    await t.app.pollOnce();

    const restart = () =>
      createApp(t.env, {
        aws: t.aws,
        run: t.fake.run,
        now: () => t.clock.now,
        platform: "linux",
      });
    await restart().interjectOnce();
    expect(followUps(t)).toHaveLength(1);
    expect(followUps(t)[0]).toContain("actually make it Monday");

    does(t, PASSES);
    const again = restart();
    await again.pollOnce();
    await again.interjectOnce();
    expect(followUps(t)).toHaveLength(1);
    expect(posts(t)).toHaveLength(1);
  });
});
