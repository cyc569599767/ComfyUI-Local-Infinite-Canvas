import { FileText, ImagePlus, Images, Maximize2, Settings2, Video } from "lucide-react";

export const navigationTools = [
    {
        slug: "canvas",
        icon: Maximize2,
    },
    {
        slug: "image",
        icon: ImagePlus,
    },
    {
        slug: "video",
        icon: Video,
    },
    {
        slug: "prompts",
        icon: FileText,
    },
    {
        slug: "assets",
        icon: Images,
    },
    {
        slug: "config",
        icon: Settings2,
    },
] as const;

export type NavigationToolSlug = (typeof navigationTools)[number]["slug"];

/** 工作台只分组入口，旧页面地址与书签保持兼容。 */
export const workbenchTools = navigationTools.filter((tool) => ["image", "video"].includes(tool.slug));

export function isWorkbenchPath(pathname: string) {
    return workbenchTools.some((tool) => pathname === `/${tool.slug}` || pathname.startsWith(`/${tool.slug}/`));
}

export type SidebarGroup = "voice-workshop" | "image-workshop" | "workbench";

export function sidebarGroupForPath(pathname: string): SidebarGroup | null {
    if (isWorkbenchPath(pathname)) return "workbench";
    for (const group of ["voice-workshop", "image-workshop"] as const) {
        if (pathname === `/${group}` || pathname.startsWith(`/${group}/`)) return group;
    }
    return null;
}

export function toggleSidebarGroup(current: SidebarGroup | null, next: SidebarGroup): SidebarGroup | null {
    return current === next ? null : next;
}
