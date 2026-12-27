// A Claude's post waits while the chat has said something it has not heard
// (#185, cloud-sessions.md).
import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, harness } from "../../test/app-harness.ts";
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
const LINK = "https://uploads.example/up/";
const HELD = "Your post was not sent";
const WENT = "has gone out as you wrote it";
const CAUGHT_UP = "came in before or around your last post";
const REMINDER = "Nothing has reached the chat";
const MINUTE = 60_000;
const SILENT = [assistant("Leaving it."), result("Leaving it.")];
const FAILS = { ...result(""), subtype: "error_during_execution" };
/** A result that lists only these messages. */
const lists = (...uuids: string[]) => ({
  ...result(""),
  user_message_uuids: uuids,
});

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
async function tick(t: Harness, ms = 1000, app = t.app) {
  t.clock.now += ms;
  await app.pollOnce();
  await app.interjectOnce();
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
const posts = (t: Harness) => t.bridge.sent.map((sent) => sent.message);
const eyes = (t: Harness, id = "r1") =>
  t.bridge.reactions
    .filter((each) => each.message_id === id)
    .map((each) => each.emoji);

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

const restart = (t: Harness) =>
  createApp(t.env, {
    aws: t.aws,
    run: t.fake.run,
    now: () => t.clock.now,
    platform: "linux",
  });

/** podstow, asked once, its session working on it. */
async function asked(options: Parameters<typeof harness>[0] = {}) {
  const t = (h = await harness(options));
  t.fake.launches.push(SESSION);
  running(t, SESSION);
  await says(t, "r1", MEMBER, "@podstow plan the launch for Friday");
  return t;
}

/** podstow's answer to its one request, held for what Ollie said, the delivery about it in. */
async function held(options: Parameters<typeof harness>[0] = {}) {
  const t = await asked(options);
  await says(t, "m1", MEMBER, "actually make it Monday");
  does(t, answer("Planned for Friday."));
  await tick(t);
  expect(posts(t)).toEqual([]);
  expect(followUps(t)).toHaveLength(1);
  return t;
}

/** podstow's post from background work, which nobody asked for, held the same way. */
async function heldUnasked(options: Parameters<typeof harness>[0] = {}) {
  const t = await asked(options);
  does(t, answer("👍"));
  await tick(t);
  await says(t, "m1", MEMBER, "we dropped the launch");
  does(t, selfAnswer("The launch page is up."));
  await tick(t);
  expect(posts(t)).toEqual([]);
  expect(followUps(t)).toHaveLength(1);
  return t;
}

describe("holding a post when the chat has moved on (#185)", () => {
  it("sends the Claude what it missed instead of the post, and posts its answer to that", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    await says(t, "s1", STRANGER, "Tuesday suits me");
    does(t, answer("Planned for Friday."));
    await tick(t);
    expect(posts(t)).toEqual([]);
    expect(followUps(t)).toHaveLength(1);
    const [text = ""] = followUps(t);
    expect(text).toContain("Ollie (may ask you): actually make it Monday");
    expect(text).toContain("Sam (may not ask you): Tuesday suits me");
    expect(text).toContain(HELD);
    expect(text).toContain("Planned for Friday.");
    expect(text).not.toContain("Nobody asked you");
    expect(eyes(t)).toEqual(["👀"]);

    does(t, answer("Planned for Monday."));
    await tick(t);
    await tick(t, 10 * MINUTE);
    expect(posts(t)).toEqual(["*podstow:* Planned for Monday."]);
    expect(eyes(t)).toEqual(["👀", ""]);
    // Nothing is still unheard, and the request was answered.
    expect(followUps(t)).toHaveLength(1);
    // Nothing it was given is repeated.
    await says(t, "r2", MEMBER, "@podstow thanks, and the venue?");
    expect(followUps(t)[1]).not.toContain("actually make it Monday");
  });

  it("posts at once when nothing is unheard, or only commands, Claudes' answers and people who may not ask", async () => {
    const t = await asked();
    does(t, [assistant(tagged("On it."))]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* On it."]);
    await says(t, "s1", STRANGER, "make it Tuesday");
    stores(t, "c1", MEMBER, "@claude help");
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
    expect(posts(t).at(-1)).toBe("*podstow:* Planned for Friday.");
    expect(followUps(t)).toEqual([]);
  });

  it("never holds a reaction", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("👍"));
    await tick(t);
    expect(eyes(t)).toEqual(["👀", "👍"]);
    expect(followUps(t)).toEqual([]);
  });

  it("holds a post from a turn the session started by itself", async () => {
    const t = await heldUnasked();
    expect(followUps(t)[0]).toContain("we dropped the launch");
    does(t, answer("The page is up, but you dropped the launch.", ""));
    await tick(t);
    expect(posts(t)).toEqual([
      "*podstow:* The page is up, but you dropped the launch.",
    ]);
  });

  it("posts the response at once, whatever was said since, and then catches the Claude up", async () => {
    const t = await held();
    await says(t, "m2", MEMBER, "no, Wednesday");
    does(t, answer("Planned for Monday."));
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Monday."]);
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain("no, Wednesday");
    expect(followUps(t)[1]).toContain(CAUGHT_UP);
  });

  it("holds a later post again once the response's turn is over", async () => {
    const t = await held();
    does(t, answer("Planned for Monday."));
    await tick(t);
    await says(t, "m2", MEMBER, "no, Wednesday");
    does(t, selfAnswer("Room booked for Monday."));
    await tick(t);
    expect(posts(t)).toHaveLength(1);
    expect(followUps(t)[1]).toContain(HELD);
  });

  it("drops a post nobody asked for when the Claude posts nothing in response", async () => {
    const t = await heldUnasked();
    does(t, SILENT);
    await tick(t);
    await tick(t, 10 * MINUTE);
    expect(posts(t)).toEqual([]);
    expect(followUps(t)).toHaveLength(1);
  });

  it("posts an answer to a request as written when the Claude posts nothing in response", async () => {
    const t = await held();
    does(t, SILENT);
    await tick(t);
    expect(t.bridge.sent).toEqual([
      expect.objectContaining({
        message: "*podstow:* Planned for Friday.",
        quoted_message_id: "r1",
      }),
    ]);
    expect(eyes(t)).toEqual(["👀", ""]);
    await tick(t, 10 * MINUTE);
    expect(posts(t)).toHaveLength(1);
    expect(followUps(t)).toHaveLength(1);
  });

  it("does the same when the response's turn ends with no result", async () => {
    const t = await held();
    does(t, [assistant("Leaving it.")]);
    sessionOf(t).status = "idle";
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
  });

  it("posts background work's answer to an earlier request as written too", async () => {
    const t = await asked();
    does(t, answer("👍"));
    await tick(t);
    await says(t, "m1", MEMBER, "any news?");
    does(t, selfAnswer("The build is done.", labelOf(t, "r1")));
    await tick(t);
    does(t, SILENT);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* The build is done."]);
  });

  it("posts as written an answer to a request the Claude's session before update was asked", async () => {
    const t = await asked();
    does(t, answer("👍"));
    await tick(t);
    await says(t, "c1", OWNER, "@claude update podstow");
    t.fake.launches.push(SECOND);
    running(t, SECOND);
    await says(t, "r2", MEMBER, "@podstow carry on");
    does(t, answer("👍"), SECOND);
    await tick(t);
    await says(t, "m1", MEMBER, "any news?");
    does(t, selfAnswer("Planned.", labelOf(t, "r1")), SECOND);
    await tick(t);
    expect(followUps(t).at(-1)).toContain(HELD);
    does(t, SILENT, SECOND);
    await tick(t);
    expect(posts(t).at(-1)).toBe("*podstow:* Planned.");
  });

  it("drops an answer when the Claude reacts to the request instead, and not for a reaction before it read the delivery", async () => {
    const t = await held();
    does(t, answer("👍", labelOf(t, "r1")));
    await tick(t);
    await tick(t, 10 * MINUTE);
    expect(posts(t)).toEqual([]);
    expect(eyes(t)).toEqual(["👀", "👍"]);
    await h?.close();

    const u = await asked();
    await says(u, "m1", MEMBER, "actually make it Monday");
    does(u, [assistant(tagged("Planned for Friday.")), ...answer("👍")]);
    await tick(u);
    does(u, SILENT);
    await tick(u);
    expect(posts(u)).toEqual(["*podstow:* Planned for Friday."]);
  });

  it("joins what the Claude posts before it reads the delivery, and sends them in order, once each", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [assistant(`${tagged("One.")}\n${tagged("Two.")}`)]);
    t.clock.now += 1000;
    await t.app.pollOnce();
    does(t, [assistant(tagged("Three."))]);
    await tick(t);
    expect(posts(t)).toEqual([]);
    expect(followUps(t)).toHaveLength(1);
    does(t, SILENT);
    await tick(t);
    await tick(t, 10 * MINUTE);
    expect(posts(t)).toEqual([
      "*podstow:* One.",
      "*podstow:* Two.",
      "*podstow:* Three.",
    ]);
  });

  it("joins a post after the delivery went in when a result shows an earlier turn wrote it", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [assistant(tagged("One."))]);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    does(t, [assistant(tagged("Two.")), lists("u1")]);
    await tick(t);
    expect(posts(t)).toEqual([]);
    expect(eyes(t)).toEqual(["👀"]);
    does(t, [assistant("Leaving it."), lists("u2")]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* One.", "*podstow:* Two."]);
  });

  it("does not lose the held post when only a later read shows an earlier turn wrote the next one", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [assistant(tagged("One."))]);
    await tick(t);
    does(t, [assistant(tagged("Two."))]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Two."]);
    does(t, [lists("u1")]);
    await tick(t);
    does(t, [assistant("Leaving it."), lists("u2")]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Two.", "*podstow:* One."]);
  });

  it("posts as written after 2 minutes, and tells the session so", async () => {
    const t = await held();
    await tick(t, MINUTE);
    expect(posts(t)).toEqual([]);
    expect(eyes(t)).toEqual(["👀"]);
    await tick(t, MINUTE);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    expect(eyes(t)).toEqual(["👀", ""]);
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain(WENT);
    does(t, SILENT);
    await tick(t);
    await tick(t, 10 * MINUTE);
    expect(posts(t)).toHaveLength(1);
    expect(followUps(t)).toHaveLength(2);
  });

  it("keeps the 2 minutes while the session is read less often, and takes the time from HOLD_MS", async () => {
    const t = await asked({ env: { HOLD_MS: "10000" } });
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("Planned for Friday."));
    sessionOf(t).status = "idle";
    await tick(t);
    await tick(t);
    expect(posts(t)).toEqual([]);
    await tick(t, 9000);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
  });

  it("prefers a response already written when the 2 minutes pass", async () => {
    const t = await held();
    does(t, answer("Planned for Monday."));
    await tick(t, 5 * MINUTE);
    expect(posts(t)).toEqual(["*podstow:* Planned for Monday."]);
    expect(followUps(t)).toHaveLength(1);
  });

  it("posts a correction at once after the 2 minutes, though more was said", async () => {
    const t = await held();
    await tick(t, 2 * MINUTE);
    await says(t, "m2", MEMBER, "no, Wednesday");
    does(t, answer("Make that Monday."));
    await tick(t);
    expect(posts(t)).toEqual([
      "*podstow:* Planned for Friday.",
      "*podstow:* Make that Monday.",
    ]);
  });

  it("posts it when 2 minutes pass before the delivery goes in, and then only catches the Claude up", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("Planned for Friday."));
    t.clock.now += 1000;
    await t.app.pollOnce();
    t.clock.now += 2 * MINUTE;
    sessionOf(t).status = "idle";
    await t.app.pollOnce();
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    expect(followUps(t)[0]).toContain(CAUGHT_UP);
    expect(followUps(t)[0]).toContain("actually make it Monday");
  });

  it("sends no delivery about a post that is going out when the 2 minutes pass", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("Planned for Friday."));
    t.clock.now += 1000;
    await t.app.pollOnce();
    const { bridge } = t.app.parts;
    const send = bridge.send.bind(bridge);
    vi.spyOn(bridge, "send").mockImplementation(async (...args) => {
      await t.app.interjectOnce();
      await send(...args);
    });
    t.clock.now += 2 * MINUTE;
    await t.app.pollOnce();
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    expect(followUps(t).join("\n")).not.toContain(HELD);
  });

  it("does not lose the held post when the read that shows an earlier turn wrote the next one brings another, and more was said", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [assistant(tagged("One."))]);
    await tick(t);
    does(t, [assistant(tagged("Two."))]);
    await tick(t);
    await says(t, "m2", MEMBER, "no, Wednesday");
    does(t, [assistant(tagged("Three.")), lists("u1")]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Two."]);
    does(t, [assistant("Leaving it."), lists("u2")]);
    await tick(t);
    expect(posts(t)).toEqual([
      "*podstow:* Two.",
      "*podstow:* One.",
      "*podstow:* Three.",
    ]);
  });

  it("holds nothing for a Claude taken out of the chat while its session is read", async () => {
    const t = await asked();
    const { bridge } = t.app.parts;
    const send = bridge.send.bind(bridge);
    const spy = vi.spyOn(bridge, "send");
    spy.mockImplementationOnce(async (...args) => {
      await send(...args);
      await says(t, "m1", OWNER, "actually make it Monday");
      await says(t, "c1", OWNER, "@claude remove podstow");
    });
    does(t, [assistant(`${tagged("One.")}\n${tagged("Two.")}`)]);
    await tick(t);
    expect(t.app.parts.state.state.sessions[SESSION]?.held).toBeNull();
  });

  it("posts at once when the chat cannot be read to see what is unheard", async () => {
    const t = await asked();
    vi.spyOn(t.app.parts.store, "since").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    does(t, [assistant(tagged("Planned for Friday."))]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    expect(t.lines).toContainEqual(
      expect.objectContaining({ level: "warn", event: "hold-failed" }),
    );
  });

  it("gives no notice of no reply when the session ends with an answer to a reminder held", async () => {
    const t = await asked();
    does(t, [assistant("Planned for Friday."), result("Planned for Friday.")]);
    await tick(t);
    expect(followUps(t)[0]).toContain(REMINDER);
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [assistant(tagged("Planned for Friday.", labelOf(t, "r1")))]);
    await tick(t);
    expect(posts(t)).toEqual([]);
    sessionOf(t).status = "archived";
    await tick(t);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    expect(eyes(t)).toEqual(["👀", ""]);
  });

  it("takes the 👀 off when the response replaces a held post and no reminder was due", async () => {
    const t = await asked();
    does(t, [assistant(tagged("On it."))]);
    await tick(t);
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("Planned for Friday."));
    await tick(t);
    expect(eyes(t)).toEqual(["👀"]);
    does(t, answer("Planned for Monday."));
    await tick(t);
    expect(posts(t).at(-1)).toBe("*podstow:* Planned for Monday.");
    expect(eyes(t)).toEqual(["👀", ""]);
    await h?.close();

    // The same when the session ends before that turn does.
    const u = await asked();
    does(u, [assistant(tagged("On it."))]);
    await tick(u);
    await says(u, "m1", MEMBER, "actually make it Monday");
    does(u, answer("Planned for Friday."));
    await tick(u);
    does(u, [assistant(tagged("Planned for Monday."))]);
    await tick(u);
    sessionOf(u).status = "archived";
    await tick(u);
    expect(eyes(u)).toEqual(["👀", ""]);
  });

  it("reads again after a restart what followed the turn that let a held post go", async () => {
    const t = await held();
    does(t, [...SILENT, ...selfAnswer("The build is done.")]);
    const { bridge } = t.app.parts;
    const react = bridge.react.bind(bridge);
    let saved: unknown;
    vi.spyOn(bridge, "react").mockImplementationOnce(async (...args) => {
      // As it stands once the held post is out, and before the rest is read.
      saved = t.stateFile();
      await react(...args);
    });
    await tick(t);
    writeFileSync(t.env.STATE_FILE, JSON.stringify(saved));
    t.bridge.sent.length = 0;
    await tick(t, 1000, restart(t));
    expect(posts(t)).toEqual(["*podstow:* The build is done."]);
  });

  it("posts it when the delivery cannot go in", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("Planned for Friday."));
    t.fake.during = () => {
      t.fake.during = undefined;
      return Promise.reject(new Error("no CLI"));
    };
    await tick(t);
    await tick(t);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    expect(eyes(t)).toEqual(["👀", ""]);
    expect(t.lines).toContainEqual(
      expect.objectContaining({ level: "warn", event: "hold-failed" }),
    );
    // It may have arrived all the same, so the session is told.
    expect(followUps(t)).toHaveLength(2);
    expect(followUps(t)[1]).toContain(WENT);
  });

  it("posts it when the delivery's turn fails, asked for or not", async () => {
    const t = await heldUnasked();
    does(t, [FAILS]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* The launch page is up."]);
  });

  it("posts it when the session ends, with no notice that it left no reply, and starts no new session", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, [assistant(tagged("Planned for Friday."))]);
    await tick(t);
    sessionOf(t).status = "archived";
    await tick(t);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    expect(eyes(t)).toEqual(["👀", ""]);
    await h?.close();

    // Found gone by the delivery itself.
    const u = await asked();
    await says(u, "m1", MEMBER, "actually make it Monday");
    does(u, answer("Planned for Friday."));
    u.fake.followUps.set(SESSION, "archived");
    await tick(u);
    sessionOf(u).status = "archived";
    await tick(u);
    expect(posts(u)).toEqual(["*podstow:* Planned for Friday."]);
    expect(
      u.fake.calls.filter((call) => call.command === u.env.PYTHON),
    ).toHaveLength(1);
  });

  it("posts it when the session was deleted", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("Planned for Friday."));
    t.fake.followUps.set(SESSION, "archived");
    t.clock.now += 1000;
    await t.app.pollOnce();
    t.api.sessions.delete(SESSION);
    await t.app.interjectOnce();
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
  });

  it("posts it on update, and tells the old session so it does not post it again", async () => {
    const t = await held();
    await says(t, "c1", OWNER, "@claude update podstow");
    await tick(t);
    expect(posts(t).filter((post) => post.startsWith("*podstow:*"))).toEqual([
      "*podstow:* Planned for Friday.",
    ]);
    expect(followUps(t)[1]).toContain(WENT);
  });

  it.each(["fresh podstow", "remove podstow", "stop"])(
    "drops it on %s, with no reminder",
    async (command) => {
      const t = await held();
      await says(t, "c1", OWNER, `@claude ${command}`);
      expect(eyes(t)).toEqual(["👀", ""]);
      if (command !== "fresh podstow")
        await says(t, "c2", OWNER, "@claude add podstow");
      does(t, SILENT);
      await tick(t);
      await tick(t, 10 * MINUTE);
      expect(posts(t).filter((post) => post.startsWith("*podstow:*"))).toEqual(
        [],
      );
      expect(followUps(t)).toHaveLength(1);
    },
  );

  it("sends no delivery about a post fresh dropped while its files were fetched", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    t.bridge.media.set("v1", {
      filename: "audio_1.ogg",
      bytes: Buffer.from("ogg bytes"),
    });
    stores(t, "v1", MEMBER, "", "audio");
    t.aws.transcribe = async () => {
      await says(t, "c1", OWNER, "@claude fresh podstow");
      return "make it Monday";
    };
    does(t, answer("Planned for Friday."));
    await tick(t);
    await tick(t);
    expect(followUps(t)).toEqual([]);
  });

  it("carries the files people sent, as a catch-up would", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    t.bridge.media.set("v1", {
      filename: "audio_1.ogg",
      bytes: Buffer.from("ogg bytes"),
    });
    stores(t, "v1", MEMBER, "", "audio");
    does(t, answer("Planned for Friday."));
    await tick(t);
    expect(followUps(t)[0]).toContain(HELD);
    expect(followUps(t)[0]).toContain("audio_1.ogg");
  });

  it("counts holds toward INTERJECT_PER_HOUR and not MAX_PER_HOUR, and past the limit posts at once", async () => {
    const t = await held({
      env: { INTERJECT_PER_HOUR: "1", MAX_PER_HOUR: "2" },
    });
    does(t, answer("Planned for Monday."));
    await tick(t);
    await says(t, "m2", MEMBER, "no, Wednesday");
    does(t, selfAnswer("Room booked."));
    await tick(t);
    expect(posts(t).at(-1)).toBe("*podstow:* Room booked.");
    expect(followUps(t)).toHaveLength(1);
    // The second and last turn MAX_PER_HOUR allows still goes.
    await says(t, "r2", MEMBER, "@podstow well?");
    expect(followUps(t)).toHaveLength(2);
  });

  it("keeps files uploaded with a held post until a post goes out", async () => {
    const t = await asked({
      env: { ATTACHMENTS_BUCKET: "files", UPLOAD_LINK: LINK },
    });
    const { link } = Object.values(t.app.parts.state.state.sessions)[0] ?? {};
    if (link == null) throw new Error("no link");
    await says(t, "m1", MEMBER, "actually make it Monday");
    await t.aws.putObject(
      "files",
      `outgoing/${link.id}/plan.png`,
      Buffer.from("png"),
      "image/png",
    );
    does(t, [assistant(tagged("Planned.")), ...answer("👍", labelOf(t, "r1"))]);
    await tick(t);
    expect(t.bridge.sent).toEqual([]);
    does(t, answer("Planned for Monday."));
    await tick(t);
    expect(t.bridge.sent.map((sent) => sent.media_path !== undefined)).toEqual([
      false,
      true,
    ]);
  });

  it("sends no reminder while an answer is held, and reminds of a later request the held post could not answer", async () => {
    const t = await held();
    await tick(t);
    await says(t, "r2", MEMBER, "@podstow and book a room");
    does(t, [lists("u2", "u3")]);
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    const reminders = followUps(t).filter((text) => text.includes(REMINDER));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toContain(`[${labelOf(t, "r2")}]`);
    expect(reminders[0]).not.toContain(`[${labelOf(t, "r1")}]`);
    expect(eyes(t, "r2")).toEqual(["👀"]);
  });

  it("neither loses it nor sends it twice over a restart, and keeps the time it was held", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    does(t, answer("Planned for Friday."));
    t.clock.now += 1000;
    await t.app.pollOnce();
    // Before the delivery about it, and after.
    await tick(t, MINUTE, restart(t));
    expect(posts(t)).toEqual([]);
    expect(followUps(t)).toHaveLength(1);
    await tick(t, MINUTE, restart(t));
    expect(posts(t)).toEqual(["*podstow:* Planned for Friday."]);
    await tick(t, MINUTE, restart(t));
    expect(posts(t)).toHaveLength(1);
    expect(followUps(t)).toHaveLength(2);
  });

  it("logs none of its text", async () => {
    const t = await held();
    await tick(t, 2 * MINUTE);
    expect(t.lines).toContainEqual(
      expect.objectContaining({ event: "post-held", session: SESSION }),
    );
    expect(t.lines).toContainEqual(
      expect.objectContaining({ event: "post-held-sent", posts: 1 }),
    );
    expect(t.raw.join("\n")).not.toContain("Planned for Friday");
    expect(t.raw.join("\n")).not.toContain("make it Monday");
  });

  it("posts at once what a session update replaced goes on to write", async () => {
    const t = await asked();
    await says(t, "m1", MEMBER, "actually make it Monday");
    await says(t, "c1", OWNER, "@claude update podstow");
    does(t, answer("Planned for Friday."));
    await tick(t);
    expect(posts(t)).toContain("*podstow:* Planned for Friday.");
    expect(followUps(t)).toEqual([]);
  });

  it("holds one Claude's post and not another's", async () => {
    const t = (h = await harness());
    t.fake.launches.push(SESSION, SECOND);
    running(t, SESSION);
    running(t, SECOND);
    await says(t, "r1", MEMBER, "@podstow @brainstorm pick a day");
    await says(t, "m1", MEMBER, "not a Friday");
    does(t, answer("Friday."));
    does(t, [selfStarted("")], SECOND);
    await tick(t);
    expect(followUps(t)).toHaveLength(1);
    does(t, answer("Monday."));
    await tick(t);
    expect(posts(t)).toEqual(["*podstow:* Monday."]);
    // brainstorm has still to answer.
    expect(eyes(t)).toEqual(["👀"]);
  });
});
