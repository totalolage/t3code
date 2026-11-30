import { describe, expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  storageCleanupActivityAt,
  storageCleanupHasBlockingIgnoredPaths,
  storageCleanupPullRequestMerged,
  storageCleanupReproducibleIgnoredPath,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    hiddenAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS)).toBe(false);
  });

  it.each(["running", "starting", "preparing", "waiting", "queued"] as const)(
    "retains a worktree while its thread is %s",
    (status) => {
      expect(storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS)).toBe(false);
    },
  );

  it.each(["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"] as const)(
    "allows cleanup once its thread is %s",
    (status) => {
      expect(storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS)).toBe(true);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while background work is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
          },
          NOW_MS,
        ),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while a runtime request is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-1"),
              kind: "command",
              createdAt: at(0),
            },
          },
          NOW_MS,
        ),
      ).toBe(false);
    },
  );

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle({ ...candidate(), activeRunId: RunId.make("run") }, NOW_MS),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle({ ...candidate(), latestUserMessageAt: at(-1_000) }, NOW_MS),
    ).toBe(false);
  });

  it("uses V2 run activity instead of metadata refreshes for retention", () => {
    const thread = candidate();
    const runTime = at(-3 * DAY_MS);
    expect(
      storageCleanupActivityAt({ ...thread, latestRunCompletedAt: runTime, updatedAt: at(0) }),
    ).toBe(DateTime.toEpochMillis(runTime));
  });

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["was merged into its stack parent", { baseRef: "stack-parent" }],
    ["was merged without a reported head commit", { headSha: null }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
    ["was closed without merging", { state: "closed" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

describe("ignored files cleanup gate", () => {
  it.each([
    "node_modules/",
    "apps/web/node_modules/",
    ".next/",
    "apps/web/.next/",
    ".turbo/",
    "dist/",
    "packages/shared/dist/",
    "build/",
    "out/",
    "coverage/",
    ".cache/",
    "target/",
    ".vite/",
    ".nuxt/",
    ".svelte-kit/",
    ".astro/",
    ".parcel-cache/",
    ".expo/",
    ".gradle/",
    ".pytest_cache/",
    ".mypy_cache/",
    ".ruff_cache/",
    "__pycache__/",
    "tsconfig.tsbuildinfo",
    "apps/server/tsconfig.build.tsbuildinfo",
  ])("treats reproducible build/cache artifact %s as non-blocking", (entry) => {
    expect(storageCleanupReproducibleIgnoredPath(entry)).toBe(true);
  });

  it.each([
    ".env",
    "apps/web/.env.local",
    ".opencode/",
    "data/",
    "secrets.json",
    "dist",
    "node_modules",
  ])("does not treat %s as a reproducible artifact", (entry) => {
    expect(storageCleanupReproducibleIgnoredPath(entry)).toBe(false);
  });

  effectIt.effect(
    "allows identical setup-copied ignored files and directories while blocking modified or unique ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-storage-cleanup-test-" });
        const projectRoot = path.join(tmpDir, "project");
        const worktreePath = path.join(tmpDir, "worktree");
        yield* fs.makeDirectory(path.join(projectRoot, "apps/web"), { recursive: true });
        yield* fs.makeDirectory(path.join(projectRoot, ".opencode"), { recursive: true });
        yield* fs.makeDirectory(path.join(worktreePath, "apps/web"), { recursive: true });
        yield* fs.makeDirectory(path.join(worktreePath, ".opencode"), { recursive: true });

        yield* fs.writeFileString(
          path.join(projectRoot, ".env"),
          "DATABASE_URL=postgres://local\n",
        );
        yield* fs.writeFileString(
          path.join(worktreePath, ".env"),
          "DATABASE_URL=postgres://local\n",
        );
        yield* fs.writeFileString(path.join(projectRoot, "apps/web/.env.local"), "API_KEY=abc\n");
        yield* fs.writeFileString(path.join(worktreePath, "apps/web/.env.local"), "API_KEY=abc\n");
        yield* fs.writeFileString(
          path.join(projectRoot, ".opencode/config.json"),
          '{"mode":"fast"}\n',
        );
        yield* fs.writeFileString(
          path.join(worktreePath, ".opencode/config.json"),
          '{"mode":"fast"}\n',
        );

        const check = (entries: ReadonlyArray<string>) =>
          storageCleanupHasBlockingIgnoredPaths({
            worktreePath,
            projectRoot,
            entries,
          });

        // Reproducible dirs/files + identical copies are non-blocking.
        expect(
          yield* check([
            "node_modules/",
            ".turbo/",
            "apps/web/.next/",
            "tsconfig.tsbuildinfo",
            ".env",
            "apps/web/.env.local",
            ".opencode/",
          ]),
        ).toBe(false);

        // Modified .env blocks cleanup.
        yield* fs.writeFileString(
          path.join(worktreePath, ".env"),
          "DATABASE_URL=postgres://modified\n",
        );
        expect(yield* check([".env"])).toBe(true);
        yield* fs.writeFileString(
          path.join(worktreePath, ".env"),
          "DATABASE_URL=postgres://local\n",
        );

        // Unique ignored file not present in project root blocks cleanup.
        yield* fs.writeFileString(path.join(worktreePath, ".env.secret"), "TOP_SECRET=1\n");
        expect(yield* check([".env.secret"])).toBe(true);

        // Extra file inside an ignored directory blocks cleanup.
        yield* fs.writeFileString(
          path.join(worktreePath, ".opencode/local-notes.txt"),
          "private\n",
        );
        expect(yield* check([".opencode/"])).toBe(true);

        // Path traversal entries always block cleanup.
        expect(yield* check(["../project/.env"])).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "allows git worktree remove without --force when only reproducible outputs and identical ignored copies exist",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-storage-cleanup-test-" });
        const projectRoot = path.join(tmpDir, "repo");
        const worktreePath = path.join(tmpDir, "wt-feature");
        yield* fs.makeDirectory(projectRoot, { recursive: true });

        const git = (cwd: string, args: ReadonlyArray<string>) =>
          spawner.string(ChildProcess.make("git", [...args], { cwd }));

        yield* git(projectRoot, ["init"]);
        yield* git(projectRoot, ["config", "user.email", "test@example.com"]);
        yield* git(projectRoot, ["config", "user.name", "Test"]);
        yield* fs.writeFileString(
          path.join(projectRoot, ".gitignore"),
          ".env\n.env.*\n.next/\n.turbo/\ndist/\n*.tsbuildinfo\n.opencode/\n",
        );
        yield* git(projectRoot, ["add", ".gitignore"]);
        yield* git(projectRoot, ["commit", "-m", "initial"]);

        // Setup main checkout ignored files (like runOnWorktreeCreate sources).
        yield* fs.writeFileString(path.join(projectRoot, ".env"), "SECRET=same\n");
        yield* fs.makeDirectory(path.join(projectRoot, ".opencode"), { recursive: true });
        yield* fs.writeFileString(
          path.join(projectRoot, ".opencode/settings.json"),
          '{"ok":true}\n',
        );

        yield* git(projectRoot, ["worktree", "add", "-b", "feature", worktreePath]);

        // Simulate runOnWorktreeCreate copies + build outputs in the worktree.
        yield* fs.writeFileString(path.join(worktreePath, ".env"), "SECRET=same\n");
        yield* fs.makeDirectory(path.join(worktreePath, ".opencode"), { recursive: true });
        yield* fs.writeFileString(
          path.join(worktreePath, ".opencode/settings.json"),
          '{"ok":true}\n',
        );
        yield* fs.makeDirectory(path.join(worktreePath, ".next/cache"), { recursive: true });
        yield* fs.writeFileString(path.join(worktreePath, ".next/cache/build.json"), "{}");
        yield* fs.makeDirectory(path.join(worktreePath, ".turbo"), { recursive: true });
        yield* fs.writeFileString(path.join(worktreePath, ".turbo/cache.log"), "ok");
        yield* fs.makeDirectory(path.join(worktreePath, "dist"), { recursive: true });
        yield* fs.writeFileString(path.join(worktreePath, "dist/index.js"), "export {};");
        yield* fs.writeFileString(path.join(worktreePath, "tsconfig.tsbuildinfo"), "{}");

        const ignoredOutput = yield* git(worktreePath, [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "-z",
        ]);

        const blocked = yield* storageCleanupHasBlockingIgnoredPaths({
          worktreePath,
          projectRoot,
          entries: ignoredOutput.split("\0"),
        });
        expect(blocked).toBe(false);

        // Verify git worktree remove without --force succeeds with these ignored files present.
        yield* git(projectRoot, [
          "-c",
          "status.showUntrackedFiles=normal",
          "worktree",
          "remove",
          worktreePath,
        ]);
        expect(yield* fs.exists(worktreePath)).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
