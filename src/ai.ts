import { definePlugin } from "@fraqjs/fraq";
import {
  AiService,
  resolveLanguageModels,
  type AiPluginOptions,
  type ProviderConfig,
} from "@fraqjs/plugin-ai";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

/** Whether a config item is a ProviderConfig (has sdk string) vs a directly-injected model instance. */
function isProviderConfig(
  cfg: AiPluginOptions["providers"][string],
): cfg is ProviderConfig {
  return (
    cfg != null &&
    typeof cfg === "object" &&
    "sdk" in cfg &&
    typeof cfg.sdk === "string"
  );
}

/**
 * AI model management plugin (fraq first-class citizen): provides [AiService].
 *
 * Based on @fraqjs/plugin-ai's AiService with native SDK resolution. The sole fix:
 * @ai-sdk/openai's languageModel() defaults to OpenAI **Responses API**, while third-party
 * compatibility endpoints (Zhipu GLM, DeepSeek-via-openai, etc.) only support **Chat Completions**.
 * For providers with sdk === "@ai-sdk/openai", use .chat() for instantiation; other providers
 * (deepseek/anthropic/google) reuse plugin-ai's resolveLanguageModels.
 *
 * config.json format is identical to plugin-ai (providers[].sdk), transparent to the configurator.
 */
export const AiPlugin = definePlugin({
  name: "ai",
  provides: [AiService],
  async apply(ctx, options: AiPluginOptions) {
    const models: Record<string, Exclude<LanguageModel, string>> = {};
    for (const [name, cfg] of Object.entries(options.providers)) {
      if (!isProviderConfig(cfg)) {
        // Directly-injected model instances (not ProviderConfig)
        for (const [modelName, model] of Object.entries(cfg))
          models[`${name}/${modelName}`] = model as Exclude<
            LanguageModel,
            string
          >;
      } else if (cfg.sdk === "@ai-sdk/openai") {
        // Compatibility endpoint via Chat Completions (GLM etc. don't support Responses API)
        const provider = createOpenAI(cfg.options);
        for (const m of cfg.models) models[`${name}/${m}`] = provider.chat(m);
      } else {
        // Native SDK providers (deepseek/anthropic/google) reuse plugin-ai parsing
        const resolved = await resolveLanguageModels(cfg);
        resolved.forEach((model, idx) => {
          models[`${name}/${cfg.models[idx]}`] = model as Exclude<
            LanguageModel,
            string
          >;
        });
      }
    }
    ctx.provide(
      AiService,
      new AiService({
        models,
        aliases: options.aliases ?? {},
        defaultModel: options.defaultModel ?? Object.keys(models)[0],
      }),
    );
  },
});
