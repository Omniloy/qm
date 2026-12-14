import { setProviderBaseUrls } from "../src/model/provider-endpoints.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  auxiliaryModelFor,
  auxiliaryModelForProvider,
  defaultModelForHarness,
  defaultModelForProvider,
  modelServiceable,
  modelSelectableForHarness,
  modelSupportedByHarness,
  onlyProvider,
  resolveModel,
  getRequiredModel,
  MODEL_PROVIDERS,
  SELECTABLE_BASE_MODELS,
  contextTokenBudgetForModel,
  codexProviderModelId,
  codexSubscriptionModelId,
  canonicalModelId,
  modelSupportsFastMode,
  modelIdReserved,
  selectableBaseModels,
  DEFAULT_WEBUI_MODEL_IDS,
  FAST_MODE_MODEL_IDS,
  voiceModelFor,
} from "../src/model/pi-models.ts";

test("every selectable base model resolves against the pi-ai registry", () => {
  for (const m of SELECTABLE_BASE_MODELS) {
    const model = getRequiredModel(m.id);
    assert.equal(model.id, m.id);
    assert.ok(
      ["anthropic", "openai", "openrouter"].includes(String(model.provider)),
      `${m.id} has unexpected provider ${model.provider}`,
    );
  }
});

test("selectable models span providers (multi-provider is wired)", () => {
  const providers = new Set(SELECTABLE_BASE_MODELS.map((m) => getRequiredModel(m.id).provider));
  assert.ok(providers.has("anthropic"), "expected at least one Anthropic model");
  assert.ok(providers.has("openai"), "expected at least one OpenAI model (gpt-6)");
  assert.ok(providers.has("openrouter"), "expected an OpenRouter-hosted open-model option");
});

test("codex subscription ids stay namespaced inside QM and bare toward the provider", () => {
  assert.equal(codexSubscriptionModelId("gpt-6.2-sol"), "codex/gpt-6.2-sol");
  assert.equal(codexSubscriptionModelId("codex/gpt-6.2-sol"), "codex/gpt-6.2-sol");
  assert.equal(codexProviderModelId("codex/gpt-6.2-sol"), "gpt-6.2-sol");
  assert.equal(codexProviderModelId("gpt-6.2-sol"), "gpt-6.2-sol");
  const subscription = getRequiredModel("codex/gpt-6.2-sol");
  assert.equal(subscription.id, "codex/gpt-6.2-sol");
  assert.equal(String(subscription.provider), "openai-codex");
  assert.equal(getRequiredModel(codexProviderModelId(subscription.id)).provider, "openai");
});

test("unknown models are not silently accepted", () => {
  assert.equal(resolveModel("claude-not-a-real-model"), undefined);
  assert.throws(() => getRequiredModel("claude-not-a-real-model"), /Unsupported model/);
});

test("native harnesses reject cross-provider pins and choose their own defaults", () => {
  assert.equal(modelSupportedByHarness("claude-opus-4-8", "claude"), true);
  assert.equal(modelSupportedByHarness("gpt-6.2-sol", "claude"), false);
  assert.equal(modelSupportedByHarness("gpt-6.2-sol", "codex"), true);
  assert.equal(modelSupportedByHarness("claude-opus-4-8", "codex"), false);
  assert.equal(modelSupportedByHarness("claude-future-9", "claude"), true);
  assert.equal(modelSupportedByHarness("gpt-future-9", "codex"), true);
  assert.equal(defaultModelForHarness("codex", "claude-opus-4-8"), "gpt-6.2-sol");
});

test("pi is offered OpenAI, the Claude harness is offered Anthropic, and neither crosses", () => {
  for (const claudeModel of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-4-8", "claude-fable-5-1"]) {
    assert.equal(modelSelectableForHarness(claudeModel, "pi"), false, `${claudeModel} must not be offered for pi`);
    assert.equal(modelSelectableForHarness(claudeModel, "claude"), true, `${claudeModel} belongs to claude`);
  }
  for (const openaiModel of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]) {
    assert.equal(modelSelectableForHarness(openaiModel, "pi"), true, `${openaiModel} must be offered for pi`);
    assert.equal(modelSelectableForHarness(openaiModel, "claude"), false, `${openaiModel} is not a claude model`);
  }
  assert.equal(modelSelectableForHarness("openrouter/auto", "pi"), true, "pi keeps its OpenRouter route");
  assert.equal(modelSelectableForHarness("claude-sonnet-5-5", "opencode"), true, "only pi is repointed");
  assert.equal(modelSelectableForHarness(undefined, "pi"), false);
});

