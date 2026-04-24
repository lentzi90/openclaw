import {
  definePluginEntry,
  type ProviderAuthContext,
  type ProviderAuthResult,
  type ProviderResolveDynamicModelContext,
  type ProviderRuntimeModel,
} from "./runtime-api.js";

const GITHUB_MODELS_BASE_URL = "https://models.github.ai/inference";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8192;

/**
 * Default model catalog for GitHub Models.
 *
 * Model IDs use the `publisher/model` format required by the GitHub Models
 * inference API (e.g. `openai/gpt-4o`). Users reference these as
 * `github-models/openai/gpt-4o` — the first slash separates the provider
 * from the model id.
 *
 * Only models from the `high` and `low` rate-limit tiers are included by
 * default. Models in the `custom` tier (e.g. gpt-5, o3, o4-mini, grok-3)
 * require specific plan entitlements and can be used via the dynamic model
 * resolver without being listed here.
 */
const DEFAULT_MODEL_IDS = [
  // OpenAI — high tier
  "openai/gpt-4.1",
  "openai/gpt-4o",
  // OpenAI — low tier
  "openai/gpt-4.1-mini",
  "openai/gpt-4.1-nano",
  "openai/gpt-4o-mini",
  // Meta — high tier
  "meta/llama-4-scout-17b-16e-instruct",
  "meta/llama-4-maverick-17b-128e-instruct-fp8",
  "meta/llama-3.3-70b-instruct",
  "meta/llama-3.2-90b-vision-instruct",
  // DeepSeek — high tier
  "deepseek/deepseek-v3-0324",
  // Cohere — high tier
  "cohere/cohere-command-r-plus-08-2024",
  // Mistral AI — low tier
  "mistral-ai/mistral-small-2503",
  "mistral-ai/mistral-medium-2505",
  "mistral-ai/codestral-2501",
  // Microsoft — low tier
  "microsoft/phi-4",
  "microsoft/phi-4-reasoning",
] as const;

/**
 * Heuristic reasoning-model detection.
 * Models whose bare name starts with `o1`, `o3`, `o4` (OpenAI reasoning
 * family), contains `deepseek-r1`, or contains `grok-3-mini` are flagged as
 * reasoning models.
 */
function isReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  // Strip optional publisher prefix for the check.
  const bare = lower.includes("/")
    ? lower.slice(lower.indexOf("/") + 1)
    : lower;
  return (
    /^o[134](\b|-)/.test(bare) ||
    bare.includes("deepseek-r1") ||
    bare.includes("grok-3-mini")
  );
}

function buildModelDefinition(modelId: string): {
  id: string;
  name: string;
  api: "openai-completions";
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
} {
  return {
    id: modelId,
    name: modelId,
    // The GitHub Models inference endpoint exposes a standard OpenAI-compatible
    // /chat/completions interface for all models regardless of publisher.
    api: "openai-completions",
    reasoning: isReasoningModel(modelId),
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  };
}

export default definePluginEntry({
  id: "github-models",
  name: "GitHub Models",
  description:
    "GitHub Models inference API — use AI models with a GitHub PAT (models.github.ai)",
  register(api) {
    api.registerProvider({
      id: "github-models",
      label: "GitHub Models",
      docsPath: "/providers/models",
      auth: [
        {
          id: "api-key",
          label: "Personal Access Token",
          hint: "Fine-grained PAT with 'Models: Read' account permission",
          kind: "api_key",
          run: async (
            ctx: ProviderAuthContext,
          ): Promise<ProviderAuthResult> => {
            const token = await ctx.prompter.text({
              message:
                "GitHub Personal Access Token (fine-grained, with Models: Read)",
              validate: (value: string) =>
                value.trim().length > 0 ? undefined : "Token is required",
            });

            const trimmedToken = token.trim();
            const defaultModelRef = `github-models/${DEFAULT_MODEL_IDS[0]}`;

            return {
              profiles: [
                {
                  profileId: "github-models:pat",
                  credential: {
                    type: "token",
                    provider: "github-models",
                    token: trimmedToken,
                  },
                },
              ],
              configPatch: {
                models: {
                  providers: {
                    "github-models": {
                      baseUrl: GITHUB_MODELS_BASE_URL,
                      api: "openai-completions",
                      headers: {
                        "X-GitHub-Api-Version": "2022-11-28",
                      },
                      models: DEFAULT_MODEL_IDS.map((id) =>
                        buildModelDefinition(id),
                      ),
                    },
                  },
                },
                agents: {
                  defaults: {
                    models: Object.fromEntries(
                      DEFAULT_MODEL_IDS.map((id) => [
                        `github-models/${id}`,
                        {},
                      ]),
                    ),
                  },
                },
              },
              defaultModel: defaultModelRef,
              notes: [
                "Create a fine-grained PAT at https://github.com/settings/personal-access-tokens/new?user_models=read",
                "The token needs the 'Models: Read' account permission.",
                "Model IDs use the publisher/model format (e.g. openai/gpt-4o).",
                "Browse available models at https://github.com/marketplace/models",
                "Rate limits depend on your GitHub / Copilot plan tier.",
              ],
            };
          },
        },
      ],

      catalog: {
        run: async () => {
          // Return a static catalog of well-known models. The GitHub Models
          // catalog endpoint (GET /catalog/models) could be used for dynamic
          // discovery in the future, but the static list is sufficient and
          // avoids needing the API key at startup.
          return {
            provider: {
              baseUrl: GITHUB_MODELS_BASE_URL,
              api: "openai-completions",
              headers: {
                "X-GitHub-Api-Version": "2022-11-28",
              },
              models: DEFAULT_MODEL_IDS.map((id) => buildModelDefinition(id)),
            },
          };
        },
      },

      resolveDynamicModel: (
        ctx: ProviderResolveDynamicModelContext,
      ): ProviderRuntimeModel | undefined => {
        // Allow any model ID to be used — the GitHub Models API will reject
        // unsupported ones. This lets users try new models from the catalog
        // without waiting for an OpenClaw update.
        const existing = ctx.modelRegistry.find("github-models", ctx.modelId);
        if (existing) {
          return undefined;
        }
        return buildModelDefinition(ctx.modelId) as ProviderRuntimeModel;
      },

      wizard: {
        setup: {
          choiceId: "github-models",
          choiceLabel: "GitHub Models",
          choiceHint: "Fine-grained PAT with Models: Read permission",
          methodId: "api-key",
        },
      },
    });
  },
});
