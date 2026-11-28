import { Sparkles } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";

import { HomeComposer } from "@/pages/home/home-composer";
import { useAssetStore } from "@/stores/use-asset-store";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useHomeGenerationStore } from "@/stores/use-home-generation-store";

export function HomePanel() {
    const { t } = useTranslation();
    const config = useEffectiveConfig();
    const assetsHydrated = useAssetStore(state => state.hydrated);
    const hydrated = useHomeGenerationStore(state => state.hydrated);
    const resume = useHomeGenerationStore(state => state.resume);
    const activeConversationId = useHomeGenerationStore(state => state.activeConversationId);
    // Removing the recent gallery must not disable recovery of running video jobs.
    useEffect(() => { if (hydrated && assetsHydrated) void resume(config); }, [hydrated, assetsHydrated, resume, config, activeConversationId]);

    return (
        <section data-home-panel className="mx-auto flex h-full min-h-0 w-full max-w-5xl flex-col gap-3 overflow-hidden px-3 py-3 sm:px-5 [@media(max-height:640px)]:gap-2 [@media(max-height:640px)]:py-2" aria-label={t("home.heroTitle")}>
            <header className="flex shrink-0 items-center gap-2.5 px-1" data-fixed-title>
                <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-stone-900/5 text-stone-600 dark:bg-white/10 dark:text-stone-300" aria-hidden="true"><Sparkles className="size-4" /></span>
                <h1 className="app-page-title">{t("home.heroTitle")}</h1>
                <span className="rounded-full border border-stone-200 px-1.5 py-0.5 text-[9px] font-medium tracking-wider text-stone-400 dark:border-stone-700">AGENT</span>
            </header>
            <HomeComposer />
        </section>
    );
}
