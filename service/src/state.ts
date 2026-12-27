// The sessions tagalong is reading, kept beside the device so a restart
// carries on. Read through its schema; written whole, atomically.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";

const quoteSchema = z.object({
  id: z.string(),
  sender: z.string(),
  content: z.string(),
});

// A message tagalong put into a session (cloud-sessions.md).
const deliverySchema = z.object({
  // The session's uuid for it, read from its user event; null until then.
  uuid: z.string().nullable().default(null),
  // A hash of the text sent, to know that user event by.
  key: z.string(),
  // The WhatsApp message an answer to it replies to.
  ask: quoteSchema.nullable().default(null),
  at: z.number(),
  // Whether its turn is over: a result listed it, the session went idle
  // after its turn began, or the session ended.
  answered: z.boolean().default(false),
  // Whether its turn began: the session did anything after its user event,
  // or a read already found the session idle with it waiting. A result that
  // lists only deliveries from before this one takes it back (relay.ts).
  started: z.boolean().default(false),
  // A delivery nobody asked for, interjecting or catching up: nobody waits on it.
  interjecting: z.boolean().default(false),
  // Whether the Claude is reminded of its request should its turn end with
  // nothing in the chat (reminding.ts): false once the Claude posted or
  // reacted after it, or was reminded, and for a reaction on an answer.
  remind: z.boolean().default(false),
  // For a reminder, the requests it is about: they keep their 👀 until its
  // turn ends.
  reminds: z.array(quoteSchema).default([]),
  // Whether it is about a held post, and asks to send it again, change it or
  // drop it.
  holds: z.boolean().default(false),
});

// What a Claude posted while the chat had said something it had not heard,
// kept back until it has heard it (#185, relay.ts).
const heldSchema = z.object({
  // In the order written.
  posts: z.array(
    z.object({
      reply: z.string().optional(),
      text: z.string(),
      // The requests it answers; none for a post nobody asked for.
      asks: z.array(quoteSchema),
      // The uuids of the requests the Claude had by then that were due a
      // reminder unless it posted.
      had: z.array(z.string()),
    }),
  ),
  // When the first was held.
  at: z.number(),
  // Whether the delivery about it has gone in, or is going in.
  told: z.boolean().default(false),
  // Whether the Claude posted something else once it had read that delivery.
  replaced: z.boolean().default(false),
  // The messages it reacted to once it had read that delivery.
  reacted: z.array(z.string()).default([]),
  // Whether it goes out at the next poll, whatever the time.
  out: z.boolean().default(false),
});

// The session's upload link (outgoing.ts): its id, when the session was last
// given it, and the files from its folder already sent or skipped.
const linkSchema = z.object({
  id: z.string(),
  given: z.number(),
  sent: z.array(z.string()).default([]),
});

// A session saved before deliveries were noted (#17): the request it waits
// on becomes a delivery whose uuid can no longer be read, keyed "".
const legacySchema = z.looseObject({
  request: quoteSchema,
  waiting: z.literal(true),
  since: z.number(),
  deliveries: z.undefined().optional(),
});

const sessionSchema = z.preprocess(
  (raw) => {
    const old = legacySchema.safeParse(raw);
    if (!old.success) return raw;
    const { request, since } = old.data;
    return { ...old.data, deliveries: [{ key: "", ask: request, at: since }] };
  },
  z.object({
    chat: z.string(),
    // The Claude the session is; "" for one from before named Claudes.
    claude: z.string().default(""),
    // The last event read, as the sessions API numbers them.
    cursor: z.string().nullable().default(null),
    // Whether tagalong still reads the session.
    waiting: z.boolean(),
    nudged: z.boolean().default(false),
    deliveries: z.array(deliverySchema).default([]),
    // None for a session from before links (#59) until its next delivery,
    // or with no bucket or link to give.
    link: linkSchema.nullable().default(null),
    // Whether the session was told that only text in <whatsapp> tags is
    // posted (#92); false for one started before, told with its next delivery.
    // An attached session starts false: its first delivery is the brief.
    tags: z.boolean().default(false),
    // Whether an owner attached it (#23), so tagalong never replaces it.
    attached: z.boolean().default(false),
    // A session not running: the reads in a row that found nothing, and
    // when it is read next (relay.ts).
    idle: z.number().default(0),
    readAt: z.number().default(0),
    // Whether the turn it is in has posted a message in the chat, and whether
    // one that did has ended with something perhaps still unheard, so a
    // catch-up may be due (catchUp in interjecting.ts).
    posted: z.boolean().default(false),
    catchUp: z.boolean().default(false),
    held: heldSchema.nullable().default(null),
    // Whether the session is still to be told that a held post went out as
    // written, since it may have been told the post had not (holding.ts).
    wentOut: z.boolean().default(false),
  }),
);

