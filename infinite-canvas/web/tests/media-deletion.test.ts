import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { invalidateDeletedMedia, publishMediaDeletion } from "../src/services/media-deletion-state";
import { createGenerationLogController } from "../src/lib/generation-log";

const source = readFileSync(new URL("../src/services/media-deletion.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("delete.ts", source, ts.ScriptTarget.Latest, true);
function extracted(names: string[], bindings: Record<string, unknown>) {
    const text = ast.statements.filter(node => ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)).map(node => node.getText(ast)).join("\n");
    const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const exports = {};
    new Function("exports", ...Object.keys(bindings), code)(exports, ...Object.values(bindings));
    return exports as Record<string, (...args: any[]) => any>;
}
function fixture({ remoteFailure = false, changed = false, localFailure = false } = {}) {
    const calls: string[] = [];
    const blobs = new Map([["image:1", new Blob(["original"], { type: "image/png" })], ["video:1", new Blob(["video"], { type: "video/mp4" })]]);
    const saved = new Map();
    const plan = { targets: [{ kind: "image", storageKey: "image:1", label: "image" }, { kind: "video", storageKey: "video:1", label: "video" }], localFiles: [{key:"image:1",kind:"image",bytes:8,label:"image",sha256: changed ? "changed" : "original"}, {key:"video:1",kind:"video",bytes:5,label:"video",sha256:"video"}], warnings: [], backupKey: "fixture", remote: {token:"token",files:[],warnings:[]} };
    const functions = extracted(["executeMediaDeletion", "uniqueMediaTargets"], {
        blobFor: async (item: any) => blobs.get(item.storageKey),
        mediaSha256: (blob: Blob) => blob.text(),
        backups: {setItem: async (key: string, value: unknown) => {calls.push("backup");saved.set(key,value)},getItem:async (key: string)=>saved.get(key)},
        request: async () => {calls.push("remote");if(remoteFailure)throw Error("remote refused");return {ok:true,backupPath:"fixture-backup"}},
        deleteStoredImages: async (keys: string[], options: unknown) => {expect(options).toEqual({explicit:true});calls.push("image");if(localFailure)throw Error("disk full");keys.forEach(k=>blobs.delete(k))},
        deleteStoredMedia: async (keys: string[], options: unknown) => {expect(options).toEqual({explicit:true});calls.push("video");keys.forEach(k=>blobs.delete(k))},
        publishMediaDeletion: () => calls.push("notify"),
    });
    return {...functions,plan,calls,blobs};
}
test("删除先验证全部本地备份，再完成远端，再精确清理本地", async () => {
    const f=fixture();await f.executeMediaDeletion(f.plan);
    expect(f.calls).toEqual(["backup","backup","remote","image","notify","video","notify"]);
    expect(f.blobs.size).toBe(0);
});
test("目录更新失败后的重试不重复回收文件", async () => {
    const f=fixture();await f.executeMediaDeletion(f.plan);const count=f.calls.length;await f.executeMediaDeletion(f.plan);expect(f.calls.length).toBe(count);
});
test("远端拒绝不清本地，不伪报成功",async()=>{const f=fixture({remoteFailure:true});await expect(f.executeMediaDeletion(f.plan)).rejects.toThrow("remote refused");expect(f.blobs.size).toBe(2);expect(f.calls).not.toContain("image")});
test("确认后文件变更阻止删除",async()=>{const f=fixture({changed:true});await expect(f.executeMediaDeletion(f.plan)).rejects.toThrow("发生变化");expect(f.calls).toEqual([])});
test("单项本地失败立即停止后续项目",async()=>{const f=fixture({localFailure:true});await expect(f.executeMediaDeletion(f.plan)).rejects.toThrow("disk full");expect(f.calls).not.toContain("video")});
test("共享storageKey去重同时保留task身份",()=>{const f=fixture();expect(f.uniqueMediaTargets([{kind:"image",storageKey:"same"},{kind:"image",storageKey:"same",taskId:"image_1",outputIndex:0}])).toEqual([{kind:"image",storageKey:"same",taskId:"image_1",outputIndex:0}])});
test("显式失效仅清共享媒体地址，不移除画布节点及输入结构",()=>{
 const original={node:{id:"n",metadata:{storageKey:"image:1",content:"blob:a",prompt:"keep"}},references:[{storageKey:"image:2",url:"blob:b"}]};
 const next=invalidateDeletedMedia(original,new Set(["image:1"]));
 expect(next.node.metadata).toMatchObject({storageKey:"image:1",content:"",prompt:"keep",artifactDeleted:true});expect(next.node.id).toBe("n");expect(next.references).toEqual(original.references);expect(original.node.metadata.content).toBe("blob:a");
});
test("文件删除事件使存活历史失效且保留其他产物",async()=>{
 const saved:any[]=[];const controller=createGenerationLogController<any>({read:async()=>[],write:async log=>saved.push(log),remove:async()=>{}});await controller.save({id:"log",createdAt:1,status:"success",images:[{storageKey:"image:1",dataUrl:"blob:a"},{storageKey:"image:2",dataUrl:"blob:b"}]});
 publishMediaDeletion(["image:1"]);await Promise.resolve();await Promise.resolve();
 expect(controller.get("log").images[0].dataUrl).toBe("");expect(controller.get("log").images[1].dataUrl).toBe("blob:b");
});
test("历史歌曲删除清单与确认固定使用原网关，认证不串到当前网关", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const f = extracted(["mediaDeletionOrigin", "request", "uniqueMediaTargets", "prepareMediaDeletion", "executeMediaDeletion"], {
        LOCAL_GATEWAY_ORIGIN: "http://127.0.0.1:8190", LOCAL_ONLY: true,
        useConfigStore: { getState: () => ({ config: { channels: [{ baseUrl: "http://127.0.0.1:8190/v1", apiKey: "current-only" }, { baseUrl: "http://127.0.0.1:8191/v1", apiKey: "original-only" }] } }) },
        fetch: async (url: string, init: RequestInit) => { calls.push({ url, headers: init.headers as Record<string, string> }); return Response.json(url.endsWith("delete-plan") ? { token: "original-token", files: [], warnings: [] } : { ok: true }); },
        blobFor: async () => null, backups: {}, publishMediaDeletion: () => {},
    });
    const plan = await f.prepareMediaDeletion([{ kind: "audio", taskId: "audio_original" }], "http://127.0.0.1:8191/v1");
    await f.executeMediaDeletion(plan);
    expect(plan.gatewayOrigin).toBe("http://127.0.0.1:8191");
    expect(calls.map(c => c.url)).toEqual(["http://127.0.0.1:8191/api/media/delete-plan", "http://127.0.0.1:8191/api/media/delete-commit"]);
    expect(calls.every(c => c.headers["x-gateway-token"] === "original-only")).toBe(true);
});
test("原网关不可用时不回退当前网关，非法来源在请求前拒绝", async () => {
    const calls: string[] = [];
    const f = extracted(["mediaDeletionOrigin", "request", "uniqueMediaTargets", "prepareMediaDeletion"], {
        LOCAL_GATEWAY_ORIGIN: "http://127.0.0.1:8190", LOCAL_ONLY: true,
        useConfigStore: { getState: () => ({ config: { channels: [] } }) },
        fetch: async (url: string) => { calls.push(url); throw new Error("original unavailable"); },
        blobFor: async () => null,
    });
    const target = [{ kind: "audio", taskId: "audio_original" }];
    await expect(f.prepareMediaDeletion(target, "http://127.0.0.1:8191")).rejects.toThrow("original unavailable");
    for (const base of ["http://remote.invalid", "http://user:secret@localhost:8191", "http://localhost:8191/other", "http://localhost:8191/?token=secret"]) {
        await expect(f.prepareMediaDeletion(target, base)).rejects.toThrow("原网关地址");
    }
    expect(calls).toEqual(["http://127.0.0.1:8191/api/media/delete-plan"]);
});
test("未指定来源的旧删除入口继续使用当前网关", async () => {
    const calls: string[] = [];
    const f = extracted(["mediaDeletionOrigin", "request", "uniqueMediaTargets", "prepareMediaDeletion"], {
        LOCAL_GATEWAY_ORIGIN: "http://127.0.0.1:8190", LOCAL_ONLY: true,
        useConfigStore: { getState: () => ({ config: { channels: [] } }) },
        fetch: async (url: string) => { calls.push(url); return Response.json({ token: "legacy", files: [], warnings: [] }); },
        blobFor: async () => null,
    });
    await f.prepareMediaDeletion([{ kind: "audio", taskId: "audio_legacy" }]);
    expect(calls).toEqual(["http://127.0.0.1:8190/api/media/delete-plan"]);
    const page = readFileSync(new URL("../src/pages/song-creation/index.tsx", import.meta.url), "utf8");
    expect(page).toContain("gatewayBaseUrl={deleting?.task.baseUrl}");
});
test("所有现存非画布产物删除入口接入确认清单，参考移除保持仅引用",()=>{
 for(const page of ["assets","image","video"]){const text=readFileSync(new URL(`../src/pages/${page}/index.tsx`,import.meta.url),"utf8");expect(text).toContain("<MediaDeleteDialog");}
 for(const component of ["drama-assets-tab","drama-storyboard-tab","drama-film-tab"]){expect(readFileSync(new URL(`../src/components/drama/${component}.tsx`,import.meta.url),"utf8")).toContain("<MediaDeleteDialog");}
 expect(readFileSync(new URL("../src/router.tsx",import.meta.url),"utf8")).toContain('path: "/image-workshop/anime-to-real", element: <ImagePage');
 const asset=readFileSync(new URL("../src/stores/use-asset-store.ts",import.meta.url),"utf8");const removal=asset.slice(asset.indexOf("removeAsset: async"),asset.indexOf("replaceAssets:"));expect(removal).not.toContain("cleanupImages(");
 const canvas=readFileSync(new URL("../src/components/canvas/canvas-delete-projects-dialog.tsx",import.meta.url),"utf8");expect(canvas).not.toContain("cleanupImages");
});
