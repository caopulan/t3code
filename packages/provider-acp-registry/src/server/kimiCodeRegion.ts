import type { ProviderDriverCreateInput } from "@t3tools/provider-core/server/driver";
import type { AcpRegistrySettings } from "../settings.ts";

const REGION_ENVIRONMENT = {
  "mainland-cn": {
    KIMI_CODE_OAUTH_HOST: "https://auth.kimi.com",
    KIMI_CODE_BASE_URL: "https://api.kimi.com/coding/v1",
  },
  global: {
    KIMI_CODE_OAUTH_HOST: "https://auth.kimi.ai",
    KIMI_CODE_BASE_URL: "https://api.kimi.ai/coding/v1",
  },
} as const;

export function withKimiCodeRegionEnvironment(
  input: ProviderDriverCreateInput<AcpRegistrySettings>,
): ProviderDriverCreateInput<AcpRegistrySettings> {
  if (
    input.config.source !== "registry" ||
    input.config.agentId !== "kimi-code" ||
    input.config.loginRegion === "auto"
  ) {
    return input;
  }

  const additions: Array<{ name: string; value: string; sensitive: false }> = [];
  for (const [name, value] of Object.entries(REGION_ENVIRONMENT[input.config.loginRegion])) {
    if (input.environment.some((variable) => variable.name === name)) continue;
    additions.push({ name, value, sensitive: false });
  }
  return additions.length === 0
    ? input
    : { ...input, environment: [...input.environment, ...additions] };
}
