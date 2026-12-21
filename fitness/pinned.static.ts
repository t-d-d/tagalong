import { describe, expect, it } from "vitest";
import { readRepoFile, readWorkflow, workflowPaths } from "../test/repo.ts";

const dockerfiles = [
  "images/bridge.Dockerfile",
  "images/tagalong.Dockerfile",
  "images/upload-link.Dockerfile",
];

describe("fitness: everything a build fetches is pinned (repo-and-delivery.md)", () => {
  it("names every base image by digest", () => {
    for (const path of dockerfiles) {
      const froms = [...readRepoFile(path).matchAll(/^FROM (\S+)/gmu)].map(
        (match) => match[1] ?? "",
      );
      expect(froms.length, path).toBeGreaterThan(0);
      for (const image of froms)
        expect(image, path).toMatch(
          /^public\.ecr\.aws\/[^@\s]+@sha256:[0-9a-f]{64}$/u,
        );
    }
  });

  it("builds the bridge from one commit, and checks it got that commit", () => {
    const text = readRepoFile("images/bridge.Dockerfile");
    expect(text).toMatch(/^ARG BRIDGE_COMMIT=[0-9a-f]{40}$/mu);
    expect(text).toContain(
      'test "$(git -C /src rev-parse HEAD)" = "$BRIDGE_COMMIT"',
    );
  });

  it("builds the bridge with whatsmeow from one commit", () => {
    const text = readRepoFile("images/bridge.Dockerfile");
    expect(text).toMatch(/^ARG WHATSMEOW_COMMIT=[0-9a-f]{40}$/mu);
    expect(text).toContain('go get "go.mau.fi/whatsmeow@$WHATSMEOW_COMMIT"');
  });

  it("installs one version of the Claude Code CLI, which never updates itself (cloud-sessions.md)", () => {
    const text = readRepoFile("images/tagalong.Dockerfile");
    expect(text).toMatch(
      /npm install -g @anthropic-ai\/claude-code@\d+\.\d+\.\d+\n/u,
    );
    expect(text).toMatch(/DISABLE_AUTOUPDATER=1/u);
  });

  it("names every action and called workflow by commit", () => {
    for (const path of workflowPaths()) {
      for (const job of Object.values(readWorkflow(path).jobs)) {
        // A called workflow is this repo's own, or another's at a commit.
        if (job.uses !== undefined && !job.uses.startsWith("./"))
          expect(job.uses, path).toMatch(
            /^[\w.-]+\/[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/u,
          );
        for (const step of job.steps ?? []) {
          if (step.uses !== undefined)
            expect(step.uses, path).toMatch(
              /^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40}$/u,
            );
        }
      }
    }
  });
});

describe("fitness: an image's tag is a hash of the files it is built from (repo-and-delivery.md)", () => {
  it("hashes, and lets into the build, every file a Dockerfile copies", () => {
    const builds = [
      ...readRepoFile("scripts/deploy.sh").matchAll(
        /image "\$\w+" "\$\(hash_of ([^)]+)\)" (\S+)\)/gu,
      ),
    ].map(([, hashed = "", dockerfile = ""]) => ({
      dockerfile,
      hashed: hashed.split(/\s+/u),
    }));
    expect(builds.map((build) => build.dockerfile).sort()).toEqual(dockerfiles);
    const letIn = readRepoFile(".dockerignore").split("\n");
    for (const { dockerfile, hashed } of builds) {
      expect(hashed, dockerfile).toContain(dockerfile);
      const copied = [
        ...readRepoFile(dockerfile).matchAll(
          /^COPY (?!--from=)(?:--\S+ )*(.+) \S+$/gmu,
        ),
      ].flatMap(([, sources = ""]) => sources.split(/\s+/u));
      expect(copied.length, dockerfile).toBeGreaterThan(0);
      for (const source of copied) {
        expect(
          hashed.some(
            (path) => source === path || source.startsWith(`${path}/`),
          ),
          `${dockerfile} copies ${source}`,
        ).toBe(true);
        expect(letIn, `${dockerfile} copies ${source}`).toContain(`!${source}`);
      }
    }
  });
});

describe("fitness: only main deploys (repo-and-delivery.md)", () => {
  it("deploys on a push to main, or by hand, after the gate", () => {
    const deploy = readWorkflow(".github/workflows/deploy.yml");
    expect(deploy.on).toEqual({
      push: { branches: ["main"] },
      workflow_dispatch: null,
    });
    expect(deploy.jobs.deploy?.needs).toBe("gate");
    expect(deploy.jobs.gate?.uses).toBe("./.github/workflows/gate.yml");
  });

  it("deploys nothing from a run started on another branch", () => {
    const { jobs } = readWorkflow(".github/workflows/deploy.yml");
    expect(jobs.deploy?.if).toBe("${{ github.ref == 'refs/heads/main' }}");
    // Every job that reaches AWS or moves live-ok waits on the deploy job,
    // directly or through a job that does, so the one guard covers them.
    const waitsOnDeploy = (name: string): boolean => {
      const needs = [jobs[name]?.needs ?? []].flat();
      return needs.includes("deploy") || needs.some(waitsOnDeploy);
    };
    for (const name of Object.keys(jobs)) {
      if (name === "gate" || name === "deploy") continue;
      expect(waitsOnDeploy(name), name).toBe(true);
    }
  });

  it("runs the gate with the one command", () => {
    const steps =
      readWorkflow(".github/workflows/gate.yml").jobs.gate?.steps ?? [];
    expect(
      steps.map((step) => step.run).filter((run) => run !== undefined),
    ).toEqual(["npm ci --ignore-scripts", "npm run gate"]);
  });

  it("names no GitHub environment on a job that assumes the role", () => {
    const deploy = readWorkflow(".github/workflows/deploy.yml");
    for (const job of Object.values(deploy.jobs)) {
      if (
        typeof job.permissions === "object" &&
        job.permissions["id-token"] === "write"
      )
        expect(job.environment).toBeUndefined();
    }
  });
});
