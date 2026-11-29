import {
  KIMI_CODE_DISPLAY_NAME,
  ProviderDriverKind,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { acpRegistryManagedBinaryDirectories } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type { ProviderDriverCreateInput } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const Ready = Schema.fromJsonString(
  Schema.Struct({
    origin: Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}$/u)),
    token: Schema.NonEmptyString,
  }),
);
const decodeReady = Schema.decodeUnknownEffect(Ready);
const Window = Schema.Struct({ usedRatio: Schema.Finite, resetAt: Schema.optional(Schema.String) });
const Usage = Schema.Struct({
  data: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("ok"),
      quota: Schema.Struct({
        usages: Schema.Struct({
          limit5h: Schema.optional(Window),
          limit7d: Schema.optional(Window),
          monthTotal: Schema.optional(Window),
        }),
      }),
    }),
    Schema.Struct({
      kind: Schema.Literal("error"),
      status: Schema.optional(Schema.Number),
      message: Schema.String,
    }),
  ]),
});
const Identity = Schema.Struct({
  data: Schema.Struct({
    kind: Schema.Literal("ok"),
    userInfo: Schema.Struct({
      userId: Schema.NonEmptyString,
      globalId: Schema.optional(Schema.String),
      region: Schema.optional(Schema.String),
    }),
  }),
});
const WINDOWS = [
  { key: "limit5h", kind: "session", label: "5-hour", duration: 300 },
  { key: "limit7d", kind: "weekly", label: "Weekly", duration: 10_080 },
  { key: "monthTotal", kind: "monthly", label: "Monthly", duration: undefined },
] as const;

export function kimiCodeLimits(
  data: (typeof Usage.Type)["data"],
  checkedAt: string,
): ServerProviderUsageLimits {
  if (data.kind === "error") {
    const signIn =
      data.status === 401 ||
      /not (?:logged|signed) in|no (?:stored )?(?:oauth )?(?:token|credentials)|login required/i.test(
        data.message,
      );
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: signIn ? "unsupported" : "probeFailed",
      ...(signIn ? { message: "Sign in to Kimi Code to see subscription limits." } : {}),
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const { key, kind, label, duration } of WINDOWS) {
    const entry = data.quota.usages[key];
    if (!entry) continue;
    const resetsAt = Date.parse(entry.resetAt ?? "");
    windows.push({
      id: key,
      kind,
      label,
      usedPercent: Math.min(100, Math.max(0, entry.usedRatio * 100)),
      ...(Number.isFinite(resetsAt)
        ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAt)) }
        : {}),
      ...(duration === undefined ? {} : { windowDurationMins: duration }),
    });
  }
  return makeUsageLimits({ checkedAt, windows });
}

export const makeKimiCodeQuotaSource = Effect.fn("KimiCode.makeQuotaSource")(function* (
  input: ProviderDriverCreateInput<AcpRegistrySettings>,
) {
  const { config } = input;
  const isKimi =
    config.source === "registry"
      ? config.agentId === "kimi-code"
      : /^(?:.*[\\/])?kimi(?:\.cmd|\.exe)?$/iu.test(config.commandPath) &&
        config.commandArgs[0] === "acp";
  if (!input.enabled || !isKimi) return undefined;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const { paths } = yield* ProviderHost.ProviderHost;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const env = yield* mergeProviderInstanceEnvironment(
    input.environment,
    yield* HostProcess.Environment,
  );
  const findCommand = Effect.gen(function* () {
    if (config.commandPath) return config.commandPath;
    const directories = yield* acpRegistryManagedBinaryDirectories({
      agentId: "kimi-code",
      toolsDir: path.join(paths.baseDir, "tools"),
      cacheDir: paths.providerStatusCacheDir,
      platform,
      architecture,
    });
    for (const directory of directories) {
      const installed = yield* resolveCommandPath(path.join(directory, "kimi"), { env });
      if (installed) return installed;
    }
    return "kimi";
  }).pipe(Effect.provideService(Path.Path, path), Effect.provideService(FileSystem.FileSystem, fs));

  const read = Effect.fn("KimiCode.readQuota")(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const probe = Effect.gen(function* () {
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kimi-usage-" });
      const command = yield* resolveSpawnCommand(
        yield* findCommand,
        ["web", "--host", "127.0.0.1", "--port", "0", "--no-open", "--json"],
        { env },
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(command.command, command.args, {
          cwd,
          env,
          extendEnv: false,
          shell: command.shell,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const line = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
      const ready = yield* decodeReady(Option.getOrUndefined(line));
      const get = (route: "usage" | "userinfo") =>
        http
          .execute(
            HttpClientRequest.get(`${ready.origin}/api/v1/oauth/${route}`).pipe(
              HttpClientRequest.setHeader("Authorization", `Bearer ${ready.token}`),
            ),
          )
          .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const { data } = yield* get("usage").pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Usage)),
      );
      const limits = kimiCodeLimits(data, checkedAt);
      if (data.kind === "error") return limits;
      // The same membership can be signed in on several T3 environments.
      const identity = yield* get("userinfo").pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Identity)),
        Effect.flatMap(({ data: { userInfo } }) =>
          digest.digest(
            Digest.sha256,
            new TextEncoder().encode(
              JSON.stringify(["kimi", userInfo.globalId || [userInfo.region, userInfo.userId]]),
            ),
          ),
        ),
        Effect.map(Hex.encode),
        Effect.timeout("3 seconds"),
        Effect.option,
      );
      return Option.isSome(identity)
        ? { ...limits, credentialFingerprint: identity.value }
        : limits;
    });
    return yield* probe.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("15 seconds"),
      Effect.scoped,
      Effect.orElseSucceed(() => makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })),
    );
  });
  const [cachedRead, invalidate] = yield* Effect.cachedInvalidateWithTTL(read(), "5 seconds");
  return {
    driver: ProviderDriverKind.make("kimi"),
    label: KIMI_CODE_DISPLAY_NAME,
    read: cachedRead,
    invalidate,
  };
});
