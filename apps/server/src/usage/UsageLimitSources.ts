import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings,
  type ServerProviderUsageLimits,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { hubRoutes } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    readonly refreshProvider: (providerInstanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

/**
 * A refused read of one account keeps its last good reading, as provider probes keep their bars
 * (see ServerProviderUsageLimits); a reading with none to keep stays listed as unreadable.
 */
function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const before = previous.find(
      (candidate) =>
        candidate.id === source.id &&
        candidate.kind === source.kind &&
        candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        // Without a listed login, a reused auth file name cannot be told apart from the old one.
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = before.accounts.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            // Fingerprinted Antigravity readings omit the listed identity, so they are never lent.
            candidate.usageLimits.credentialFingerprint === undefined &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        if (!last || last.usageLimits.unavailable) return account;
        // Only the reading is lent; an unread model list stays unknown.
        return { ...last, models: account.models };
      }),
    };
  });
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
        ? {
            origin: url.origin,
            endpoint: `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
          }
        : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const accounts = yield* api
      .readAccounts({ url: config.url, managementKey })
      .pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    const { unreadProviders } = accounts.success;
    return {
      ...base,
      accounts: accounts.success.accounts,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
    };
  });

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      Equal.equals(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  // Serialize refreshes so slow old-settings reads cannot resurrect removed sources after newer refreshes.
  const refreshLock = yield* Semaphore.make(1);
  const providerReadings = new WeakMap<
    NonNullable<ProviderInstance["quotaSource"]>,
    ServerProviderUsageLimits
  >();
  const readConfiguredSources = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([, config]) => config.enabled,
    );
    return yield* Effect.forEach(
      entries,
      ([id, config]) => readSource(id as UsageLimitSourceId, config),
      { concurrency: "unbounded" },
    );
  });
  const readProviderSource = Effect.fnUntraced(function* (
    instance: ProviderInstance,
    source: NonNullable<ProviderInstance["quotaSource"]>,
    fresh: boolean,
  ) {
    if (fresh && source.invalidate) yield* source.invalidate;
    const saved = fresh ? undefined : providerReadings.get(source);
    const limits = saved ?? (yield* source.read);
    providerReadings.set(source, limits);
    return {
      id: UsageLimitSourceId.make(`provider:${instance.instanceId}`),
      kind: "provider",
      providerInstanceId: instance.instanceId,
      label: instance.displayName ?? source.label,
      checkedAt: limits.checkedAt,
      accounts: [{ id: instance.instanceId, driver: source.driver, usageLimits: limits }],
    } satisfies UsageLimitSourceSnapshot;
  });
  const refreshSources = Effect.fn("UsageLimitSources.refresh")(
    function* (changed: "all" | "providers" | "configured") {
      const previous = yield* Ref.get(stateRef);
      const hubReads =
        changed === "providers"
          ? Effect.succeed(previous.filter((source) => source.kind !== "provider"))
          : readConfiguredSources;
      const providers = yield* instances.listInstances;
      const providerReads = Effect.forEach(
        providers.flatMap((instance) =>
          instance.enabled && instance.quotaSource
            ? [{ instance, source: instance.quotaSource }]
            : [],
        ),
        ({ instance, source }) => readProviderSource(instance, source, changed === "all"),
        { concurrency: 2 },
      );
      const [hubs, native] = yield* Effect.all([hubReads, providerReads], { concurrency: 2 });
      yield* publish(keepLastGoodReadings(previous, [...hubs, ...native]));
    },
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );
  const refresh = refreshSources("all");
  const refreshProvider = Effect.fn("UsageLimitSources.refreshProvider")(
    function* (providerInstanceId: ProviderInstanceId) {
      const instance = yield* instances.getInstance(providerInstanceId);
      if (!instance?.enabled || !instance.quotaSource) return;
      const snapshot = yield* readProviderSource(instance, instance.quotaSource, true);
      const previous = yield* Ref.get(stateRef);
      const next = previous.some(
        (source) => source.kind === "provider" && source.providerInstanceId === providerInstanceId,
      )
        ? previous.map((source) =>
            source.kind === "provider" && source.providerInstanceId === providerInstanceId
              ? snapshot
              : source,
          )
        : [...previous, snapshot];
      yield* publish(keepLastGoodReadings(previous, next));
    },
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );

  // Shares the refresh lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const managementKey = yield* readManagementKey(config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    const result = yield* api.consume(
      { url: config.url, managementKey },
      input.accountId,
      input.creditId,
    );
    // A redemption changes the reading, so a refused re-read must not bring back the one before it.
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    yield* publish(
      previous.map((source) =>
        source.kind === "cliproxy" && source.id === input.sourceId ? snapshot : source,
      ),
    );
    return result;
  }, refreshLock.withPermits(1));

  yield* settingsService.streamChanges.pipe(
    Stream.map((settings) => settings.usageLimitSources),
    Stream.changes,
    Stream.map(() => "configured" as const),
    Stream.merge(instances.streamChanges.pipe(Stream.map(() => "providers" as const))),
    Stream.runForEach(refreshSources),
    Effect.forkScoped,
  );

  const interval = settingsService.getSettings.pipe(
    Effect.map(
      (settings) => resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.flatMap((wait) => Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds")),
      Effect.andThen(interval),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
          : Effect.succeed(false),
      ),
      Effect.flatMap((shouldRun) => (shouldRun ? refresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refreshSources("configured").pipe(Effect.forkScoped);

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    refresh,
    refreshProvider,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changes,
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

const PROVIDER_RESET_REUSE_WINDOW_MS = 5_000;

function windowKindFromMessage(
  message: string | undefined,
): "session" | "weekly" | "monthly" | null {
  if (!message) return null;
  if (/\b5[- ]hour\b/i.test(message)) return "session";
  if (/\b(?:7[- ]day|weekly)\b/i.test(message)) return "weekly";
  if (/\bmonthly\b/i.test(message)) return "monthly";
  return null;
}

function accountResetAt(
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "driver" | "usageLimits">,
  model: string | null,
  now: number,
  message?: string,
): number | null {
  // An unread account may be the one still blocked, so its refill is unknown.
  if (account.usageLimits.unavailable) return null;
  const eligible = account.usageLimits.windows.filter((window) => windowLimitsModel(window, model));
  let spent = eligible.filter((window) => window.usedPercent >= 100);
  if (spent.length === 0) {
    // A quota refusal can arrive while the reported ratio is just under 100%.
    const hintedKind = windowKindFromMessage(message);
    if (hintedKind !== null) {
      spent = eligible.filter((window) => window.kind === hintedKind && window.resetsAt != null);
    }
  }
  if (spent.length === 0) return null;
  const resets = spent.map((window) => Date.parse(window.resetsAt ?? ""));
  if (resets.some((reset) => !Number.isFinite(reset))) return null;
  const recoversAt = Math.max(...resets);
  return recoversAt <= now ? null : recoversAt;
}

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    const recoversAt = accountResetAt(account, model, now);
    if (recoversAt === null) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

/** A provider instance's own quota source knows when its exhausted window resets. */
export function providerSourceResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  providerInstanceId: ProviderInstanceId,
  model: string | null,
  now: number,
  message?: string,
): string | null {
  const matching = sources.filter(
    (source) => source.kind === "provider" && source.providerInstanceId === providerInstanceId,
  );
  let earliest: number | null = null;
  for (const account of matching.flatMap((source) => source.accounts)) {
    const recoversAt = accountResetAt(account, model, now, message);
    if (recoversAt === null) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
  ) => Effect.Effect<string | null>;
  readonly providerResetAt?: (
    providerInstanceId: ProviderInstanceId,
    model: string | null,
    message?: string,
  ) => Effect.Effect<string | null>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({
    resetAt: () => Effect.succeed(null),
    providerResetAt: () => Effect.succeed(null),
  }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(function* (driver, endpoint, model) {
        // Only the hub at the instance's endpoint serves its turns.
        const atEndpoint = Effect.map(sources.current, (current) =>
          current.filter((source) => source.origin === endpoint),
        );
        if ((yield* atEndpoint).length === 0) return null;
        // The pool usually ran out after the last poll, so the cached accounts still show room.
        yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        return hubPoolResetAt(
          yield* atEndpoint,
          driver,
          model,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
      }),
      providerResetAt: Effect.fn("UsageLimitResetFallback.providerResetAt")(
        function* (providerInstanceId, model, message) {
          const nowBefore = DateTime.toEpochMillis(yield* DateTime.now);
          const current = yield* sources.current;
          const matching = current.filter(
            (source) =>
              source.kind === "provider" && source.providerInstanceId === providerInstanceId,
          );
          if (
            matching.length > 0 &&
            matching.every((source) => {
              const checkedMs = Date.parse(source.checkedAt);
              return (
                Number.isFinite(checkedMs) &&
                nowBefore - checkedMs <= PROVIDER_RESET_REUSE_WINDOW_MS
              );
            })
          ) {
            const recent = providerSourceResetAt(
              matching,
              providerInstanceId,
              model,
              nowBefore,
              message,
            );
            if (recent !== null) return recent;
          }
          yield* sources
            .refreshProvider(providerInstanceId)
            .pipe(Effect.timeout("10 seconds"), Effect.ignore);
          return providerSourceResetAt(
            yield* sources.current,
            providerInstanceId,
            model,
            DateTime.toEpochMillis(yield* DateTime.now),
            message,
          );
        },
      ),
    };
  }),
);
