import { ProviderInstanceId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { AcpRegistrySettings } from "../settings.ts";
import { withKimiCodeRegionEnvironment } from "./kimiCodeRegion.ts";

const decodeSettings = Schema.decodeUnknownSync(AcpRegistrySettings);

describe("withKimiCodeRegionEnvironment", () => {
  it("leaves automatic region and non-Kimi instances unchanged", () => {
    const autoKimi = withKimiCodeRegionEnvironment({
      instanceId: ProviderInstanceId.make("kimi_default"),
      displayName: "Kimi Code",
      enabled: true,
      environment: [],
      config: decodeSettings({ agentId: "kimi-code" }),
    });
    expect(autoKimi.environment).toEqual([]);

    const other = withKimiCodeRegionEnvironment({
      instanceId: ProviderInstanceId.make("devin"),
      displayName: "Devin",
      enabled: true,
      environment: [],
      config: decodeSettings({ agentId: "devin", loginRegion: "mainland-cn" }),
    });
    expect(other.environment).toEqual([]);
  });

  it("pins OAuth and API endpoints for China and Global regions without overriding explicit env vars", () => {
    const cn = withKimiCodeRegionEnvironment({
      instanceId: ProviderInstanceId.make("kimi_cn"),
      displayName: "Kimi CN",
      enabled: true,
      environment: [],
      config: decodeSettings({ agentId: "kimi-code", loginRegion: "mainland-cn" }),
    });
    expect(cn.environment).toEqual([
      { name: "KIMI_CODE_OAUTH_HOST", value: "https://auth.kimi.com", sensitive: false },
      { name: "KIMI_CODE_BASE_URL", value: "https://api.kimi.com/coding/v1", sensitive: false },
    ]);

    const global = withKimiCodeRegionEnvironment({
      instanceId: ProviderInstanceId.make("kimi_global"),
      displayName: "Kimi Global",
      enabled: true,
      environment: [],
      config: decodeSettings({ agentId: "kimi-code", loginRegion: "global" }),
    });
    expect(global.environment).toEqual([
      { name: "KIMI_CODE_OAUTH_HOST", value: "https://auth.kimi.ai", sensitive: false },
      { name: "KIMI_CODE_BASE_URL", value: "https://api.kimi.ai/coding/v1", sensitive: false },
    ]);

    const custom = withKimiCodeRegionEnvironment({
      instanceId: ProviderInstanceId.make("kimi_custom"),
      displayName: "Kimi Custom",
      enabled: true,
      environment: [
        { name: "KIMI_CODE_OAUTH_HOST", value: "https://auth.example.com", sensitive: false },
      ],
      config: decodeSettings({ agentId: "kimi-code", loginRegion: "mainland-cn" }),
    });
    expect(custom.environment).toEqual([
      { name: "KIMI_CODE_OAUTH_HOST", value: "https://auth.example.com", sensitive: false },
      { name: "KIMI_CODE_BASE_URL", value: "https://api.kimi.com/coding/v1", sensitive: false },
    ]);
  });
});
