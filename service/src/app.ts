// The parts wired together. main.ts runs it for real; the integration tier
// runs it against loopback fakes.
import type { Server } from "node:http";
import { allowed } from "./access.ts";
import type { Aws } from "./aws.ts";
import { Bridge, bridgeToken } from "./bridge.ts";
import { ClaudeApi } from "./claude-api.ts";
import { Cloud } from "./cloud.ts";
import { commandIn, mayRun, runCommand } from "./commands.ts";
import { type Env, cliEnv } from "./env.ts";
import { GroupsStore, claudesOf, parseOwners } from "./groups.ts";
import { ReadError, errorFields, log } from "./log.ts";
import { askAboutHeld, dropHeld } from "./holding.ts";
import { catchUp, interject, mustHold } from "./interjecting.ts";
import { Login } from "./login.ts";
import { People, userPart } from "./people.ts";
import { poll } from "./relay.ts";
import {
  type Request,
  handleRequest,
  repliedTo,
  tellInterjecting,
} from "./requests.ts";
import { remind } from "./reminding.ts";
import { type Runner, Serial } from "./run.ts";
import { type DeviceState, ensureDevice } from "./seed.ts";
import { StateStore, threadKey, unsee } from "./state.ts";
import { WhatsAppStore } from "./store.ts";
import { type Payload, webhookServer } from "./webhook.ts";
import { addressed, reactedTo } from "./addressing.ts";

export interface AppDeps {
  aws: Aws | undefined;
  run: Runner;
  now: () => number;
  platform: NodeJS.Platform;
}

