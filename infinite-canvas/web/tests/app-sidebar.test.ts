import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

// 侧栏必须活在布局层，不能只挂在首页里。
//
// 曾经的实现把侧栏写在首页组件内，进画布编辑器（/canvas/<id>）就整条消失，
// 画布独占全宽。现在侧栏由 UserLayout 渲染，画布只占右侧那一块。
// 这里对源码断言，防止有人为了「省事」把侧栏挪回页面级组件。

const SRC = path.resolve(import.meta.dir, "../src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

test("侧栏挂在布局层，并覆盖画布编辑器路由", () => {
    const layout = read("layouts/user-layout.tsx");
    expect(layout).toContain("AppSidebar");
    // 路由正则必须包含 /canvas/<id>，否则编辑器里侧栏又会被摘掉。
    const route = layout.match(/const SIDEBAR_ROUTE = (\/.*\/);/)?.[1];
    expect(route).toBeTruthy();
    const pattern = new RegExp(route!.slice(1, -1));
    expect(pattern.test("/")).toBe(true);
    expect(pattern.test("/canvas")).toBe(true);
    expect(pattern.test("/canvas/abc123")).toBe(true);
    expect(pattern.test("/assets")).toBe(true);
    // 生图 / 视频 / 提示词库 / 配置走顶栏，不该叠一条侧栏。
    expect(pattern.test("/image")).toBe(false);
    expect(pattern.test("/video")).toBe(false);
    expect(pattern.test("/prompts")).toBe(false);
    expect(pattern.test("/config")).toBe(false);
});

test("首页不再自带侧栏，只渲染内容面板", () => {
    const home = read("pages/home/index.tsx");
    expect(home).not.toContain("<aside");
    expect(home).not.toContain("PanelLeftClose");
    expect(home).not.toContain("UserStatusActions");
    // 三个面板仍在：首页对话、内嵌画布库、内嵌资产页。
    expect(home).toContain("HomePanel");
    expect(home).toContain("<CanvasPage embedded />");
    expect(home).toContain("<AssetsPage embedded />");
});

test("画布编辑器也算「我的画布」，高亮不能丢", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain("pathname.startsWith(\"/canvas\")");
    expect(sidebar).toContain("pathname.startsWith(\"/assets\")");
    // 首页的三个面板靠 ?section= 区分，高亮要一起看。
    expect(sidebar).toContain("get(\"section\")");
    // 已在当前项时点一下也要能回列表（画布里点「我的画布」应退出编辑器）。
    expect(sidebar).toContain("event.preventDefault()");
});
