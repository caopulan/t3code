import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarStatusIndicators } from "./SidebarStatusIndicators";

const envId = EnvironmentId.make("env-local");
const projAlphaId = ProjectId.make("proj-alpha");
const projBetaId = ProjectId.make("proj-beta");

const projectAlpha: EnvironmentProject = {
  environmentId: envId,
  id: projAlphaId,
  title: "T3 Code",
  workspaceRoot: "/workspace/t3-code",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  pinnedAt: null,
  autoPull: false,
  defaultThreadEnvMode: null,
  faviconPath: null,
  projectIcon: null,
  trackedFolders: [],
};

const projectBeta: EnvironmentProject = {
  environmentId: envId,
  id: projBetaId,
  title: "Design System",
  workspaceRoot: "/workspace/design-system",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  pinnedAt: null,
  autoPull: false,
  defaultThreadEnvMode: null,
  faviconPath: null,
  projectIcon: null,
  trackedFolders: [],
};

const mocks = vi.hoisted(() => ({
  threads: [] as ReadonlyArray<EnvironmentThreadShell>,
  projects: [] as ReadonlyArray<EnvironmentProject>,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({ navigate: vi.fn() }),
}));

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useQuietThreadShells: () => mocks.threads,
  useDelegatedUnderParent: () => new Set<string>(),
  useProjects: () => mocks.projects,
}));

vi.mock("../../hooks/useSidebarProjectGroups", () => ({
  useSidebarProjectGroups: () =>
    mocks.projects.map((project) => ({
      projectKey: `${project.environmentId}:${project.id}`,
      displayName: project.title,
      memberProjects: [project],
    })),
}));

vi.mock("../../hooks/useShownThreadRouteTarget", () => ({
  useShownThreadRouteTarget: () => ({ shownTarget: null, modalOpen: false }),
}));

describe("SidebarStatusIndicators", () => {
  it("renders status count badges, shows sessions on hover, and locates on click", async () => {
    mocks.projects = [projectAlpha, projectBeta];
    mocks.threads = [
      makeThreadFixture({
        environmentId: envId,
        id: ThreadId.make("thread-working-1"),
        projectId: projAlphaId,
        title: "Refactor WebSocket sync",
        updatedAt: "2026-01-01T01:30:00.000Z",
        runtime: {
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          activeRunId: RunId.make("run-1"),
          activityStartedAt: "2026-01-01T01:25:00.000Z",
          updatedAt: "2026-01-01T01:30:00.000Z",
          lastError: null,
        },
      }),
      makeThreadFixture({
        environmentId: envId,
        id: ThreadId.make("thread-working-2"),
        projectId: projBetaId,
        title: "Audit color contrast tokens",
        updatedAt: "2026-01-01T01:20:00.000Z",
        runtime: {
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          activeRunId: RunId.make("run-2"),
          activityStartedAt: "2026-01-01T01:15:00.000Z",
          updatedAt: "2026-01-01T01:20:00.000Z",
          lastError: null,
        },
      }),
      makeThreadFixture({
        environmentId: envId,
        id: ThreadId.make("thread-approval-1"),
        projectId: projAlphaId,
        title: "Run database migration",
        updatedAt: "2026-01-01T01:28:00.000Z",
        runtime: null,
        hasPendingApprovals: true,
      }),
    ];

    const onLocateThread = vi.fn();

    await using _screen = await render(
      <SidebarProvider>
        <div className="flex h-screen items-end p-8">
          <ul className="flex items-center gap-1">
            <SidebarStatusIndicators onLocateThread={onLocateThread} />
          </ul>
        </div>
      </SidebarProvider>,
    );

    const workingBadge = page.getByTestId("sidebar-status-badge-working");
    const attentionBadge = page.getByTestId("sidebar-status-badge-attention");

    await expect.element(workingBadge).toBeVisible();
    await expect.element(workingBadge).toHaveTextContent("2");
    await expect.element(attentionBadge).toBeVisible();
    await expect.element(attentionBadge).toHaveTextContent("1");

    await userEvent.hover(workingBadge);

    const card = page.getByTestId("sidebar-status-card-working");
    await expect.element(card).toBeVisible();
    await expect.element(card.getByText("T3 Code", { exact: true })).toBeVisible();
    await expect.element(card.getByText("Refactor WebSocket sync", { exact: true })).toBeVisible();
    await expect.element(card.getByText("Design System", { exact: true })).toBeVisible();
    await expect
      .element(card.getByText("Audit color contrast tokens", { exact: true }))
      .toBeVisible();

    await userEvent.click(page.getByTestId("sidebar-status-session-thread-working-2"));

    expect(onLocateThread).toHaveBeenCalledTimes(1);
    expect(onLocateThread).toHaveBeenCalledWith(
      { environmentId: envId, threadId: ThreadId.make("thread-working-2") },
      "working",
    );
  });
});