export function createApp(env: Env, { aws, run, now, platform }: AppDeps) {
  const cli = new Serial(); // one CLI at a time (claude-login.md)
  const requests = new Serial();
  const commands = new Serial(); // commands never wait behind a session launch

  const login = new Login({ env, aws, run, now, platform });
  const store = new WhatsAppStore(env.BRIDGE_STORE);
  const people = new People(store);
  const groups = new GroupsStore(env.GROUPS_FILE, parseOwners(env.OWNERS));
  // Read once, so the state is held exactly when the device starts as waiting.
  const devicePresent = store.present();
  const state = new StateStore(env.STATE_FILE);
  // A task with no device saves nothing (#139). The poll saves on every
  // pass, and an empty state.json written before the seed arrives would be
  // kept over the seed's own; one written while the seed unpacks would
  // overwrite it. With no device, nothing reaches the service that changes
  // the state, so holding loses nothing.
  state.held = !devicePresent;
  const api = new ClaudeApi(
    env.CLAUDE_API_BASE,
    () => login.accessToken(),
    () => login.orgUuid(),
  );
  const cloud = new Cloud(env, login, run);
  const token = () => bridgeToken(env.BRIDGE_STORE, env.WHATSAPP_BRIDGE_TOKEN);
  const bridge = new Bridge(
    env.BRIDGE_URL,
    token,
    (user) => people.toJid(user),
    (user) => people.self.has(userPart(user)),
  );

  const seen = new Set<string>();
  const recent: number[] = [];
  // Sessions with a message on its way in, which the relay leaves alone.
  const sending = new Set<string>();
  // Sessions being read now, which a reminder waits for (reminding.ts).
  const reading = new Set<string>();
  // Requests whose deliveries are still going in, whose 👀 stays (relay.ts).
  const asking = new Set<string>();
  // Requests to each Claude not yet in its session, which a catch-up waits for (interjecting.ts).
  const requested = new Map<string, number>();
  // Interjecting deliveries, catch-ups and held posts in the last hour, and the threads at the limit (interjecting.ts).
  const interjected = new Map<string, number[]>();
  const capped = new Set<string>();
  const requestDeps = {
    env,
    groups,
    people,
    store,
    bridge,
    cloud,
    api,
    state,
    aws,
    cli,
    now,
    recent,
    sending,
    asking,
  };
  // Whether the last read of the people failed. The device check, every 30
  // seconds, reads them again until one succeeds.
  let peopleFailed = false;
  /** Read the people. A failure is logged, never thrown, so nothing stops on it. */
  function readPeople(): void {
    try {
      people.refresh();
      peopleFailed = false;
    } catch (error) {
      peopleFailed = true;
      log.warn("loop-failed", { loop: "people", ...errorFields(error) });
    }
  }
  let device: DeviceState = devicePresent ? "present" : "waiting";
  if (device === "present") readPeople();
  // Work started by a message, for tests to wait on.
  let pending: Promise<unknown> = Promise.resolve();
  // The latest line a command sent into a session, queued with deliveries.
  let telling: Promise<unknown> = Promise.resolve();

  function onPayload(payload: Payload): void {
    if (payload.messageId !== "") {
      if (seen.has(payload.messageId)) return;
      seen.add(payload.messageId);
      if (seen.size > 2000) seen.delete(seen.values().next().value ?? "");
    }
    const incoming = {
      chat: payload.chatJID,
      sender: payload.sender,
      messageId: payload.messageId,
      content: payload.content,
      mentioned: payload.mentionedJids ?? [],
    };
    const { config } = groups;
    const group = config.groups.get(payload.chatJID);
    // A command is never a request, whoever sends it (who-can-use-it.md).
    const command =
      payload.isFromMe || payload.eventType === "reaction"
        ? null
        : commandIn(payload.content, people.self);
    if (command !== null) {
      const deps = {
        groups,
        people,
        store,
        state,
        api,
        bridge,
        now,
        // Queued with deliveries, so the next command never waits behind a
        // session launch, and a delivery never goes in beside it.
        tell: (chat: string, claude: string, on: boolean) => {
          telling = requests.run(() =>
            tellInterjecting(chat, claude, on, requestDeps),
          );
        },
        drop: (chat: string, claudes: string[]) =>
          dropHeld(chat, claudes, requestDeps),
      };
      if (mayRun(incoming, deps)) {
        pending = commands
          .run(() => runCommand(incoming, command, deps))
          .catch((error: unknown) => {
            log.error("command-failed", {
              verb: command.verb,
              ...errorFields(error),
            });
          });
      } else if (group !== undefined) {
        log.info("command-ignored", { verb: command.verb, group: group.label });
      }
      return;
    }
    // Nothing is logged about a chat with no Claudes: this account is in other groups too.
    if (group === undefined) return;
    // A reaction asks only about a Claude's latest answer, which then stands
    // in for the request message: it carries the 👀 and takes the reply.
    const reaction = reactedTo(payload, store);
    const asked = addressed(
      payload,
      group.claudes,
      new Set(config.claudes.keys()),
      people.self,
      reaction?.claude ?? repliedTo(payload, { store, state }),
    );
    log.info("message", {
      group: group.label,
      claudes: asked.claudes.length,
      chars: payload.content.length,
    });
    if (asked.claudes.length === 0 && !asked.bare && asked.missing.length === 0)
      return;
    // Each Claude answers only the people allowed to ask it here.
    const may = (claude: string) =>
      allowed(config, group, claude, people, payload.sender);
    const askable = group.claudes.filter(may);
    const turns = asked.claudes.filter(may);
    if (turns.length < asked.claudes.length || askable.length === 0)
      log.info("request-ignored", {
        why: "not-a-member",
        group: group.label,
        claudes: asked.claudes.length - turns.length,
      });
    if (askable.length === 0) return;
    const quote = {
      id: payload.messageId,
      sender: payload.sender,
      content: payload.content,
    };
    if (asked.claudes.length === 0) {
      const here = askable.map((name) => `@${name}`).join(", ");
      const text =
        asked.missing.length > 0
          ? `${asked.missing.map((name) => `@${name}`).join(", ")} isn't here. You can ask: ${here}. An owner can add one with @claude add <name>.`
          : `Ask one of us by name: ${here}.`;
      pending = requests
        .run(() => bridge.send(payload.chatJID, text, quote))
        .catch((error: unknown) => {
          log.warn("bridge-unreachable", errorFields(error));
        });
      return;
    }
    if (turns.length === 0) return;
    const claudes = claudesOf(config, group).filter((claude) =>
      turns.includes(claude.name),
    );
    const request: Request =
      reaction === undefined
        ? {
            id: payload.messageId,
            sender: payload.sender,
            content: payload.content,
          }
        : {
            id: reaction.answer.id,
            sender: reaction.answer.sender,
            content: reaction.answer.content,
            reaction: payload.reactionEmoji ?? "",
          };
    const count = (by: number) => {
      for (const { name } of claudes) {
        const key = threadKey(payload.chatJID, name);
        requested.set(key, (requested.get(key) ?? 0) + by);
      }
    };
    count(1);
    pending = requests
      .run(() =>
        handleRequest(payload, request, claudes, group, requestDeps).finally(
          () => {
            count(-1);
          },
        ),
      )
      .catch(async (error: unknown) => {
        log.error("request-failed", {
          group: group.label,
          ...errorFields(error),
        });
        // The ⚠️ replaces the 👀, and stays.
        unsee(state.state, payload.chatJID, request.id);
        await bridge
          .react(payload.chatJID, request, "⚠️")
          .catch(() => undefined);
      });
  }

  // The files that came with the device and have not yet been read. The
  // device check reads each again until it succeeds.
  let groupsPending = false;
  let statePending = false;
  /**
   * Read the groups, the state and the people that came with the device.
   * Each read runs even when the one before it throws: the empty state would
   * otherwise be saved over the seeded state.json. The state is not saved
   * until its file has been read. A read that succeeds is not run again, so
   * it never undoes what has changed since. When both reads fail, the first
   * error is thrown and the second is logged, so neither is hidden. Each is
   * labelled with the read that failed, so the two lines can be told apart.
   */
  function readSeeded(): void {
    const errors: unknown[] = [];
    try {
      if (groupsPending) {
        groups.reload();
        groupsPending = false;
      }
    } catch (error) {
      errors.push(new ReadError("groups", error));
    }
    try {
      if (statePending) {
        state.reload();
        statePending = false;
        state.held = false;
      }
    } catch (error) {
      errors.push(new ReadError("state", error));
    }
    readPeople();
    const [first, ...rest] = errors;
    for (const error of rest)
      log.warn("loop-failed", { loop: "device", ...errorFields(error) });
    if (errors.length > 0) throw first;
  }

  // The device loop fires every 30 seconds whether the last check is done or
  // not. A second check during a seed would find the store in place, call it
  // present and start saving before the seeded state.json is read (#139).
  let checking: Promise<DeviceState> | undefined;
  const checkDevice = (): Promise<DeviceState> =>
    (checking ??= checkDeviceOnce().finally(() => {
      checking = undefined;
    }));

  async function checkDeviceOnce(): Promise<DeviceState> {
    if (device === "present" || device === "seeded") {
      if (groupsPending || statePending) readSeeded();
      else if (peopleFailed) readPeople();
      return device;
    }
    device = await ensureDevice({
      storeDir: env.BRIDGE_STORE,
      groupsFile: env.GROUPS_FILE,
      stateFile: env.STATE_FILE,
      aws,
      bucket: env.ATTACHMENTS_BUCKET,
      key: env.SEED_KEY,
      run,
      env: cliEnv(env),
    });
    if (device === "present") {
      state.held = false;
      readPeople();
    }
    if (device === "seeded") {
      groupsPending = true;
      statePending = true;
      state.held = true;
      readSeeded();
    }
    return device;
  }

  /** One line every few minutes; the heartbeat alarm counts the connected ones (alerting.md). */
  async function heartbeat(): Promise<string> {
    let bridgeState =
      device === "present" || device === "seeded"
        ? "unreachable"
        : "waiting-for-device";
    if (bridgeState === "unreachable") {
      try {
        bridgeState = (await bridge.connected()) ? "connected" : "disconnected";
      } catch (error) {
        log.warn("bridge-unreachable", errorFields(error));
      }
    }
    const waiting = Object.values(state.state.sessions).filter(
      (session) => session.waiting,
    ).length;
    log.info("heartbeat", {
      bridge: bridgeState,
      groups: groups.config.groups.size,
      waiting,
    });
    return bridgeState;
  }

  const pollOnce = () =>
    poll({
      api,
      bridge,
      groups,
      state,
      store,
      now,
      sending,
      reading,
      asking,
      holdMs: env.HOLD_MS,
      mustHold: (id, session) =>
        mustHold(id, session, { ...requestDeps, interjected }),
      ...(env.ATTACHMENTS_BUCKET === undefined || aws === undefined
        ? {}
        : {
            files: {
              aws,
              bucket: env.ATTACHMENTS_BUCKET,
              outboxDir: env.OUTBOX_DIR,
            },
          }),
    });
  // In turn with direct asks, so the two never deliver into one session at
  // once. A look still waiting or running is not queued again.
  let interjecting: Promise<void> | undefined;
  const interjectOnce = () =>
    (interjecting ??= requests
      .run(async () => {
        const deps = { ...requestDeps, interjected, capped, requested };
        // First: a held post waits for its delivery, and a reminder for both.
        await askAboutHeld(deps);
        // Then a session due a reminder is busy, so nothing else goes in.
        await remind({ ...deps, reading });
        await catchUp(deps);
        await interject(deps);
      })
      .finally(() => {
        interjecting = undefined;
      }));
  const keepFresh = () => cli.run(() => login.keepFresh());

  async function start(): Promise<Server> {
    // Nothing at start may stop the service: a crash loop would roll the
    // deploy back, and the heartbeat and alarms say what is wrong.
    await cli
      .run(() => login.restore())
      .catch((error: unknown) => {
        log.error("login-missing", {
          why: "the stored login cannot be read",
          ...errorFields(error),
        });
      });
    await checkDevice().catch((error: unknown) => {
      log.warn("loop-failed", { loop: "device", ...errorFields(error) });
    });
    if (env.ATTACHMENTS_BUCKET === undefined) log.info("attachments-off");
    const server = webhookServer(token, onPayload);
    await new Promise<void>((resolve) =>
      server.listen(env.PORT, "127.0.0.1", resolve),
    );
    log.info("started", {
      port: env.PORT,
      groups: groups.config.groups.size,
      owners: groups.config.owners.length,
      device,
      dryRun: env.DRY_RUN,
    });
    return server;
  }

  return {
    start,
    onPayload,
    heartbeat,
    checkDevice,
    pollOnce,
    interjectOnce,
    keepFresh,
    settled: async () => {
      await pending;
      await telling;
    },
    refreshPeople: readPeople,
    parts: { login, store, people, groups, state, api, cloud, bridge },
  };
}

export type App = ReturnType<typeof createApp>;