test("narrowing what may be picked never narrows what a harness can run", () => {
  assert.equal(
    modelSupportedByHarness("claude-opus-5-5", "pi"),
    true,
    "resolution is untouched, so a deployment already pointed at it keeps working",
  );
  assert.equal(defaultModelForHarness("pi"), "claude-opus-5-5", "and the shipped default does not move");
});

test("the default base model follows the providers a deployment can actually bill", () => {
  for (const provider of MODEL_PROVIDERS) {
    const only = onlyProvider(provider);
    const chosen = defaultModelForHarness("pi", undefined, only);
    assert.equal(
      modelServiceable(chosen, only),
      true,
      `a ${provider}-only deployment must default to a model ${provider} can serve, got ${chosen}`,
    );
  }
  assert.equal(defaultModelForHarness("pi", undefined, onlyProvider("openrouter")), "openrouter/auto");
  assert.equal(defaultModelForHarness("pi", undefined, onlyProvider("openai")), "gpt-6.2-sol");
});

test("provider-blind callers and explicit pins keep the shipped default", () => {
  assert.equal(defaultModelForHarness("pi"), "claude-opus-5-5");
  assert.equal(defaultModelForHarness("pi", undefined, onlyProvider("anthropic")), "claude-opus-5-5");
  assert.equal(
    defaultModelForHarness("pi", "claude-sonnet-5-5", onlyProvider("openrouter")),
    "claude-sonnet-5-5",
    "an explicit pin is never silently swapped — the mismatch is rejected at config load instead",
  );
  assert.equal(
    defaultModelForHarness("pi", undefined, { anthropic: false, openai: false, openrouter: false }),
    "claude-opus-5-5",
    "with no provider at all the shipped default stands rather than an arbitrary pick",
  );
});

test("a provider that cannot serve a harness has no default model for it", () => {
  assert.equal(defaultModelForProvider("pi", "openrouter"), "openrouter/auto");
  assert.equal(defaultModelForProvider("codex", "openai"), "gpt-6.2-sol");
  assert.equal(defaultModelForProvider("claude", "anthropic"), "claude-opus-5-5");
  assert.equal(defaultModelForProvider("codex", "anthropic"), undefined, "the Codex CLI runs no Anthropic model");
  assert.equal(defaultModelForProvider("claude", "openrouter"), undefined, "the Claude CLI runs no OpenRouter model");
  assert.equal(defaultModelForProvider("opencode", "openrouter"), undefined, "opencode has no OpenRouter route");
});

test("the curated catalog contains only current model families", () => {
  assert.deepEqual(
    SELECTABLE_BASE_MODELS.map((model) => model.id),
    [
      "claude-opus-5-5",
      "claude-fable-5-1",
      "claude-opus-4-8",
      "claude-sonnet-5-5",
      "claude-haiku-4-5",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6.3-astra",
      "gpt-6-luna",
      "openrouter/auto",
    ],
  );
  assert.equal(getRequiredModel("gpt-6.3-astra").contextWindow, 1_050_000);
  assert.equal(getRequiredModel("gpt-6.2-sol").contextWindow, 1_050_000);
  assert.equal(getRequiredModel("claude-sonnet-5-5").contextWindow, 1_000_000);
  assert.equal(getRequiredModel("gpt-6-luna").contextWindow, 1_050_000);
  assert.deepEqual(getRequiredModel("gpt-6.2-sol").cost, {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  });
  assert.deepEqual(getRequiredModel("gpt-6-luna").cost, {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
  });
});

