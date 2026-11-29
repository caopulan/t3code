import type { ProviderDriverCreateInput } from "@t3tools/provider-core/server/driver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import type { AcpRegistrySettings } from "../settings.ts";

export const withKimiCodeAccountHome = Effect.fn("KimiCodeAccounts.withAccountHome")(function* (
  input: ProviderDriverCreateInput<AcpRegistrySettings>,
) {
  if (
    input.config.source !== "registry" ||
    input.config.agentId !== "kimi-code" ||
    input.config.homeMode !== "isolated" ||
    input.environment.some((variable) => variable.name === "KIMI_CODE_HOME")
  ) {
    return input;
  }
  const path = yield* Path.Path;
  const { paths } = yield* ProviderHost.ProviderHost;
  const home = path.join(paths.stateDir, "provider-homes", "kimi-code", input.instanceId);
  return {
    ...input,
    environment: [...input.environment, { name: "KIMI_CODE_HOME", value: home, sensitive: false }],
  };
});
