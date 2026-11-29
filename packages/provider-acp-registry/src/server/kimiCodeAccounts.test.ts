import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { AcpRegistrySettings } from "../settings.ts";
import { withKimiCodeAccountHome } from "./kimiCodeAccounts.ts";

const layer = TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer));
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

it.layer(layer)("Kimi Code account homes", (it) => {
  it.effect("keeps the existing login and gives each additional account a stable home", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const path = yield* Path.Path;
      const makeInput = (instanceId: string, homeMode: "default" | "isolated") => ({
        instanceId: ProviderInstanceId.make(instanceId),
        displayName: instanceId,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "kimi-code", homeMode }),
      });

      const existing = yield* withKimiCodeAccountHome(makeInput("kimi", "default"));
      const second = yield* withKimiCodeAccountHome(makeInput("kimi_work", "isolated"));
      const recreated = yield* withKimiCodeAccountHome(makeInput("kimi_work", "isolated"));
      const third = yield* withKimiCodeAccountHome(makeInput("kimi_personal", "isolated"));
      const expectedSecondHome = path.join(
        host.paths.stateDir,
        "provider-homes",
        "kimi-code",
        "kimi_work",
      );

      expect(existing.environment).toEqual([]);
      expect(second.environment).toEqual([
        { name: "KIMI_CODE_HOME", value: expectedSecondHome, sensitive: false },
      ]);
      expect(recreated.environment).toEqual(second.environment);
      expect(third.environment[0]?.value).toBe(
        path.join(host.paths.stateDir, "provider-homes", "kimi-code", "kimi_personal"),
      );
    }),
  );

  it.effect("leaves other agents and an explicit Kimi home untouched", () =>
    Effect.gen(function* () {
      const other = yield* withKimiCodeAccountHome({
        instanceId: ProviderInstanceId.make("other"),
        displayName: "Other",
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "other-agent", homeMode: "isolated" }),
      });
      const explicit = yield* withKimiCodeAccountHome({
        instanceId: ProviderInstanceId.make("kimi_work"),
        displayName: "Kimi Work",
        enabled: true,
        environment: [{ name: "KIMI_CODE_HOME", value: "/explicit/kimi-home", sensitive: false }],
        config: decodeSettings({ agentId: "kimi-code", homeMode: "isolated" }),
      });

      expect(other.environment).toEqual([]);
      expect(explicit.environment).toEqual([
        { name: "KIMI_CODE_HOME", value: "/explicit/kimi-home", sensitive: false },
      ]);
    }),
  );
});
