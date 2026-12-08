import { api, type CloudAsr } from "./api";
import { MIMO_PLAN_ID } from "./mimo";
import type { Settings } from "./settings";

const SHARED_KEYS: Record<string, string> = {
  deepseek: "deepseek",
  mimo: "mimo",
  [MIMO_PLAN_ID]: MIMO_PLAN_ID,
  openai: "openai",
  siliconflow: "siliconflow",
  groq: "groq",
  glm: "zhipu",
  stepfun: "stepfun",
};

export function asrKeyAccounts(service: CloudAsr): string[] {
  const shared = SHARED_KEYS[service.id];
  return [`asr.${service.id}`, ...(shared ? [shared] : [])];
}

export function modelAsr(settings: Settings): CloudAsr | undefined {
  const provider = settings.providers[settings.chatProvider];
  if (!provider) return undefined;
  const serviceId = provider.id === "zhipu" ? "glm" : provider.id;
  const service = settings.cloudAsr[serviceId];
  if (!service || !SHARED_KEYS[service.id]) return undefined;
  let baseUrl = provider.baseUrl.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  if (service.protocol === "deepseek") baseUrl = baseUrl.replace(/\/v1$/, "");
  return { ...service, baseUrl };
}

export async function resolveAsr(settings: Settings): Promise<{ service?: CloudAsr; ready: boolean }> {
  const selected = settings.asrEngine === "model" ? undefined : settings.cloudAsr[settings.asrEngine];
  const fromModel = modelAsr(settings);
  const candidates = (settings.asrEngine === "model" ? [fromModel] : [selected, fromModel])
    .filter((service): service is CloudAsr => !!service);
  for (const service of candidates) {
    const keys = service.needsKey
      ? await Promise.all(asrKeyAccounts(service).map((account) => api.hasApiKey(account)))
      : [];
    if (!service.needsKey || keys.some(Boolean)) return { service, ready: true };
  }
  return { service: selected ?? fromModel, ready: false };
}
