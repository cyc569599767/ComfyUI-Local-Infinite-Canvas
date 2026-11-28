import { afterAll, expect, test } from "bun:test";
import type { AiConfig } from "../src/stores/use-config-store";
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const { defaultConfig } = await import("../src/stores/use-config-store");
const { requestGeneration, requestEdit } = await import("../src/services/api/image");
const { homeGenerationConfig, DEFAULT_HOME_SETTINGS, homeOutputSize } = await import("../src/lib/home-generation");
const requests: Array<Record<string, unknown>> = [];
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5l8AAAAASUVORK5CYII=";
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
    const body = req.headers.get("content-type")?.includes("multipart") ? Object.fromEntries((await req.formData()).entries()) : await req.json();
    requests.push(body);
    return Response.json({ data: [{ b64_json: png }] });
} });
afterAll(() => { server.stop(true); if (original) Object.defineProperty(globalThis, "localStorage", original); else Reflect.deleteProperty(globalThis, "localStorage"); });
function configFor(model: "qwen21" | "krea2", resolution: number, ratio: string): AiConfig {
    const cfg = homeGenerationConfig(defaultConfig, { ...DEFAULT_HOME_SETTINGS, kind: "image", imageModel: model, resolution, ratio });
    return { ...cfg, baseUrl: `http://127.0.0.1:${server.port}/v1`, channels: cfg.channels.map(channel => ({ ...channel, baseUrl: `http://127.0.0.1:${server.port}/v1` })) };
}
test("all homepage image resolutions and ratios pass the real API size validation", async () => {
    for (const model of ["qwen21", "krea2"] as const) for (const resolution of [512, 1024, 2048]) for (const ratio of ["16:9", "9:16", "1:1", "4:3", "3:4"]) {
        await requestGeneration(configFor(model, resolution, ratio), "Fixture");
        expect(requests.at(-1)?.size).toBe(homeOutputSize({ ...DEFAULT_HOME_SETTINGS, kind: "image", resolution, ratio }));
        expect(requests.at(-1)?.model).toBe(model === "qwen21" ? "image-qwen21" : "image-krea2-turbo");
    }
});
test("small Qwen reference edit preserves canvas size and multipart media", async () => {
    const cfg = configFor("qwen21", 512, "16:9");
    cfg.imageMode = "edit"; cfg.params = { editCanvasSize: cfg.size };
    await requestEdit(cfg, "Fixture edit", [{ id: "i", name: "ref.png", type: "image/png", dataUrl: `data:image/png;base64,${png}` }]);
    expect(requests.at(-1)?.size).toBe("512x288");
    expect(requests.at(-1)?.image).toBeInstanceOf(File);
    expect(JSON.parse(String(requests.at(-1)?.params)).editCanvasSize).toBe("512x288");
});
test("动漫转真人本地小尺寸与正负提示词经过真实multipart保留", async () => {
    const { animeToRealConfig, ANIME_TO_REAL_LOCAL6_WORKFLOW } = await import("../src/lib/anime-to-real");
    const cfg = animeToRealConfig(defaultConfig, `http://127.0.0.1:${server.port}/v1`, { model: ANIME_TO_REAL_LOCAL6_WORKFLOW, size: "512x512", count: "1" });
    await requestEdit(cfg, "Fixture", [{ id: "i", name: "ref.png", type: "image/png", dataUrl: `data:image/png;base64,${png}` }], { negative: "blur" });
    expect(requests.at(-1)?.model).toBe(ANIME_TO_REAL_LOCAL6_WORKFLOW);
    expect(requests.at(-1)?.size).toBe("512x512");
    expect(requests.at(-1)?.negative).toBe("blur");
    expect(JSON.parse(String(requests.at(-1)?.params))).toMatchObject({ steps: 6, cfg: 1, fixedSize: true });
});

test("cloud and unrelated local workflows keep the original minimum pixel restriction", async () => {
    const cfg = configFor("qwen21", 512, "16:9");
    const before = requests.length;
    await expect(requestGeneration({ ...cfg, model: "local-gateway::other-model" }, "Fixture")).rejects.toThrow();
    await expect(requestGeneration({ ...cfg, baseUrl: "https://example.com/v1", channels: [], model: "image-qwen21" }, "Fixture")).rejects.toThrow();
    expect(requests.length).toBe(before);
});
