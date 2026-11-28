import { LOCAL_GATEWAY_ORIGIN } from "@/constant/app-mode";
import i18n from "@/i18n";
import { gatewayFetch } from "@/services/api/gateway-status";

export type LocalLlmSettings = {
    model: string;
    mmproj: string;
    chatHandler: string;
};

export type LocalLlmModels = {
    models: string[];
    mmprojs: string[];
    chatHandlers: string[];
};

// 仅通知当前页面更新展示，配置的唯一持久化来源仍是网关。
export const LOCAL_LLM_SETTINGS_CHANGED_EVENT = "local-llm-settings-changed";

export function isLocalLlmSettings(value: unknown): value is LocalLlmSettings {
    if (!value || typeof value !== "object") return false;
    const settings = value as Partial<LocalLlmSettings>;
    return typeof settings.model === "string" && typeof settings.mmproj === "string" && typeof settings.chatHandler === "string";
}

async function requestLocalLlm(path: string, init?: RequestInit) {
    const response = await gatewayFetch(`${LOCAL_GATEWAY_ORIGIN}/api/settings/local-llm${path}`, {
        ...init,
        cache: "no-store",
        signal: AbortSignal.timeout(30000),
    });
    const data: unknown = await response.json().catch(() => null);
    const payload = data && typeof data === "object" ? data as Record<string, unknown> : null;
    if (!response.ok || payload?.ok !== true) {
        const error = payload?.error;
        const detail = error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "";
        throw new Error(detail || (response.ok ? i18n.t("config.localLlm.invalidResponse") : i18n.t("config.localLlm.requestFailed", { status: response.status })));
    }
    return payload;
}

export async function getLocalLlmSettings(): Promise<LocalLlmSettings> {
    const data = await requestLocalLlm("");
    if (!isLocalLlmSettings(data.settings)) throw new Error(i18n.t("config.localLlm.invalidResponse"));
    return data.settings;
}

export async function getLocalLlmModels(): Promise<LocalLlmModels> {
    const data = await requestLocalLlm("/models");
    const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
    if (!isStringList(data.models) || !isStringList(data.mmprojs) || !isStringList(data.chatHandlers)) {
        throw new Error(i18n.t("config.localLlm.invalidResponse"));
    }
    return { models: data.models, mmprojs: data.mmprojs, chatHandlers: data.chatHandlers };
}

export async function saveLocalLlmSettings(settings: LocalLlmSettings): Promise<LocalLlmSettings> {
    const data = await requestLocalLlm("", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: settings.model, mmproj: settings.mmproj, chatHandler: settings.chatHandler }),
    });
    if (!isLocalLlmSettings(data.settings)) throw new Error(i18n.t("config.localLlm.invalidResponse"));
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(LOCAL_LLM_SETTINGS_CHANGED_EVENT, { detail: data.settings }));
    return data.settings;
}
