import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  paceRemainingPercent,
  remainingPercent,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { LimitWindows, barColor, usePaceMark } from "../usage/UsageLimits";

function accountLabel(account: LimitAccount): string {
  return (
    account.displayName?.trim() ||
    providerClients.get(account.driver)?.label ||
    String(account.driver)
  );
}

function SidebarQuotaBar({
  account,
  window,
  now,
}: {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const gt = useGT();
  const label = accountLabel(account);
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [trackRef, paceMark] = usePaceMark(timeLeft);
  const color = normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver);

  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="flex min-w-0 items-center gap-1.5 text-2xs leading-none">
        <ProviderInstanceIcon
          driverKind={account.driver}
          displayName={label}
          accentColor={account.accentColor}
          className="size-3.5 shrink-0"
          iconClassName="size-3.5"
        />
        <span className="truncate font-medium text-foreground/85">{label}</span>
        <span className="ms-auto shrink-0 font-medium text-foreground tabular-nums">
          {remaining}%
        </span>
      </span>
      <span
        ref={trackRef}
        aria-label={gt("{remaining}% left", { remaining })}
        className="relative h-1.5 w-full rounded-full bg-muted/70"
        style={paceMark?.gappedTrack}
      >
        <span
          aria-hidden
          className="absolute inset-0 overflow-hidden rounded-full"
          style={paceMark?.gap}
        >
          <span
            data-slot="quota-fill"
            className="block h-full rounded-full"
            style={{ width: `${remaining}%`, backgroundColor: color }}
          />
        </span>
        {paceMark ? (
          <span
            data-slot="quota-pace"
            aria-hidden
            className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground/75"
            style={paceMark.tick}
          />
        ) : null}
      </span>
    </span>
  );
}

export function SidebarAgentUsageGrid({
  presentations,
  now,
}: {
  readonly presentations: LimitPresentations;
  readonly now: number;
}) {
  const gt = useGT();
  const popupAnchor = useRef<HTMLElement>(null);
  const [activeAccount, setActiveAccount] = useState<string | null>(null);
  const rows = collectLimitAccounts(presentations).flatMap((account) => {
    const window = account.limits.windows.find((candidate) => candidate.kind === "weekly");
    return window === undefined ? [] : [{ account, window }];
  });
  if (rows.length === 0) return null;

  return (
    <section
      ref={popupAnchor}
      aria-label={gt("Usage limits")}
      className={cn(
        "mb-2 grid max-h-[25dvh] gap-x-3 gap-y-2 overflow-y-auto px-2",
        rows.length > 1 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1",
      )}
    >
      {rows.map(({ account, window }) => {
        const label = accountLabel(account);
        const remaining = remainingPercent(window);
        const where =
          account.environments.length > 0
            ? account.environments.map((environment) => environment.label).join(", ")
            : account.sourceLabel;
        return (
          <Popover
            key={account.key}
            open={activeAccount === account.key}
            onOpenChange={(open) =>
              setActiveAccount((current) =>
                open ? account.key : current === account.key ? null : current,
              )
            }
          >
            <PopoverTrigger
              openOnHover
              delay={120}
              closeDelay={150}
              render={
                <button
                  type="button"
                  aria-label={`${label}: ${gt("{remaining}% left", { remaining })}`}
                  className="block w-full min-w-0 cursor-pointer rounded-md p-1 text-left transition-colors hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring"
                />
              }
            >
              <SidebarQuotaBar account={account} window={window} now={now} />
            </PopoverTrigger>
            <PopoverPopup
              anchor={popupAnchor}
              side="right"
              align="start"
              sideOffset={10}
              className="w-72 max-w-[calc(100vw-2rem)]"
            >
              <div className="flex flex-col gap-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={account.driver}
                    displayName={label}
                    accentColor={account.accentColor}
                    className="size-4 shrink-0"
                    iconClassName="size-4"
                  />
                  <span className="truncate font-medium text-foreground">{label}</span>
                  {account.plan ? (
                    <span className="ms-auto shrink-0 text-2xs text-muted-foreground">
                      {account.plan}
                    </span>
                  ) : null}
                </div>
                {where ? (
                  <div className="truncate text-2xs text-muted-foreground">{where}</div>
                ) : null}
                <div className="border-t border-border/60 pt-2">
                  <LimitWindows
                    driver={account.driver}
                    accentColor={account.accentColor}
                    windows={account.limits.windows}
                    now={now}
                    compact
                  />
                </div>
              </div>
            </PopoverPopup>
          </Popover>
        );
      })}
    </section>
  );
}

export function SidebarAgentUsage() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const environmentIds = [...presentations.keys()];
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const nowMinute = useNowMinute();
  const refresh = useEffectEvent(() => {
    for (const environmentId of environmentIds) {
      void refreshUsageLimits(
        environmentId,
        () => refreshProviders({ environmentId, input: {} }),
        true,
      );
    }
  });
  const environmentsKey = environmentIdsKey(environmentIds);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes quotas when the sidebar connects to a different set of environments
  useEffect(() => {
    if (environmentsKey) refresh();
  }, [environmentsKey]);
  return (
    <SidebarAgentUsageGrid presentations={presentations} now={Date.parse(`${nowMinute}:00.000Z`)} />
  );
}
