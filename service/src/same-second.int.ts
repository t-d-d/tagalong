// WhatsApp stamps messages to the second, so one can be stored after a
// delivery read the chat with the stamp of the latest message it carried. The
// next delivery carries that one, and nothing a second time (#183).
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Harness,
  harness,
  standardGroups,
} from "../../test/app-harness.ts";
import { GROUP, MEMBER } from "../../test/bridge-db.ts";
import { answer, assistant, result } from "../../test/fake-claude-api.ts";
import { createApp } from "./app.ts";
import { payloadSchema } from "./webhook.ts";

const SESSION = "01SessionAaaaaaaaaaaaaaa";
const QUIET = 120_000;
const LATE = "said in the same second";
const PASSES = [assistant("Nothing to add."), result("Nothing to add.")];
/** A turn that posts no message, but a reaction, so its request gets no reminder (#182). */
const REACTS = answer("👍");

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** A message stored with the clock's own second, as the last one may have been. */
function stores(t: Harness, id: string, content: string, mediaType = "") {
  t.db.message({ id, sender: MEMBER, content, at: t.clock.now, mediaType });
}

/** A message a second after the last, stored and handed to the app. */
async function says(t: Harness, id: string, content: string) {
  t.clock.now += 1000;
  stores(t, id, content);
  await t.deliver({ messageId: id, sender: MEMBER, content });
}

/** What the sessions did is read, then whatever is due goes in, all within the same second. */
async function look(t: Harness) {
  await t.app.pollOnce();
  await t.app.interjectOnce();
}

const does = (t: Harness, events: unknown[]) =>
  t.api.sessions.get(SESSION)?.events.push(...events);

/** Every prompt sent, the launch's first. */
const prompts = (t: Harness) =>
  t.fake.calls.map((call) => call.prompt ?? call.options.input ?? "");

/** How many of the prompts sent hold `text`. */
const carrying = (t: Harness, text: string) =>
  prompts(t).filter((prompt) => prompt.includes(text)).length;

/** Store a message as the next follow-up goes in, after it read the chat. */
function duringNextSend(t: Harness, store: () => void) {
  const { onDeliver } = t.fake;
  t.fake.onDeliver = (id, text) => {
    t.fake.onDeliver = onDeliver;
    onDeliver(id, text);
    store();
  };
}

/** podstow, asked once and done, so what follows goes into its running session. */
async function asked(options: Parameters<typeof harness>[0] = {}) {
  const t = (h = await harness(options));
  t.fake.launches.push(SESSION);
  t.api.sessions.set(SESSION, {
    status: "running",
    environmentId: "env_fake1",
    events: [],
    replies: [],
  });
  await says(t, "r1", "@podstow plan the launch");
  return t;
}

const interjecting = {
  groups: {
    ...standardGroups,
    groups: {
      [GROUP]: {
        label: "Side projects",
        claudes: { podstow: { members: [MEMBER], interjecting: true } },
      },
    },
  },
};

