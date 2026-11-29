import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { SidebarAgentUsageGrid } from "./SidebarAgentUsage";

function presentations(providers: readonly ServerProvider[]) {
  return new Map([
    [
      EnvironmentId.make("test"),
      { entry: { target: { label: "Desk" } }, serverConfig: { providers } },
    ],
  ]);
}
const now = Date.parse("2026-09-03T11:00:00.000Z");

function provider(driver: "codex" | "claudeAgent", usedPercent: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          usedPercent: 18,
          resetsAt: "2026-09-03T15:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: "2026-09-06T12:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  };
}

describe("SidebarAgentUsageGrid", () => {
  it("updates its rows, column count, remaining bar, and popover details with the provider snapshot", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const container = document.createElement("div");
    container.style.width = "223px";
    await using screen = await render(
      <SidebarAgentUsageGrid
        presentations={presentations([provider("codex", 32), provider("claudeAgent", 71)])}
        now={now}
      />,
      { container },
    );
    const region = () => screen.getByRole("region", { name: "Usage limits" });

    expect(getComputedStyle(region().element()).gridTemplateColumns.split(" ")).toHaveLength(2);
    expect(region().element().scrollWidth).toBeLessThanOrEqual(region().element().clientWidth);
    const codexButton = screen.getByRole("button", { name: "Codex: 68% left" });
    await expect.element(codexButton).toBeVisible();
    expect(
      codexButton.element().querySelector<HTMLElement>('[data-slot="quota-fill"]')?.style.width,
    ).toBe("68%");
    expect(
      codexButton.element().querySelector<HTMLElement>('[data-slot="quota-pace"]')?.style.left,
    ).toContain("43%");

    await codexButton.click();
    await expect.element(screen.getByText("5-hour")).toBeVisible();
    await expect.element(screen.getByText("82% left")).toBeVisible();

    await screen.rerender(
      <SidebarAgentUsageGrid
        presentations={presentations([provider("claudeAgent", 71)])}
        now={now}
      />,
    );
    expect(getComputedStyle(region().element()).gridTemplateColumns.split(" ")).toHaveLength(1);
    await expect.element(screen.getByRole("button", { name: "Claude: 29% left" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^Codex:/ })).not.toBeInTheDocument();
  });
});
