import { saveAs } from "file-saver";

import i18n from "@/i18n";
import { normalizePromptCloudConfig, useConfigStore, type AiConfig, type WebdavSyncConfig } from "@/stores/use-config-store";
import { usePromptSourceStore, type PromptSourceSchedule } from "@/stores/use-prompt-source-store";
import type { PromptSource } from "@/services/api/prompt-source-presets";
import { getLocalLlmSettings, isLocalLlmSettings, saveLocalLlmSettings, type LocalLlmSettings } from "@/services/api/local-llm";

type AppConfigFile = {
    app: "infinite-canvas";
    version: 1;
    exportedAt: string;
    secretsStripped?: boolean;
    config: AiConfig;
    webdav: WebdavSyncConfig;
    localLlm?: LocalLlmSettings;
    promptSources: {
        sources: PromptSource[];
        schedule: PromptSourceSchedule;
    };
};

const SECRET_KEY = /^(apiKey|password|token|secret|accessKey|secretKey|authorization)$|(apiKey|accessKey|secretKey|api_key|access_key|secret_key)$/i;

function redactSecrets<T>(value: T): T {
    if (Array.isArray(value)) return value.map((item) => redactSecrets(item)) as T;
    if (!value || typeof value !== "object") return value;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        result[key] = SECRET_KEY.test(key) ? "" : redactSecrets(item);
    }
    return result as T;
}

export async function exportAppConfig() {
    const localLlm = await getLocalLlmSettings();
    const { config, webdav } = useConfigStore.getState();
    const { sources, schedule } = usePromptSourceStore.getState();
    const data: AppConfigFile = redactSecrets({ app: "infinite-canvas", version: 1, exportedAt: new Date().toISOString(), secretsStripped: true, config, webdav, promptSources: { sources, schedule }, localLlm });
    saveAs(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }), "infinite-canvas-config.json");
}

export async function importAppConfig(file: File) {
    let data: AppConfigFile;
    try {
        data = JSON.parse(await file.text()) as AppConfigFile;
    } catch {
        throw new Error(i18n.t("config.invalidFile"));
    }
    if (!data || data.app !== "infinite-canvas" || data.version !== 1 || !data.config || !data.webdav || !data.promptSources) throw new Error(i18n.t("config.invalidFile"));
    if (data.localLlm !== undefined && !isLocalLlmSettings(data.localLlm)) throw new Error(i18n.t("config.invalidFile"));
    const current = useConfigStore.getState();
    let nextConfig = normalizePromptCloudConfig(data.config);
    if (data.secretsStripped) {
        nextConfig.channels = nextConfig.channels.map((channel) => {
            if (channel.apiKey) return channel;
            const existing = current.config.channels.find((item) => item.id === channel.id) || current.config.channels.find((item) => item.baseUrl === channel.baseUrl);
            return existing?.apiKey ? { ...channel, apiKey: existing.apiKey } : channel;
        });
        const restoredApis = (nextConfig.promptCloudApis || []).map((api) => {
            if (api.apiKey) return api;
            const existing = current.config.promptCloudApis?.find((item) => item.id === api.id)
                || current.config.promptCloudApis?.find((item) => item.baseUrl === api.baseUrl);
            return existing?.apiKey ? { ...api, apiKey: existing.apiKey } : api;
        });
        nextConfig = normalizePromptCloudConfig({ ...nextConfig, promptCloudApis: restoredApis });
        if (!nextConfig.apiKey && current.config.apiKey) nextConfig.apiKey = current.config.apiKey;
    }
    const nextWebdav = data.secretsStripped && !data.webdav.password ? { ...data.webdav, password: current.webdav.password } : data.webdav;
    // 旧文件没有本地 LLM 字段时不触碰网关；网关保存失败也不覆盖浏览器配置。
    if (data.localLlm !== undefined) await saveLocalLlmSettings(data.localLlm);
    useConfigStore.setState({ config: nextConfig, webdav: nextWebdav });
    usePromptSourceStore.setState(data.promptSources);
}