const stateSchema = z.object({
  sessions: z.record(z.string(), sessionSchema).default({}),
  // Media already given to a session, so the same photo is not sent twice.
  sentMedia: z.array(z.string()).default([]),
  // Which session each answer came from, by message id and by text (replies.ts).
  replies: z.record(z.string(), z.string()).default({}),
  // The requests showing tagalong's 👀, by eyesKey, until none of their
  // deliveries waits.
  eyes: z.array(z.string()).default([]),
  // Each chat's line labels, such as m41, and the message each stands for.
  labels: z
    .record(
      z.string(),
      z.object({
        next: z.number(),
        messages: z.record(
          z.string(),
          z.object({ id: z.string(), sender: z.string() }),
        ),
      }),
    )
    .default({}),
  // When each interjecting Claude, by threadKey, was set to interject: it hears
  // only what is said after.
  interjecting: z.record(z.string(), z.number()).default({}),
  // Each Claude's running conversation in each group, by threadKey: its
  // session, and how far into the chat it has heard (Heard in store.ts).
  threads: z
    .record(
      z.string(),
      z.object({
        session: z.string().nullable(),
        heard: z.number(),
        // Null for one saved before these were kept (#183), and for one that
        // has heard nothing.
        heardIds: z.array(z.string()).nullable().default(null),
        // The Claude's definition the session started on (versionOf).
        version: z.string().default(""),
        // A session to carry the dialogue over from, into the next one.
        carry: z.string().nullable().default(null),
      }),
    )
    .default({}),
});

export type SessionState = z.infer<typeof sessionSchema>;
export type Delivery = z.infer<typeof deliverySchema>;
export type Held = z.infer<typeof heldSchema>;
export type Link = z.infer<typeof linkSchema>;
export type Thread = State["threads"][string];

/** The key of a request that shows tagalong's 👀. */
export const eyesKey = (chat: string, id: string): string => `${chat} ${id}`;

/** Forget a request's 👀: it was taken off, or something replaced it. */
export function unsee(state: State, chat: string, id: string): void {
  const key = eyesKey(chat, id);
  state.eyes = state.eyes.filter((each) => each !== key);
}

/** The key of a Claude's conversation in a group. */
export const threadKey = (chat: string, claude: string): string =>
  `${chat} ${claude}`;
export type State = z.infer<typeof stateSchema>;

/** The session an owner attached to a Claude in a chat, if it uses one now. */
export function attachedTo(
  state: State,
  chat: string,
  claude: string,
): SessionState | undefined {
  const id = state.threads[threadKey(chat, claude)]?.session;
  const session = id == null ? undefined : state.sessions[id];
  return session?.attached === true ? session : undefined;
}

/** A state with nothing in it yet. */
export const emptyState = (): State => stateSchema.parse({});

export class StateStore {
  readonly #path: string;
  state: State;
  // Whether saves are held: the task has no device yet, or the file came
  // with the device and has not been read yet, so what is in memory must not
  // be written over it.
  held = false;

  constructor(path: string) {
    this.#path = path;
    this.state = this.#load();
  }

  #load(): State {
    return existsSync(this.#path)
      ? stateSchema.parse(JSON.parse(readFileSync(this.#path, "utf8")))
      : stateSchema.parse({});
  }

  /** Read the file again, for one that arrived with the device. */
  reload(): void {
    this.state = this.#load();
  }

  save(): void {
    if (this.held) return;
    this.state.sentMedia = this.state.sentMedia.slice(-500);
    this.state.eyes = this.state.eyes.slice(-200);
    const replies = Object.entries(this.state.replies);
    if (replies.length > 1000)
      this.state.replies = Object.fromEntries(replies.slice(-1000));
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 1), { mode: 0o600 });
    renameSync(tmp, this.#path);
  }
}
