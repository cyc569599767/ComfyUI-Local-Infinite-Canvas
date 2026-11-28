import { Alert, App, AutoComplete, Button, Form, Spin } from "antd";
import { Cpu, RefreshCw, Save } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { getLocalLlmModels, getLocalLlmSettings, isLocalLlmSettings, LOCAL_LLM_SETTINGS_CHANGED_EVENT, saveLocalLlmSettings, type LocalLlmModels, type LocalLlmSettings } from "@/services/api/local-llm";

export function ConfigLocalLlm() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [settings, setSettings] = useState<LocalLlmSettings | null>(null);
    const [models, setModels] = useState<LocalLlmModels>({ models: [], mmprojs: [], chatHandlers: [] });
    const [loading, setLoading] = useState(true);
    const [loadingModels, setLoadingModels] = useState(false);
    const [saving, setSaving] = useState(false);
    const [settingsError, setSettingsError] = useState("");
    const [modelsError, setModelsError] = useState("");
    const settingsRequest = useRef(0);
    const modelsRequest = useRef(0);
    const dirty = useRef(false);

    const loadSettings = useCallback(async () => {
        const request = ++settingsRequest.current;
        setLoading(true);
        setSettingsError("");
        try {
            const saved = await getLocalLlmSettings();
            if (request === settingsRequest.current) {
                setSettings(saved);
                dirty.current = false;
            }
        } catch (error) {
            if (request === settingsRequest.current) setSettingsError(error instanceof Error ? error.message : String(error));
        } finally {
            if (request === settingsRequest.current) setLoading(false);
        }
    }, []);

    const loadModels = useCallback(async () => {
        const request = ++modelsRequest.current;
        setLoadingModels(true);
        setModelsError("");
        try {
            const candidates = await getLocalLlmModels();
            if (request === modelsRequest.current) setModels(candidates);
        } catch (error) {
            if (request === modelsRequest.current) setModelsError(error instanceof Error ? error.message : String(error));
        } finally {
            if (request === modelsRequest.current) setLoadingModels(false);
        }
    }, []);

    useEffect(() => {
        void loadSettings();
        void loadModels();
        const onSettingsChanged = (event: Event) => {
            const saved: unknown = (event as CustomEvent).detail;
            if (!dirty.current && isLocalLlmSettings(saved)) {
                settingsRequest.current += 1;
                setSettings(saved);
                setSettingsError("");
                setLoading(false);
            }
        };
        window.addEventListener(LOCAL_LLM_SETTINGS_CHANGED_EVENT, onSettingsChanged);
        return () => {
            settingsRequest.current += 1;
            modelsRequest.current += 1;
            window.removeEventListener(LOCAL_LLM_SETTINGS_CHANGED_EVENT, onSettingsChanged);
        };
    }, [loadSettings, loadModels]);

    const changeSetting = (key: keyof LocalLlmSettings, value: string) => {
        dirty.current = true;
        setSettings((current) => {
            if (!current || current[key] === value) return current;
            return key === "model" ? { model: value, mmproj: "None", chatHandler: "None" } : { ...current, [key]: value };
        });
    };

    const hasProjector = Boolean(settings?.mmproj.trim() && settings.mmproj.trim() !== "None");
    const missingChatHandler = hasProjector && (!settings?.chatHandler.trim() || settings.chatHandler.trim() === "None");

    const saveSettings = async () => {
        if (!settings || loading || settingsError || saving) return;
        if (!settings.model.trim()) {
            message.warning(t("config.localLlm.modelRequired"));
            return;
        }
        if (missingChatHandler) {
            message.warning(t("config.localLlm.missingChatHandler"));
            return;
        }
        setSaving(true);
        try {
            const saved = await saveLocalLlmSettings({ model: settings.model.trim(), mmproj: settings.mmproj.trim() || "None", chatHandler: settings.chatHandler.trim() || "None" });
            setSettings(saved);
            dirty.current = false;
            message.success(t("config.localLlm.saved"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.localLlm.saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    const disabled = loading || !settings || Boolean(settingsError) || saving;
    const fields: Array<{ key: keyof LocalLlmSettings; options: string[] }> = [
        { key: "model", options: models.models },
        { key: "mmproj", options: ["None", ...models.mmprojs] },
        { key: "chatHandler", options: ["None", ...models.chatHandlers] },
    ];

    return (
        <section className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                <div>
                    <div className="flex items-center gap-2 text-sm font-semibold"><Cpu className="size-4" />{t("config.localLlm.title")}</div>
                    <div className="mt-1 text-xs text-stone-500">{t("config.localLlm.description")}</div>
                </div>
                <Button icon={<RefreshCw className="size-4" />} loading={loadingModels} onClick={() => void loadModels()}>{t("config.localLlm.refreshModels")}</Button>
            </div>
            {settingsError ? (
                <Alert className="mb-3" type="error" showIcon message={t("config.localLlm.loadFailed")} description={settingsError} action={<Button size="small" loading={loading} onClick={() => void loadSettings()}>{t("config.localLlm.retrySettings")}</Button>} />
            ) : null}
            {modelsError ? <Alert className="mb-3" type="warning" showIcon message={t("config.localLlm.modelsFailed")} description={modelsError} /> : null}
            <Spin spinning={loading}>
                <Form layout="vertical" requiredMark={false} onFinish={() => void saveSettings()}>
                    {fields.map(({ key, options }) => (
                        <Form.Item
                            key={key}
                            label={t(`config.localLlm.${key}`)}
                            extra={t(`config.localLlm.${key}Hint`)}
                            validateStatus={key === "chatHandler" && missingChatHandler ? "warning" : undefined}
                            help={key === "chatHandler" && missingChatHandler ? t("config.localLlm.missingChatHandler") : undefined}
                        >
                            <AutoComplete
                                value={settings?.[key] || ""}
                                disabled={disabled}
                                options={Array.from(new Set(options)).map((value) => ({ value }))}
                                filterOption={(input, option) => input.trim() === "None" || String(option?.value || "").toLowerCase().includes(input.toLowerCase())}
                                placeholder={key === "model" ? t("config.localLlm.modelPlaceholder") : "None"}
                                onChange={(value) => changeSetting(key, value)}
                            />
                        </Form.Item>
                    ))}
                    <Alert className="mb-3" type="info" showIcon message={t("config.localLlm.compatibilityHint")} />
                    <div className="flex flex-wrap items-center gap-3">
                        <Button type="primary" htmlType="submit" icon={<Save className="size-4" />} loading={saving} disabled={disabled || !settings?.model.trim()}>{t("config.localLlm.save")}</Button>
                        <span className="text-xs text-stone-500">{t("config.localLlm.saveHint")}</span>
                    </div>
                </Form>
            </Spin>
        </section>
    );
}
