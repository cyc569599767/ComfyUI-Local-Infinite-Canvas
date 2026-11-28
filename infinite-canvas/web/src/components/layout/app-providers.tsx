import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { ProConfigProvider } from "@ant-design/pro-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App, ConfigProvider } from "antd";
import enUS from "antd/es/locale/en_US";
import zhCN from "antd/es/locale/zh_CN";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import { useTranslation } from "react-i18next";

import { ClientRootInit } from "@/components/layout/client-root-init";
import { GatewayReconnectBanner } from "@/components/layout/gateway-reconnect-banner";
import { UpdateAvailableBanner } from "@/components/layout/update-available-banner";
import type { AppLocale } from "@/i18n";
import { getAntThemeConfig } from "@/lib/app-theme";
import { useThemeStore } from "@/stores/use-theme-store";

const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 30_000,
            retry: false,
            refetchOnWindowFocus: false,
        },
    },
});

export function AppProviders({ children }: { children: ReactNode }) {
    const { i18n, t } = useTranslation();
    const theme = useThemeStore((state) => state.theme);
    const dark = theme === "dark";
    const locale = i18n.resolvedLanguage as AppLocale;
    const themeBridgeReady = useRef(false);

    useEffect(() => {
        document.documentElement.classList.toggle("dark", dark);
        document.documentElement.dataset.infiniteCanvasTheme = theme;
        document.documentElement.style.colorScheme = theme;
        const bridge = typeof window !== "undefined" ? window.infiniteCanvasDesktop : undefined;
        if (!bridge || !themeBridgeReady.current) return;
        void bridge.setTheme(theme).catch(() => {
            // Browser deployments do not expose the desktop bridge.
        });
    }, [dark, theme]);

    useEffect(() => {
        const bridge = typeof window !== "undefined" ? window.infiniteCanvasDesktop : undefined;
        if (!bridge) {
            themeBridgeReady.current = true;
            return;
        }
        void bridge.getTheme().then((nextTheme) => {
            if (nextTheme !== useThemeStore.getState().theme) useThemeStore.setState({ theme: nextTheme });
            themeBridgeReady.current = true;
        }).catch(() => {
            themeBridgeReady.current = true;
        });
        return bridge.onThemeChange((nextTheme) => {
            themeBridgeReady.current = true;
            if (nextTheme === useThemeStore.getState().theme) return;
            useThemeStore.setState({ theme: nextTheme });
        });
    }, []);

    useEffect(() => {
        document.documentElement.lang = locale;
        document.title = t("meta.title");
        document.querySelector('meta[name="description"]')?.setAttribute("content", t("meta.description"));
        dayjs.locale(locale === "zh-CN" ? "zh-cn" : "en");
    }, [locale, t]);

    return (
        <ConfigProvider locale={locale === "zh-CN" ? zhCN : enUS} theme={getAntThemeConfig(dark)}>
            <ProConfigProvider dark={dark}>
                <App>
                    <QueryClientProvider client={queryClient}>
                        <ClientRootInit>{children}</ClientRootInit>
                        <GatewayReconnectBanner />
                        <UpdateAvailableBanner />
                    </QueryClientProvider>
                </App>
            </ProConfigProvider>
        </ConfigProvider>
    );
}
