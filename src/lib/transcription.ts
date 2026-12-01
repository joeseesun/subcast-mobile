import { api, type CloudAsr } from "./api";
import type { Settings } from "./settings";

const SHARED_KEYS: Record<string, string> = {
  deepseek: "deepseek", mimo: "mimo", "mimo-coding-plan": "mimo-coding-plan", openai: "openai", siliconflow: "siliconflow",
  groq: "groq", glm: "zhipu", stepfun: "stepfun",
};

export function asrKeyAccounts(service: CloudAsr): string[] {
  const shared = SHARED_KEYS[service.id];
  return [`asr.${service.id}`, ...(shared ? [shared] : [])];
}

export function modelAsr(settings: Settings): CloudAsr | undefined {
  const provider = settings.providers[settings.chatProvider];
  if (!provider || (provider.group === "plan" && provider.id !== "mimo-coding-plan")) return undefined;
  const service = settings.cloudAsr[provider.id === "zhipu" ? "glm" : provider.id];
  if (!service || !SHARED_KEYS[service.id]) return undefined;
  let baseUrl = provider.baseUrl.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  if (service.protocol === "deepseek") baseUrl = baseUrl.replace(/\/v1$/, "");
  return { ...service, baseUrl };
}

export async function resolveAsr(settings: Settings): Promise<{ service?: CloudAsr; ready: boolean }> {
  const selected = settings.cloudAsr[settings.asrEngine];
  const fromModel = modelAsr(settings);
  const candidates = [selected, fromModel].filter((service): service is CloudAsr => !!service);
  for (const service of candidates) {
    const keys = service.needsKey
      ? await Promise.all(asrKeyAccounts(service).map((account) => api.hasApiKey(account))) : [];
    if (!service.needsKey || keys.some(Boolean)) return { service, ready: true };
  }
  return { service: selected ?? fromModel, ready: false };
}
