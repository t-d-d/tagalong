import { describe, expect, it } from "vitest";
import { z } from "zod";
import { events } from "../service/src/log.ts";
import {
  deployPath,
  readRepoFile,
  readWorkflow,
  repoFiles,
  workflowPaths,
} from "../test/repo.ts";
import { appStack, resourcesOf } from "../test/stack.ts";

const alarmSchema = z.looseObject({
  AlarmName: z.string(),
  MetricName: z.string(),
  Threshold: z.unknown(),
  ComparisonOperator: z.string(),
  TreatMissingData: z.string(),
  AlarmActions: z.array(z.object({ Ref: z.literal("AlertTopic") })),
});

const alarms = () =>
  resourcesOf("AWS::CloudWatch::Alarm").map((alarm) =>
    alarmSchema.parse(alarm.properties),
  );
const filters = () =>
  resourcesOf("AWS::Logs::MetricFilter").map((filter) =>
    z
      .object({
        FilterPattern: z.string(),
        MetricTransformations: z.tuple([z.object({ MetricName: z.string() })]),
      })
      .parse(filter.properties),
  );

describe("fitness: three alarms, all to the owner (alerting.md)", () => {
  it("has the error-lines, no-heartbeat and spend alarms, each emailing the alert topic", () => {
    expect(
      alarms()
        .map((alarm) => alarm.AlarmName)
        .sort(),
    ).toEqual([
      "tagalong-error-lines",
      "tagalong-no-heartbeat",
      "tagalong-spend",
    ]);
    expect(Object.keys(appStack().Resources)).toContain("AlertSubscription");
  });

  it("counts error lines, and alarms on any", () => {
    const filter = filters().find(
      (found) => found.MetricTransformations[0].MetricName === "ErrorLines",
    );
    expect(filter?.FilterPattern).toBe('{ $.level = "error" }');
    expect(
      alarms().find((alarm) => alarm.MetricName === "ErrorLines"),
    ).toMatchObject({
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
    });
  });

  it("emails once when error lines start and once when they stop (#104)", () => {
    expect(
      alarms().find((alarm) => alarm.MetricName === "ErrorLines"),
    ).toMatchObject({
      Period: 60,
      EvaluationPeriods: 15,
      DatapointsToAlarm: 1,
      TreatMissingData: "notBreaching",
      OKActions: [{ Ref: "AlertTopic" }],
    });
  });

  it("counts only heartbeats with the bridge connected, and treats silence as an alarm", () => {
    const filter = filters().find(
      (found) =>
        found.MetricTransformations[0].MetricName === "ConnectedHeartbeats",
    );
    expect(filter?.FilterPattern).toBe(
      '{ $.event = "heartbeat" && $.bridge = "connected" }',
    );
    expect(events).toContain("heartbeat");
    expect(
      alarms().find((alarm) => alarm.MetricName === "ConnectedHeartbeats"),
    ).toMatchObject({
      Period: 900,
      Threshold: 1,
      ComparisonOperator: "LessThanThreshold",
      TreatMissingData: "breaching",
    });
  });
});

// Governor's alarm-hook action subscribes a function of its own to the alert
// topic, which starts governor's operator hook on each alarm (#161).
const hookAction =
  /^t-d-d\/gh-governor\/\.github\/actions\/alarm-hook@[0-9a-f]{40}$/u;

const hooksSchema = z.object({
  hooks: z.object({
    sessions: z.record(
      z.string(),
      z.object({
        keyVersion: z.number(),
        prompt: z.object({ file: z.string() }),
      }),
    ),
  }),
});

