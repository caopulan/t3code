import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { parseTimestampDate } from "../../timestampFormat";
import {
  filterSidebarV2VisibleThreads,
  firstValidTimestampMs,
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";

export type SidebarStatusGroupKind = "working" | "attention" | "failed" | "done";

export type SidebarStatusSubKind =
  | "preparing"
  | "working"
  | "goal"
  | "approval"
  | "input"
  | "request"
  | "limited"
  | "woke"
  | "failed"
  | "done";

export interface SidebarStatusSessionItem {
  readonly thread: EnvironmentThreadShell;
  readonly threadRef: ScopedThreadRef;
  readonly threadKey: string;
  readonly project: EnvironmentProject | null;
  readonly projectDisplayName: string | null;
  readonly group: SidebarStatusGroupKind;
  readonly subStatus: SidebarStatusSubKind;
  readonly activityTimestampMs: number;
}

export interface SidebarStatusGroup {
  readonly kind: SidebarStatusGroupKind;
  readonly items: readonly SidebarStatusSessionItem[];
}

const SIDEBAR_STATUS_GROUP_ORDER: readonly SidebarStatusGroupKind[] = [
  "working",
  "attention",
  "failed",
  "done",
];

function classifySidebarStatusSession(input: {
  readonly thread: EnvironmentThreadShell;
  readonly lastVisitedAt: string | undefined;
  readonly now: string;
}): { readonly group: SidebarStatusGroupKind; readonly subStatus: SidebarStatusSubKind } | null {
  const { thread, lastVisitedAt, now } = input;
  const status = resolveSidebarRowStatus({ ...thread, lastVisitedAt });

  if (status === "preparing") {
    return { group: "working", subStatus: "preparing" };
  }
  if (status === "working") {
    return {
      group: "working",
      subStatus: thread.goal?.status === "active" ? "goal" : "working",
    };
  }
  if (status === "approval") {
    return { group: "attention", subStatus: "approval" };
  }
  if (status === "input") {
    return { group: "attention", subStatus: "input" };
  }
  if (status === "request") {
    return { group: "attention", subStatus: "request" };
  }
  if (status === "limited") {
    return { group: "attention", subStatus: "limited" };
  }
  if (status === "failed") {
    return { group: "failed", subStatus: "failed" };
  }
  if (status !== "ready") {
    return null;
  }

  const wokeAt = threadWokeAt(thread, { now });
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  if (isWoke) {
    return { group: "attention", subStatus: "woke" };
  }

  if (
    thread.settledOverride !== "settled" &&
    !effectiveSnoozed(thread, { now }) &&
    hasUnseenCompletion({ ...thread, lastVisitedAt })
  ) {
    return { group: "done", subStatus: "done" };
  }

  return null;
}

export function buildSidebarStatusGroups(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly now: string;
}): readonly SidebarStatusGroup[] {
  const visibleThreads = filterSidebarV2VisibleThreads(
    input.threads,
    null,
    input.delegatedUnderParent,
  );

  const buckets = new Map<SidebarStatusGroupKind, SidebarStatusSessionItem[]>(
    SIDEBAR_STATUS_GROUP_ORDER.map((kind) => [kind, []]),
  );

  for (const thread of visibleThreads) {
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    const threadKey = scopedThreadKey(threadRef);
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      input.localLastVisitedAtById[threadKey],
    );
    const classified = classifySidebarStatusSession({
      thread,
      lastVisitedAt,
      now: input.now,
    });
    if (classified === null) continue;

    const projectKey = `${thread.environmentId}:${thread.projectId}`;
    const project = input.projectByKey.get(projectKey) ?? null;
    const projectDisplayName =
      input.projectDisplayNameByKey.get(projectKey) ?? project?.title ?? null;

    buckets.get(classified.group)?.push({
      thread,
      threadRef,
      threadKey,
      project,
      projectDisplayName,
      group: classified.group,
      subStatus: classified.subStatus,
      activityTimestampMs: firstValidTimestampMs(
        resolveThreadActivityTimestamp(thread),
        thread.updatedAt,
        thread.createdAt,
      ),
    });
  }

  const groups: SidebarStatusGroup[] = [];
  for (const kind of SIDEBAR_STATUS_GROUP_ORDER) {
    const items = buckets.get(kind);
    if (!items || items.length === 0) continue;
    items.sort(
      (left, right) =>
        right.activityTimestampMs - left.activityTimestampMs ||
        left.thread.title.localeCompare(right.thread.title),
    );
    groups.push({ kind, items });
  }
  return groups;
}
