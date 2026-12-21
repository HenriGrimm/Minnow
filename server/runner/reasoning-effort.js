const REASONING_EFFORT_OPTIONS = [
  "off",
  "on",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];
const EFFORT_SET = new Set(REASONING_EFFORT_OPTIONS);
const COMPOSER_REASONING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];
const QWEN38_REASONING_OPTIONS = [
  "off",
  "low",
  "medium",
  "high"
];
const QWEN4_REASONING_OPTIONS = ["off", "low", "high", "xhigh"];
const GLM53_REASONING_OPTIONS = [
  "low",
  "high",
  "max"
];
const DEEPSEEK_V4_REASONING_OPTIONS = [
  "off",
  "low",
  "high",
  "max"
];
function isDeepSeekV4ModelId(modelId) {
  if (!modelId) return false;
  return /(?:^|\/)deepseek-(?:flash|v4(?:[._-]\d+)?-(?:flash|pro))$/i.test(modelId);
}
function isQwen38ModelId(modelId) {
  if (!modelId) return false;
  return /(?:^|[^a-z0-9])qwen3[._]8(?![0-9])/i.test(modelId);
}
function nemoChonkNanoReasoning(modelId, apiKind) {
  if (apiKind && apiKind !== "openai-v1" && apiKind !== "lm-studio-v0") return;
  if (!/(?:^|[^a-z0-9])(?:nemo[-_. ]?chonk|mistral[-_. ]?5)[-_. ]?nano(?![a-z0-9])/i.test(modelId ?? "")) return;
  return { reasoning: true, reasoningAllowedOptions: ["low", "high", "max"], reasoningDefault: "high" };
}
function isQwen4ModelId(modelId) {
  return /(?:^|[^a-z0-9])qwen4[-_]35b[-_]a3b(?![a-z0-9])/i.test(modelId ?? "")
    || /(?:^|\/)qwen4(?::(?:latest|35b-a3b(?:-[a-z0-9_.-]+)?))?$/i.test(modelId ?? "");
}
function normalizeQwen4Effort(value) {
  if (value === "none") return "off";
  if (value === "minimal") return "low";
  if (value === "medium" || value === "on") return "high";
  if (value === "max" || value === "extra_high" || value === "extra high") return "xhigh";
  return QWEN4_REASONING_OPTIONS.includes(value) ? value : undefined;
}
function qwen4ReasoningOptions(advertised = []) {
  if (!Array.isArray(advertised)) return [...QWEN4_REASONING_OPTIONS];
  const levels = new Set(advertised.filter((value) => value !== "on").map(normalizeQwen4Effort));
  return QWEN4_REASONING_OPTIONS.some((value) => value !== "off" && levels.has(value))
    ? QWEN4_REASONING_OPTIONS.filter((value) => levels.has(value))
    : advertised.includes("on") ? (levels.has("off") ? ["off", "on"] : ["on"])
    : [...QWEN4_REASONING_OPTIONS];
}
function qwen4ReasoningDefault(allowed = [], advertised) {
  if (advertised === "on" && allowed.includes("on")) return "on";
  const level = normalizeQwen4Effort(advertised);
  if (level && allowed.includes(level)) return level;
  return allowed.includes("high") ? "high" : allowed.find((option) => option !== "off");
}
function isGlm53ModelId(modelId) {
  if (!modelId) return false;
  return /(?:^|[^a-z0-9])glm[-_.]?5[._-]?3(?:[^0-9]|$)/i.test(modelId);
}
function isComposerReasoningLevel(value) {
  return COMPOSER_REASONING_LEVELS.includes(value);
}
function normalizeReasoningCatalogValue(value, modelId) {
  if (value === "xhigh" || value === "extra_high" || value === "extra high") {
    return isGlm53ModelId(modelId) ? "max" : "xhigh";
  }
  if (value === "none") return "off";
  return isReasoningEffortOption(value) ? value : void 0;
}
function isReasoningEffortOption(value) {
  return typeof value === "string" && EFFORT_SET.has(value);
}
function normalizeReasoningAllowedOptions(raw, modelId) {
  const seen = /* @__PURE__ */ new Set();
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const mapped = normalizeReasoningCatalogValue(value, modelId) ?? value;
    seen.add(mapped);
  }
  return REASONING_EFFORT_OPTIONS.filter((option) => seen.has(option));
}
function modelHasSelectableReasoningEffort(caps) {
  return (caps?.reasoningAllowedOptions?.length ?? 0) >= 2;
}
function modelHasReasoningEffortLevels(caps) {
  const allowed = caps?.reasoningAllowedOptions ?? [];
  return allowed.some((o) => isComposerReasoningLevel(o));
}
function modelUsesComposerReasoningDropdown(caps) {
  return modelUsesComposerReasoningLevelDropdown(caps);
}
function modelUsesComposerThinkingToggle(caps) {
  if (modelUsesComposerReasoningDropdown(caps)) return false;
  const allowed = caps?.reasoningAllowedOptions ?? [];
  if (allowed.includes("off") && allowed.includes("on")) return true;
  return allowed.length === 0 && caps?.reasoning !== false;
}
function modelUsesAlwaysOnReasoning(caps) {
  const allowed = caps?.reasoningAllowedOptions ?? [];
  if (allowed.length === 0) return false;
  return !allowed.includes("off") && allowed.some((option) => isComposerReasoningLevel(option));
}
function modelShowsComposerBrainToggle(caps) {
  if (modelUsesAlwaysOnReasoning(caps)) return false;
  return modelUsesComposerReasoningDropdown(caps) || modelUsesComposerThinkingToggle(caps);
}
function getComposerReasoningLevelOptions(allowed) {
  return COMPOSER_REASONING_LEVELS.filter((o) => allowed.includes(o));
}
function getComposerReasoningBinaryOptions(allowed) {
  const normalized = normalizeReasoningAllowedOptions(allowed);
  const options = [];
  if (normalized.includes("off")) options.push("off");
  if (normalized.includes("on")) options.push("on");
  return options;
}
function modelUsesComposerReasoningLevelDropdown(caps) {
  return modelHasReasoningEffortLevels(caps);
}
function modelUsesComposerReasoningBinaryDropdown(_caps) {
  return false;
}
function defaultComposerReasoningLevel(caps) {
  const levels = getComposerReasoningLevelOptions(caps?.reasoningAllowedOptions ?? []);
  if (levels.length === 0) return void 0;
  const catalogDefault = caps?.reasoningDefault;
  if (catalogDefault && levels.includes(catalogDefault)) return catalogDefault;
  if (levels.includes("medium")) return "medium";
  return levels[0];
}
function formatReasoningEffortLabel(option) {
  switch (option) {
    case "off":
      return "Off";
    case "on":
      return "On";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra high";
    case "max":
      return "Max";
    default:
      return option;
  }
}
function inferReasoningOptionsFromModelId(modelId, apiKind) {
  const nano = nemoChonkNanoReasoning(modelId, apiKind);
  if (nano) return nano.reasoningAllowedOptions;
  if (isQwen4ModelId(modelId) && (!apiKind || apiKind === "openai-v1" || apiKind === "lm-studio-v0")) {
    return [...QWEN4_REASONING_OPTIONS];
  }
  if (isGlm53ModelId(modelId)) {
    return [...GLM53_REASONING_OPTIONS];
  }
  if (isQwen38ModelId(modelId)) {
    return [...QWEN38_REASONING_OPTIONS];
  }
  // OpenAI-compatible /models responses vary by provider. An API shape or
  // model name does not establish which effort values the provider accepts.
  return [];
}
function ensureQwen38ReasoningAllowedOptions(modelId, allowed) {
  if (!isQwen38ModelId(modelId)) return allowed;
  const hasLevels = allowed.some((o) => isComposerReasoningLevel(o));
  if (hasLevels) {
    return normalizeReasoningAllowedOptions(
      [...allowed, ...QWEN38_REASONING_OPTIONS],
      modelId
    );
  }
  return [...QWEN38_REASONING_OPTIONS];
}
function ensureGlm53ReasoningAllowedOptions(modelId, allowed) {
  if (!isGlm53ModelId(modelId)) return allowed;
  return [...GLM53_REASONING_OPTIONS];
}
function ensureDeepSeekV4ReasoningAllowedOptions(modelId, allowed) {
  return allowed;
}
function legacyMtplxReasoningEffort(effort, caps, modelId) {
  const allowed = caps?.reasoningAllowedOptions ?? [];
  return caps?.reasoningSource === "mtplx" && effort === "high" && isQwen38ModelId(modelId) &&
    !allowed.includes("high") && allowed.includes("xhigh") ? "xhigh" : effort;
}
function resolveEffectiveReasoningEffort(chat, caps, inheritedResolved, modelId) {
  const allowed = caps?.reasoningAllowedOptions ?? [];
  if (allowed.length === 0) return void 0;
  const effort = legacyMtplxReasoningEffort(chat.reasoningEffort, caps, modelId);
  if (effort === "off" && !modelUsesAlwaysOnReasoning(caps)) {
    return "off";
  }
  if (effort && allowed.includes(effort)) {
    return effort;
  }
  if (caps?.reasoningSource === "mtplx" && inheritedResolved === "off" && allowed.includes("off")) return "off";
  if (inheritedResolved === "on") {
    const catalogDefault2 = caps?.reasoningDefault;
    if (catalogDefault2 && catalogDefault2 !== "off" && allowed.includes(catalogDefault2)) {
      return catalogDefault2;
    }
    if (allowed.includes("medium")) return "medium";
    if (allowed.includes("max")) return "max";
    if (allowed.includes("on")) return "on";
  }
  const catalogDefault = caps?.reasoningDefault;
  if (catalogDefault && allowed.includes(catalogDefault)) {
    return catalogDefault;
  }
  if (inheritedResolved === "off" && allowed.includes("off")) {
    return "off";
  }
  return allowed[0];
}
export {
  nemoChonkNanoReasoning,
  DEEPSEEK_V4_REASONING_OPTIONS,
  GLM53_REASONING_OPTIONS,
  QWEN38_REASONING_OPTIONS,
  QWEN4_REASONING_OPTIONS,
  REASONING_EFFORT_OPTIONS,
  defaultComposerReasoningLevel,
  ensureGlm53ReasoningAllowedOptions,
  ensureDeepSeekV4ReasoningAllowedOptions,
  ensureQwen38ReasoningAllowedOptions,
  formatReasoningEffortLabel,
  getComposerReasoningBinaryOptions,
  getComposerReasoningLevelOptions,
  inferReasoningOptionsFromModelId,
  legacyMtplxReasoningEffort,
  isComposerReasoningLevel,
  isGlm53ModelId,
  isDeepSeekV4ModelId,
  isQwen38ModelId,
  isQwen4ModelId,
  isReasoningEffortOption,
  modelHasReasoningEffortLevels,
  modelHasSelectableReasoningEffort,
  modelShowsComposerBrainToggle,
  modelUsesAlwaysOnReasoning,
  modelUsesComposerReasoningBinaryDropdown,
  modelUsesComposerReasoningDropdown,
  modelUsesComposerReasoningLevelDropdown,
  modelUsesComposerThinkingToggle,
  normalizeReasoningAllowedOptions,
  normalizeReasoningCatalogValue,
  normalizeQwen4Effort,
  qwen4ReasoningDefault,
  qwen4ReasoningOptions,
  resolveEffectiveReasoningEffort
};