describe("fitness: each alarm also starts governor's operator hook (alerting.md)", () => {
  const { jobs } = readWorkflow(deployPath);
  const steps = jobs.deploy?.steps ?? [];
  const hookIndex = steps.findIndex((step) => hookAction.test(step.uses ?? ""));
  const hook = steps[hookIndex];

  it("names one hook, operator, with a prompt file that exists", () => {
    const { sessions } = hooksSchema.parse(
      JSON.parse(readRepoFile(".github/governor.json")),
    ).hooks;
    expect(Object.keys(sessions)).toEqual(["operator"]);
    expect(sessions.operator?.keyVersion).toBe(1);
    expect(repoFiles()).toContain(sessions.operator?.prompt.file);
  });

  it("calls governor's action, pinned by commit, after the app stack's deploy", () => {
    const app = steps.findIndex((step) => step.run === "scripts/deploy.sh app");
    expect(app).toBeGreaterThanOrEqual(0);
    expect(hookIndex).toBeGreaterThan(app);
    expect(readRepoFile(deployPath)).toMatch(
      /uses: t-d-d\/gh-governor\/\.github\/actions\/alarm-hook@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/u,
    );
  });

  it("gives it the alert topic's ARN, read from the app stack", () => {
    const topic = /^\$\{\{ steps\.([\w-]+)\.outputs\.arn \}\}$/u.exec(
      String(hook?.with?.["topic-arn"]),
    )?.[1];
    const reader = steps.findIndex((step) => step.id === topic);
    expect(reader).toBeGreaterThanOrEqual(0);
    expect(reader).toBeLessThan(hookIndex);
    expect(reader).toBeGreaterThan(
      steps.findIndex((step) => step.run === "scripts/deploy.sh app"),
    );
    expect(steps[reader]?.run).toMatch(
      /--stack-name tagalong-app[\s\S]*--logical-resource-id AlertTopic/u,
    );
    // The ARN names the account, and the run log is public, so the ARN and
    // the account id inside it are both masked before the output is set.
    expect(steps[reader]?.run).toMatch(
      /echo "::add-mask::\$arn"\n[\s\S]*echo "::add-mask::\$account"\n[\s\S]*echo "arn=\$arn" >> "\$GITHUB_OUTPUT"/u,
    );
    expect(steps[reader]?.run).toMatch(
      /account=\$\(cut -d: -f5 <<< "\$arn"\)/u,
    );
    expect(hook?.with?.label).toBe("tagalong");
    expect(hook?.with?.["fallback-topic-arn"]).toBeUndefined();
    expect(hook?.with?.["fallback-email"]).toBeUndefined();
  });

  // The run log is public, and the runner prints a step's inputs before the
  // action can mask them, so both come straight from secrets.
  it("takes the hook's URL and key from secrets, and puts neither in an env block or a run", () => {
    expect(hook?.with?.["hook-url"]).toBe("${{ secrets.GOVERNOR_HOOK_URL }}");
    expect(hook?.with?.["hook-key"]).toBe("${{ secrets.GOVERNOR_HOOK_KEY }}");
    for (const path of workflowPaths()) {
      // A workflow's or job's env block, or another step's input, is read
      // here as text, since the parsed workflow keeps only steps' env.
      const lines = readRepoFile(path)
        .split("\n")
        .filter((line) => line.includes("GOVERNOR_HOOK"));
      for (const line of lines)
        expect(line, path).toMatch(
          /^ {10}hook-(url|key): \$\{\{ secrets\.GOVERNOR_HOOK_(URL|KEY) \}\}$/u,
        );
      expect(lines.length, path).toBe(path === deployPath ? 2 : 0);
      for (const job of Object.values(readWorkflow(path).jobs)) {
        for (const step of job.steps ?? []) {
          const exposed = JSON.stringify([step.env ?? {}, step.run ?? ""]);
          expect(exposed, path).not.toMatch(/GOVERNOR_HOOK/u);
        }
      }
    }
  });

  // The rollback redeploys live-ok's app stack, and leaves the hook's stack
  // as the last deploy applied it.
  it("is called by the deploy job alone", () => {
    for (const [id, job] of Object.entries(jobs)) {
      if (id === "deploy") continue;
      for (const step of job.steps ?? [])
        expect(step.uses ?? "", id).not.toMatch(/alarm-hook/u);
    }
  });
});
