# Working on tagalong

How to run the checks, how to reach the running task, and what to do when an alert arrives. Making a deployment from nothing is in [bootstrap.md](bootstrap.md).

## The checks

Node 24, as `.node-version` says, and python3 for the launcher's tests.

```
npm ci
npm run gate
```

The gate is offline and needs no accounts ([test-tiers.md](constraints/test-tiers.md)).

## The operator's commands

The commands in [service/src/cli.ts](../service/src/cli.ts) run inside the task through ECS Exec. They need the AWS CLI and its Session Manager plugin.

```
task=$(aws ecs list-tasks --cluster tagalong --query 'taskArns[0]' --output text)
aws ecs execute-command --cluster tagalong --task "$task" --container app \
  --interactive --command "npm run cli -- list-groups"
```

- `list-groups`: every group the device is in, ticked where it has Claudes, with their names.
- `list-claudes`: the catalogue, and the chats each Claude is in.
- `list-environments`: your cloud environments, by id and name.
- `probe <session id or link>`: a session's status, environment and last events.

To restart the task, which runs the same build again:

```
aws ecs update-service --cluster tagalong --service tagalong --force-new-deployment
```

## Reading the logs

Every line from tagalong is JSON in the log group `/tagalong`, under `app/`. The bridge's lines about its connection are under `bridge/`. In Logs Insights:

```
fields @timestamp, level, event, group, session, why
| filter level != "info"
| sort @timestamp desc
```

## When an alert arrives

With governor's hook set up ([bootstrap.md](bootstrap.md), section 7), each alarm also starts a session that reads the logs and files an issue or a pull request. Look there first: it may already name the cause.

- **tagalong-no-heartbeat**: read the last heartbeat's `bridge` field. `waiting-for-device` means no device has been moved yet. `disconnected` or `unreachable` means the bridge cannot reach WhatsApp: read the `bridge/` lines. If they say `Client outdated`, WhatsApp no longer accepts the bridge's client version: set `WHATSMEOW_COMMIT` in `images/bridge.Dockerfile` to a newer whatsmeow commit and merge it, which deploys. Read #176 before going past November 2026. The device stays paired. If they say the device was logged out, pair a new one on a laptop (bootstrap.md, step 5), after removing the old store with ECS Exec: `rm -rf /data/bridge/store`, then restart the task. No lines at all means the task is not running: look at the service's events in the ECS console.
- **tagalong-error-lines** with `login-dead` or `login-missing`: mint a new login (bootstrap.md, step 2). The task picks it up within 10 minutes, with no restart.
- **tagalong-error-lines** with `login-restored` and `ok: false`: the stored login was read at start, but a file on the volume could not be read or written. The login is not at fault, so do not mint a new one. The line's `error` names the error's class. Find the file with ECS Exec, move it aside or fix its permissions, then restart the task. A half-written `.claude.json` in the task's HOME is not one of these: the task replaces it with a new one and says so in a warn line, `login-config-replaced`.
- **tagalong-error-lines** with `request-failed`: a session did not start. The line's `why` says what the launcher reported. Run `probe` on a session that did start to check the login and the environment.
- **tagalong-spend**: open Cost Explorer. One task should cost about $8 a month.

## Running it on a laptop

For trying a change against a real device, with the task stopped first (one bridge per device, [one-device.md](constraints/one-device.md)): run the bridge, with the whatsmeow commit from [bootstrap.md](bootstrap.md), step 5, and `WEBHOOK_URL=http://127.0.0.1:8769/whatsapp/webhook`, then

```
BRIDGE_STORE=<the bridge's store> GROUPS_FILE=./groups.json \
  STATE_FILE=./state.json WORKSPACES_DIR=./workspaces DRY_RUN=1 npm start
```

With no `LOGIN_PARAMETER`, tagalong reads the laptop's own Claude login and stores nothing. `DRY_RUN=1` logs requests without starting sessions. Each workspace is a git repo of its own, so the CLI asks to trust each one: run `claude` once in each folder under `workspaces` and accept. A launch that stops there logs `folder-untrusted`.