describe("a message in the same second as the last one a Claude heard (#183)", () => {
  it("goes in with the next delivery after a request, once", async () => {
    const t = await asked();
    does(t, REACTS);
    await look(t);
    duringNextSend(t, () => {
      stores(t, "m1", LATE);
    });
    await says(t, "r2", "@podstow and book a room");
    expect(carrying(t, LATE)).toBe(0);

    await says(t, "r3", "@podstow well?");
    expect(prompts(t)[2]).toContain(LATE);
    expect(prompts(t)[2]).not.toContain("book a room");
    await says(t, "r4", "@podstow hello?");
    expect(prompts(t)).toHaveLength(4);
    expect(carrying(t, LATE)).toBe(1);
  });

  it("goes in with the next delivery after the one that started the session", async () => {
    const t = (h = await harness());
    t.fake.launches.push(SESSION);
    t.fake.duringLaunch = () => {
      stores(t, "m1", LATE);
      return Promise.resolve();
    };
    await says(t, "r1", "@podstow plan the launch");
    expect(carrying(t, LATE)).toBe(0);
    await says(t, "r2", "@podstow well?");
    expect(prompts(t)[1]).toContain(LATE);
    expect(prompts(t)[1]).not.toContain("plan the launch");
  });

  it("is itself a request, and is not given again", async () => {
    const t = await asked();
    does(t, REACTS);
    await look(t);
    stores(t, "r2", "@podstow and book a room");
    await t.deliver({
      messageId: "r2",
      sender: MEMBER,
      content: "@podstow and book a room",
    });
    expect(prompts(t)[1]).not.toContain("plan the launch");
    await says(t, "r3", "@podstow well?");
    expect(carrying(t, "plan the launch")).toBe(1);
    expect(carrying(t, "and book a room")).toBe(1);
  });

  it("goes in with the next delivery after an interjecting one, once", async () => {
    const t = await asked(interjecting);
    does(t, REACTS);
    await look(t);
    await says(t, "m1", "we could use the big hall");
    // The delivery goes in within the second that ends the quiet, so the late
    // one is stored with the stamp of the message it carries.
    const at = t.clock.now;
    duringNextSend(t, () => {
      t.db.message({ id: "m2", sender: MEMBER, content: LATE, at });
    });
    t.clock.now += QUIET;
    await look(t);
    expect(carrying(t, "the big hall")).toBe(1);
    expect(carrying(t, LATE)).toBe(0);

    // Someone who may ask spoke, so it starts the next one by itself.
    does(t, PASSES);
    await look(t);
    expect(prompts(t)[2]).toContain(LATE);
    does(t, PASSES);
    await look(t);
    await look(t);
    expect(prompts(t)).toHaveLength(3);
    expect(carrying(t, "the big hall")).toBe(1);
  });

  it("goes in with the next delivery after a catch-up, which does not wait out the second", async () => {
    const t = await asked();
    does(t, answer("Planned for Friday."));
    t.clock.now += 1000;
    stores(t, "m1", "actually make it Monday");
    duringNextSend(t, () => {
      stores(t, "m2", LATE);
    });
    await look(t);
    // Within the second of the message it carries.
    expect(prompts(t)[1]).toContain("make it Monday");
    expect(carrying(t, LATE)).toBe(0);

    // The next is another catch-up, still in that second.
    does(t, answer("Moved to Monday.", ""));
    await look(t);
    expect(prompts(t)[2]).toContain(LATE);
    does(t, PASSES);
    await look(t);
    await says(t, "r2", "@podstow well?");
    expect(prompts(t)).toHaveLength(4);
    expect(carrying(t, LATE)).toBe(1);
    expect(carrying(t, "make it Monday")).toBe(1);
    expect(carrying(t, "Planned for Friday.")).toBe(1);
  });

  it("goes in with the next delivery when a catch-up was fetching files as it was stored", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    t.bridge.media.set("v1", { filename: "v1.ogg", bytes: Buffer.from("ogg") });
    does(t, answer("Planned for Friday."));
    t.clock.now += 1000;
    stores(t, "v1", "", "audio");
    t.aws.transcribe = () => {
      stores(t, "m1", LATE);
      return Promise.resolve("make it Monday");
    };
    await look(t);
    expect(prompts(t)[1]).toContain("v1.ogg");
    expect(carrying(t, LATE)).toBe(0);
    await says(t, "r2", "@podstow well?");
    expect(prompts(t)[2]).toContain(LATE);
    expect(prompts(t)[2]).not.toContain("[audio]");
  });

  it("goes with a later delivery when it is a file sent after the request's own were picked", async () => {
    const t = await asked({ env: { ATTACHMENTS_BUCKET: "files" } });
    does(t, REACTS);
    await look(t);
    for (const id of ["v1", "v2"])
      t.bridge.media.set(id, { filename: `${id}.ogg`, bytes: Buffer.from(id) });
    t.clock.now += 1000;
    stores(t, "v1", "", "audio");
    t.aws.transcribe = () => {
      t.aws.transcribe = () => Promise.resolve("and a projector");
      stores(t, "m1", LATE);
      stores(t, "v2", "", "audio");
      return Promise.resolve("the big room");
    };
    stores(t, "r2", "@podstow and book a room");
    await t.deliver({
      messageId: "r2",
      sender: MEMBER,
      content: "@podstow and book a room",
    });
    expect(prompts(t)[1]).toContain(LATE);
    expect(prompts(t)[1]?.match(/\[audio\]/gu)).toHaveLength(1);
    does(t, answer("Booked."));
    await look(t);
    expect(prompts(t)[2]).toContain("v2.ogg");
    expect(prompts(t)[2]?.match(/\[audio\]/gu)).toHaveLength(1);
    expect(carrying(t, LATE)).toBe(1);
  });

  it("is still given after a restart, and a state.json from before gives nothing again", async () => {
    const t = await asked();
    does(t, REACTS);
    await look(t);
    duringNextSend(t, () => {
      stores(t, "m1", LATE);
    });
    await says(t, "r2", "@podstow and book a room");
    const restart = () =>
      createApp(t.env, {
        aws: t.aws,
        run: t.fake.run,
        now: () => t.clock.now,
        platform: "linux",
      });
    const saved = readFileSync(t.env.STATE_FILE, "utf8");
    const ask = async (id: string) => {
      t.clock.now += 1000;
      stores(t, id, "@podstow well?");
      const app = restart();
      app.onPayload(
        payloadSchema.parse({
          chatJID: GROUP,
          messageId: id,
          sender: MEMBER,
          content: "@podstow well?",
        }),
      );
      await app.settled();
      return prompts(t).at(-1) ?? "";
    };
    const next = await ask("r3");
    expect(next).toContain(LATE);
    expect(next).not.toContain("book a room");

    // As it was saved before the ids were kept beside the time.
    const old = z
      .looseObject({ threads: z.record(z.string(), z.looseObject({})) })
      .parse(JSON.parse(saved));
    for (const thread of Object.values(old.threads)) delete thread.heardIds;
    writeFileSync(t.env.STATE_FILE, JSON.stringify(old));
    const after = await ask("r4");
    expect(after).toContain("@podstow well?");
    expect(after).not.toContain("book a room");
    expect(after).not.toContain(LATE);
  });
});
