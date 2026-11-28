import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createGenerationLogController, generationIsActive } from "../src/lib/generation-log";
const source = readFileSync(new URL("../src/pages/digital-human/index.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function functions(names: string[], bindings: Record<string, unknown>) {
    const selected = ast.statements.filter((n) => ts.isFunctionDeclaration(n) && n.name && names.includes(n.name.text)).map((n) => n.getText(ast)).join("\n");
    const code = ts.transpileModule(selected, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const exports = {};
    return new Function("exports", ...Object.keys(bindings), `${code};return {${names.join(",")}}`)(exports, ...Object.values(bindings));
}
const deferred = () => { let resolve!: (v?: any) => void; const promise = new Promise<any>((r) => resolve = r); return { promise, resolve }; };
const log = (extra = {}): any => ({ id: "run", createdAt: 1, title: "数字人", status: "queued", backgroundJob: { id: "dh_test", baseUrl: "http://127.0.0.1:8193/v1" }, audio: {}, reference: {}, resolution: 480, ratio: "9:16", segments: [{ id: "s", start: 0, end: 2 }], results: [{ id: "r", segmentId: "s", status: "pending" }], ...extra });
function fixture(overrides: Record<string, unknown> = {}) {
    const saved = new Map<string, any>(); const calls: string[] = [];
    const controller = createGenerationLogController<any>({ read: async () => [...saved.values()], write: async (l) => { saved.set(l.id, structuredClone(l)); }, remove: async () => {} });
    const bindings = { digitalHumanGenerationLogs: controller, generationIsActive, resultError: (e: Error) => e.message,
        ensureDigitalHumanSupport: async () => { calls.push("capability"); },
        submitDigitalHumanBatch: async (_url: string, request: any) => { expect(saved.get("run").submissionAttempted).toBe(true); expect(saved.get("run").backgroundJob.id).toBe(request.id); calls.push("POST"); },
        readDigitalHumanBatch: async () => { calls.push("GET"); return { id: "dh_test", status: "completed", segments: [{ id: "s", taskId: "video_dh_test_0", status: "completed" }] }; },
        cancelDigitalHumanBatch: async () => { calls.push("CANCEL"); },
        HOME_VIDEO_WORKFLOW: "video-hyperflow-ref2va-6p2", homeGenerationConfig: () => ({ channels: [{ baseUrl: "changed" }] }),
        outputSizeForLog: () => "480x864", promptForSegment: () => "prompt", clampSeconds: () => 2,
        waitForVideoGenerationTask: async (config: any) => { expect(config.baseUrl).toBe("http://127.0.0.1:8193/v1"); expect(config.channels[0].baseUrl).toBe(config.baseUrl); calls.push("VIDEO GET"); return { blob: new Blob(["v"]) }; },
        storeGeneratedVideo: async (_r: any, key: string) => { calls.push("STORE"); return { url: "blob:v", storageKey: key }; },
        archiveDigitalHumanVideo: async () => { calls.push("ARCHIVE"); }, ...overrides,
    };
    return { ...functions(["runDigitalHumanBackground", "backgroundVideoConfig", "updateResult", "digitalHumanNeedsRecovery", "initialDigitalHumanLog"], bindings), controller, saved, calls };
}
test("历史读取回调不提前中断，全部记录保留并选出在途批次", async () => {
    const records = [log({ id: "old", status: "success" }), log({ id: "running", status: "running" }), log({ id: "latest", status: "failed" })];
    const f = functions(["readDigitalHumanLogs", "digitalHumanNeedsRecovery", "initialDigitalHumanLog"], { window: {}, generationIsActive, normalizeDigitalHumanLog: async (l: any) => l,
        digitalHumanLogStore: { iterate: async (visit: any) => { for (const record of records) { const result = visit(record); if (result !== undefined) return result; } } },
    });
    const loaded = await f.readDigitalHumanLogs(); expect(loaded).toHaveLength(3); expect(f.initialDigitalHumanLog(loaded).id).toBe("running");
    expect(f.initialDigitalHumanLog(records.filter((l) => l.status !== "running"))).toBeUndefined();
});
test("首次先持久化批次ID再POST，最终下载/归档使用固定键及原网关", async () => {
    const f = fixture(); await f.runDigitalHumanBackground(log(), {});
    expect(f.calls).toEqual(["capability", "POST", "GET", "VIDEO GET", "STORE", "ARCHIVE"]);
    expect(f.controller.get("run")).toMatchObject({ status: "success", successCount: 1, resumeAvailable: false });
    expect(f.controller.get("run").results[0].video.storageKey).toBe("video:video_dh_test_0");
});
test("刷新与重复挂载只GET旧ID，不POST不重复归档", async () => {
    const f = fixture(); const previous = log({ submissionAttempted: true }); await f.controller.save(previous);
    await Promise.all([f.runDigitalHumanBackground(previous, {}, true), f.runDigitalHumanBackground(previous, {}, true)]);
    expect(f.calls).toEqual(["GET", "VIDEO GET", "STORE", "ARCHIVE"]);
});
test("回包丢失按原ID查询，不重新提交", async () => {
    let posts = 0; const f = fixture({ submitDigitalHumanBatch: async () => { posts++; throw new Error("响应丢失"); } });
    await f.runDigitalHumanBackground(log(), {}); expect(posts).toBe(1); expect(f.controller.get("run").status).toBe("success");
});
test("查询断线保留原ID及续查入口，空闲终态不会自动恢复", async () => {
    const f = fixture({ readDigitalHumanBatch: async () => { throw new Error("网络离线"); } });
    await f.runDigitalHumanBackground(log(), {});
    const final = f.controller.get("run"); expect(final).toMatchObject({ status: "interrupted", resumeAvailable: true, error: "网络离线" });
    expect(f.initialDigitalHumanLog([final]).id).toBe("run");
    for (const status of ["success", "failed", "cancelled"]) expect(f.initialDigitalHumanLog([log({ status })])).toBeUndefined();
});
test("存储失败或旧网关不支持时禁止提交", async () => {
    for (const stage of ["disk", "capability"]) {
        const f = fixture({ ensureDigitalHumanSupport: async () => { if (stage === "capability") throw new Error("旧网关"); } });
        if (stage === "disk") f.controller.save = async () => { throw new Error("存储失败"); };
        await f.runDigitalHumanBackground(log(), {}); expect(f.calls).not.toContain("POST");
    }
});
test("显式取消只取消批次，保留此前成功结果", async () => {
    const f = fixture({ readDigitalHumanBatch: async () => ({ status: "cancelled", segments: [{ id: "s", taskId: "video_dh_test_0", status: "cancelled" }] }) });
    const previous = log({ cancelRequested: true, submissionAttempted: true }); await f.controller.save(previous);
    await f.runDigitalHumanBackground(previous, {}, true);
    expect(f.calls).toEqual(["CANCEL"]); expect(f.controller.get("run").status).toBe("cancelled");
});
test("提交准备中可保存取消意图，晚到受理不会丢失", async () => {
    const gate = deferred(), entered = deferred();
    const f = fixture({ submitDigitalHumanBatch: async () => { entered.resolve(); await gate.promise; }, readDigitalHumanBatch: async () => ({ status: "cancelled", segments: [] }) });
    const pending = f.runDigitalHumanBackground(log(), {}); await entered.promise;
    await f.controller.update("run", { cancelRequested: true }); gate.resolve(); await pending;
    expect(f.calls).toContain("CANCEL"); expect(f.controller.get("run").status).toBe("cancelled");
});
test("素材准备或明确拒绝失败不伪装在途，空闲可重新创作", async () => {
    const f = fixture({ submitDigitalHumanBatch: async () => { throw Object.assign(new Error("音频文件丢失"), { terminal: true }); } });
    await f.runDigitalHumanBackground(log(), {});
    expect(f.controller.get("run")).toMatchObject({ status: "failed", resumeAvailable: false, submissionAttempted: false });
    expect(f.calls).not.toContain("GET"); expect(f.initialDigitalHumanLog([f.controller.get("run")])).toBeUndefined();
});
test("能力检查期间明确取消不提交批次", async () => {
    const gate = deferred(), entered = deferred();
    const f = fixture({ ensureDigitalHumanSupport: async () => { entered.resolve(); await gate.promise; } });
    const pending = f.runDigitalHumanBackground(log(), {}); await entered.promise;
    await f.controller.update("run", { cancelRequested: true }); gate.resolve(); await pending;
    expect(f.calls).not.toContain("POST"); expect(f.controller.get("run").status).toBe("cancelled");
});
test("页面保留历史但空闲刷新不默认选历史，切页不取消", () => {
    expect(source).not.toContain("|| logs[0]"); expect(source).not.toContain("|| latest[0]");
    expect(source).not.toContain('abort("page-unload")'); expect(source).toContain("const restoring = initialDigitalHumanLog(loaded)");
    expect(source).toContain("backgroundJob: { id: batchId, baseUrl: LOCAL_GATEWAY_BASE_URL }");
    expect(source).toContain("继续查询原任务"); expect(source).toContain("loadHistoryLog(log)");
});
