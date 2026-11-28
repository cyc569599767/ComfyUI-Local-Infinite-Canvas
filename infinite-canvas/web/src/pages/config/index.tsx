import { useTranslation } from "react-i18next";

import { AppConfigPanel } from "@/components/layout/app-config-modal";
import { LOCAL_ONLY } from "@/constant/app-mode";

export default function ConfigPage() {
    const { t } = useTranslation();

    return (
        <main className="app-fixed-layout bg-background">
            <div className="app-page-content app-fixed-layout gap-3">
                <div className="app-page-header app-fixed-header" data-fixed-title>
                    <h1 className="app-page-title">{LOCAL_ONLY ? "本地配置" : t("config.title")}</h1>
                </div>
                <div className="app-scroll-body thin-scrollbar" data-scroll-body><AppConfigPanel /></div>
            </div>
        </main>
    );
}