test("GPT-6.1 Terra is priced, sized and fast-mode capable like the rest of the GPT-6 family", () => {
  const terra = getRequiredModel("gpt-6.1-terra");
  assert.equal(terra.provider, "openai");
  assert.equal(terra.api, "openai-responses");
  assert.equal(terra.contextWindow, 1_050_000);
  assert.equal(terra.maxTokens, 128_000);
  assert.deepEqual(terra.cost, {
    input: 1,
    output: 5,
    cacheRead: 0.05,
    cacheWrite: 1.25,
    tiers: [{ inputTokensAbove: 272_000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
  });
  assert.equal(terra.thinkingLevelMap?.off, "none");
  assert.equal(terra.thinkingLevelMap?.max, "max");
  assert.equal(modelSupportsFastMode("gpt-6.1-terra"), true);
  assert.ok(FAST_MODE_MODEL_IDS.includes("gpt-6.1-terra"));
  assert.ok(DEFAULT_WEBUI_MODEL_IDS.includes("gpt-6.1-terra"));
});

test("the ChatGPT-subscription Terra keeps its namespaced identity", () => {
  const subscription = getRequiredModel("codex/gpt-6.1-terra");
  assert.equal(subscription.id, "codex/gpt-6.1-terra");
  assert.equal(subscription.provider, "openai-codex");
  assert.equal(subscription.api, "openai-codex-responses");
});

test("the voice model follows the provider of the default model", () => {
  assert.equal(voiceModelFor("gpt-6.2-sol"), "gpt-6.1-terra");
  assert.equal(voiceModelFor("gpt-6.3-astra"), "gpt-6.1-terra");
  assert.equal(voiceModelFor("codex/gpt-6.2-sol"), "codex/gpt-6.1-terra");
  assert.equal(voiceModelFor("claude-opus-5-5"), "claude-sonnet-5-5");
  assert.equal(voiceModelFor("claude-haiku-4-5"), "claude-sonnet-5-5");
  assert.equal(voiceModelFor("openrouter/auto"), undefined);
  assert.equal(voiceModelFor("not-a-model"), undefined);
});

test("retired model ids resolve to their successors and stay out of every catalog", () => {
  const successors = {
    "gpt-6.1-sol": "gpt-6.2-sol",
    "gpt-6-astra": "gpt-6.3-astra",
    "gpt-6.2-astra": "gpt-6.3-astra",
    "gpt-5.6-sol": "gpt-6.2-sol",
    "gpt-5.6-terra": "gpt-6.2-sol",
    "gpt-5.6-luna": "gpt-6-luna",
    "gpt-6-sol": "gpt-6.2-sol",
    "claude-sonnet-5": "claude-sonnet-5-5",
    "claude-opus-5": "claude-opus-5-5",
    "claude-fable-5": "claude-fable-5-1",
  };
  for (const [retired, successor] of Object.entries(successors)) {
    assert.equal(canonicalModelId(retired), successor);
    assert.equal(getRequiredModel(retired).id, successor);
    assert.equal(modelSupportsFastMode(retired), modelSupportsFastMode(successor), retired);
    assert.equal(modelIdReserved(retired), true, retired);
    assert.equal(
      selectableBaseModels(true).some((model) => model.id === retired),
      false,
      `${retired} is back in the base catalog`,
    );
    assert.equal(DEFAULT_WEBUI_MODEL_IDS.includes(retired), false, `${retired} is back in the web picker`);
  }
  assert.equal(canonicalModelId("codex/gpt-5.6-terra"), "codex/gpt-6.2-sol");
  assert.equal(getRequiredModel("codex/gpt-5.6-terra").id, "codex/gpt-6.2-sol");
  assert.equal(canonicalModelId("claude-opus-4-8"), "claude-opus-4-8");
});

test("auxiliary models come from the configured base model's own provider", () => {
  assert.equal(
    auxiliaryModelFor("claude-opus-5-5"),
    "claude-haiku-4-5",
    "the deployment default resolves an Anthropic auxiliary",
  );
  assert.equal(auxiliaryModelFor("claude-opus-4-8"), "claude-haiku-4-5");
  assert.equal(auxiliaryModelFor("claude-fable-5-1"), "claude-haiku-4-5");
  assert.equal(
    auxiliaryModelFor("gpt-6.2-sol"),
    "gpt-6-luna",
    "an OpenAI deployment gets an OpenAI auxiliary, never Haiku",
  );
  assert.equal(auxiliaryModelFor("gpt-6.3-astra"), "gpt-6-luna");
});

test("the Anthropic auxiliary is resolvable by provider, so Anthropic-only surfaces keep working", () => {
  assert.equal(auxiliaryModelForProvider("anthropic"), "claude-haiku-4-5");
  assert.equal(auxiliaryModelForProvider("openai"), "gpt-6-luna");
  assert.equal(auxiliaryModelForProvider("nope"), undefined);
  assert.ok(
    modelSupportedByHarness(auxiliaryModelForProvider("openai"), "codex"),
    "the OpenAI auxiliary is codex-supported, so the codex judge default it derives from stays live",
  );
});

test("auxiliary selection falls back to the base model when its provider has no cheaper sibling", () => {
  assert.equal(
    auxiliaryModelFor("openrouter/auto"),
    "openrouter/auto",
    "the only OpenRouter entry is its own auxiliary",
  );
  assert.equal(
    auxiliaryModelFor("claude-not-a-real-model"),
    "claude-not-a-real-model",
    "an unresolvable base is returned untouched",
  );
});

test("an auxiliary is never less serviceable than the base model it was derived from", () => {
  const providerSets = [
    { anthropic: true, openai: false, openrouter: false },
    { anthropic: false, openai: true, openrouter: false },
    { anthropic: false, openai: false, openrouter: true },
    { anthropic: false, openai: false, openrouter: false },
  ];
  for (const m of SELECTABLE_BASE_MODELS) {
    const auxiliary = auxiliaryModelFor(m.id);
    assert.equal(
      getRequiredModel(auxiliary).provider,
      getRequiredModel(m.id).provider,
      `${m.id} resolved a cross-provider auxiliary (${auxiliary})`,
    );
    for (const providers of providerSets) {
      assert.equal(
        modelServiceable(auxiliary, providers),
        modelServiceable(m.id, providers),
        `${m.id} -> ${auxiliary} changed serviceability under ${JSON.stringify(providers)}`,
      );
    }
  }
});

test("context token budget is half of each model's real input room", () => {
  const fable51 = getRequiredModel("claude-fable-5-1");
  assert.equal(fable51.contextWindow, 1_000_000);
  assert.equal(fable51.maxTokens, 128_000);
  assert.deepEqual(fable51.cost, {
    input: 10,
    output: 50,
    cacheRead: 0.25,
    cacheWrite: 12.5,
    tiers: undefined,
  });
  assert.equal(contextTokenBudgetForModel("claude-fable-5-1"), 150_000, "a 1M window is capped, not halved");
  const opus55 = getRequiredModel("claude-opus-5-5");
  assert.equal(opus55.contextWindow, 1_000_000);
  assert.equal(opus55.maxTokens, 128_000);
  assert.equal(String(opus55.provider), "anthropic");
  assert.deepEqual(opus55.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, tiers: undefined });
  assert.equal(contextTokenBudgetForModel("claude-opus-5-5"), 150_000);
  assert.equal(contextTokenBudgetForModel("gpt-6.2-sol"), 150_000);
  assert.equal(contextTokenBudgetForModel("claude-not-a-real-model"), undefined);
  for (const m of SELECTABLE_BASE_MODELS) {
    const budget = contextTokenBudgetForModel(m.id);
    assert.ok(budget !== undefined && budget >= 60_000, `${m.id} budget ${budget} suspiciously small`);
    assert.ok(budget <= 150_000, `${m.id} budget ${budget} exceeds the cap`);
  }
});

test("personal models retain canonical endpoints when org endpoints are overridden", () => {
  const ids = ["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra"];
  const canonical = new Map(ids.map((id) => [id, getRequiredModel(id).baseUrl]));
  setProviderBaseUrls({ anthropic: "https://org.invalid/anthropic", openai: "https://org.invalid/openai" });
  try {
    for (const id of ids) {
      assert.match(getRequiredModel(id).baseUrl, /^https:\/\/org\.invalid\//);
      assert.equal(getRequiredModel(id, false).baseUrl, canonical.get(id));
      assert.equal(resolveModel(id, false)?.baseUrl, canonical.get(id));
    }
  } finally {
    setProviderBaseUrls({});
  }
});
