import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
    analyzeSongLyrics,
    encodeSongHeadroomWav,
    scanSongPcm,
    SONG_QUALITY_MAX_COMPRESSED_BYTES,
    SONG_QUALITY_SAMPLE_RATE,
} from "../src/lib/song-quality";

const rate = SONG_QUALITY_SAMPLE_RATE;
const pcm = (...samples: number[]) => [new Float32Array(samples)];

function assertFiniteReport(report: Awaited<ReturnType<typeof scanSongPcm>>) {
    for (const key of ["samplePeakDbfs", "rmsDbfs", "tailRmsDbfs"] as const) {
        expect(report[key] === null || Number.isFinite(report[key])).toBe(true);
    }
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
}

test("歌词统计保留标签为普通文本，空行不算歌词行，不改原文", () => {
    const lyrics = "[Verse]\n你好世界\n\n【副歌】\nHello world";
    const original = lyrics;
    const report = analyzeSongLyrics(lyrics, 360);
    expect(report.hanCharacters).toBe(6);
    expect(report.wordCount).toBe(3);
    expect(report.lineCount).toBe(4);
    expect(report.sectionCount).toBe(2);
    expect(lyrics).toBe(original);
    expect(report.warnings.join(" ")).toContain("估算不准确");
    expect(report.warnings.join(" ")).toContain("标签按普通文本");
    expect(analyzeSongLyrics("第一段\n下一行\n\n第二段", 60).sectionCount).toBe(2);
});

test("1676 字/360 秒提醒高负荷，1065 字不强警告，预留 10% 尾奏", () => {
    const heavy = analyzeSongLyrics("歌".repeat(1676), 360);
    const normal = analyzeSongLyrics("歌".repeat(1065), 360);
    expect(heavy.hanPerSecond).toBeCloseTo(1676 / 324, 10);
    expect(normal.hanPerSecond).toBeCloseTo(1065 / 324, 10);
    expect(heavy.warnings.join(" ")).toContain("负荷较高");
    expect(normal.warnings.join(" ")).not.toContain("负荷较高");
    expect(analyzeSongLyrics("歌".repeat(100), 60).hanPerSecond).toBeCloseTo(100 / 52, 10);
});

test("非中文不照搬字率，日文、韩文和无意义预算不生成汉字速率", () => {
    for (const lyrics of ["hello world ".repeat(1000), "こんにちは世界", "한국 노래 漢字", "Hello beautiful world 你好"]) {
        const report = analyzeSongLyrics(lyrics, 360);
        expect(report.hanPerSecond).toBeNull();
        expect(report.warnings.join(" ")).not.toContain("负荷较高");
    }
    for (const duration of [0, -1, NaN, Infinity, 8]) expect(analyzeSongLyrics("中文", duration).hanPerSecond).toBeNull();
    const empty = analyzeSongLyrics(" \n\t", 360);
    expect([empty.hanCharacters, empty.wordCount, empty.lineCount, empty.sectionCount]).toEqual([0, 0, 0, 0]);
});

test("静音报告用 null 表示负无穷，所有数值可序列化", async () => {
    const report = await scanSongPcm(pcm(0, 0, 0), rate, 360);
    expect(report.version).toBe(1);
    expect(report.sampleRate).toBe(rate);
    expect(report.channels).toBe(1);
    expect(report.durationSeconds).toBe(3 / rate);
    expect(report.samplePeakDbfs).toBeNull();
    expect(report.rmsDbfs).toBeNull();
    expect(report.tailRmsDbfs).toBeNull();
    expect(report.possibleTruncation).toBe(false);
    assertFiniteReport(report);
});

test("扫描全部 PCM，正确合并立体声能量及过峰，无输入修改", async () => {
    const channels = [new Float32Array([0, 0, 2, -0.5]), new Float32Array([0.25, -1, 0, 0])];
    const original = channels.map((channel) => channel.slice());
    const report = await scanSongPcm(channels, rate, 360);
    expect(report.channels).toBe(2);
    expect(report.samplePeakDbfs).toBeCloseTo(20 * Math.log10(2), 10);
    expect(report.rmsDbfs).toBeCloseTo(10 * Math.log10((4 + 0.25 + 0.0625 + 1) / 8), 10);
    expect(report.tailRmsDbfs).toBe(report.rmsDbfs);
    expect(report.warnings.join(" ")).toContain("采样峰值达到或超过");
    expect(channels).toEqual(original);
    assertFiniteReport(report);
});

test("仅最后 100ms RMS 且触顶容差 0.25 秒同时满足才疑似截尾", async () => {
    const samples = new Float32Array(rate);
    samples.fill(0.1, rate - rate / 10);
    const report = await scanSongPcm([samples], rate, 1.25);
    expect(report.nearDurationLimit).toBe(true);
    expect(report.possibleTruncation).toBe(true);
    expect(report.tailRmsDbfs).toBeCloseTo(-20, 5);
    expect(report.rmsDbfs).toBeCloseTo(-30, 5);
    const far = await scanSongPcm([samples], rate, 1.251);
    expect(far.nearDurationLimit).toBe(false);
    expect(far.possibleTruncation).toBe(false);
    expect(far.warnings.join(" ")).toContain("建议试听结尾");
    samples.fill(0, rate - rate / 10);
    samples.fill(0.5, 0, rate - rate / 10);
    const quiet = await scanSongPcm([samples], rate, 1);
    expect(quiet.nearDurationLimit).toBe(true);
    expect(quiet.tailRmsDbfs).toBeNull();
    expect(quiet.possibleTruncation).toBe(false);
});

test("尾部 -35dBFS 以下不判断截尾，上方才提示，过长不等同于触顶", async () => {
    const quiet = await scanSongPcm(pcm(10 ** (-35.01 / 20)), rate, 1 / rate);
    const loud = await scanSongPcm(pcm(10 ** (-34.99 / 20)), rate, 1 / rate);
    expect(quiet.possibleTruncation).toBe(false);
    expect(loud.possibleTruncation).toBe(true);
    const long = await scanSongPcm([new Float32Array(rate).fill(0.25)], rate, 0.5);
    expect(long.nearDurationLimit).toBe(false);
    expect(long.possibleTruncation).toBe(false);
    expect(long.warnings.join(" ")).toContain("实际音频时长超过");
});

test("WAV16 头、交错立体声、长度、衰减及原采样不可变", async () => {
    const channels = [new Float32Array([2, -2, 0.5, 0]), new Float32Array([-1, 1, 0, 0.25])];
    const original = channels.map((channel) => channel.slice());
    const result = await encodeSongHeadroomWav(channels, rate, 360);
    const bytes = await result.blob.arrayBuffer();
    const view = new DataView(bytes);
    const ascii = (start: number, end: number) => new TextDecoder().decode(bytes.slice(start, end));
    expect(result.blob.type).toBe("audio/wav");
    expect(bytes.byteLength).toBe(44 + 4 * 2 * 2);
    expect(ascii(0, 4)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(bytes.byteLength - 8);
    expect(ascii(8, 12)).toBe("WAVE");
    expect(ascii(12, 16)).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(rate);
    expect(view.getUint32(28, true)).toBe(rate * 4);
    expect(view.getUint16(32, true)).toBe(4);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(36, 40)).toBe("data");
    expect(view.getUint32(40, true)).toBe(16);
    const gain = 10 ** (-3 / 20) / 2;
    for (let frame = 0; frame < 4; frame++) {
        for (let channel = 0; channel < 2; channel++) {
            expect(view.getInt16(44 + (frame * 2 + channel) * 2, true)).toBe(Math.trunc(channels[channel][frame] * gain * 32768));
        }
    }
    expect(result.gainDb).toBeCloseTo(20 * Math.log10(gain), 10);
    expect(result.report.samplePeakDbfs!).toBeLessThanOrEqual(-3);
    expect(result.report.durationSeconds).toBe(4 / rate);
    expect(result.report.warnings.join(" ")).toContain("不保证真峰值安全");
    expect(result.report.warnings.join(" ")).toContain("原音频采样峰值达到");
    expect(channels).toEqual(original);
    assertFiniteReport(result.report);
});

test("安全音频及静音永不放大，尾部不淡出，输出报告来自量化后采样", async () => {
    for (const samples of [pcm(0, 0, 0), pcm(0.25, -0.5, 0.25)]) {
        const result = await encodeSongHeadroomWav(samples, rate, 360);
        const view = new DataView(await result.blob.arrayBuffer());
        expect(result.gainDb).toBe(0);
        for (let frame = 0; frame < 3; frame++) expect(view.getInt16(44 + frame * 2, true)).toBe(samples[0][frame] * 32768);
        const { warnings: _warnings, ...metrics } = await scanSongPcm(samples, rate, 360);
        expect(result.report).toMatchObject(metrics);
    }
    const tiny = await encodeSongHeadroomWav(pcm(1e-8), rate, 360);
    expect(tiny.gainDb).toBe(0);
    expect(tiny.report.samplePeakDbfs).toBeNull();
    expect(tiny.report.rmsDbfs).toBeNull();
});

test("极小/极大有限 Float32 仍给出有限数，目标边界量化不越过 -3dBFS", async () => {
    const report = await scanSongPcm(pcm(1e-45, 3e38), rate, 360);
    assertFiniteReport(report);
    for (const value of [1, -1, 3e38, 10 ** (-3 / 20)]) {
        const result = await encodeSongHeadroomWav(pcm(value), rate, 360);
        expect(result.report.samplePeakDbfs!).toBeLessThanOrEqual(-3);
        expect(result.gainDb).toBeLessThanOrEqual(0);
        assertFiniteReport(result.report);
    }
});

test("扫描和编码拒绝非有限采样、非法声道/采样率/时长/超限，不隐式修复", async () => {
    for (const operation of [scanSongPcm, encodeSongHeadroomWav]) {
        for (const value of [NaN, Infinity, -Infinity]) await expect(operation(pcm(value), rate, 360)).rejects.toThrow("非有限");
        for (const channels of [[], pcm(), [new Float32Array(1), new Float32Array(2)], [...pcm(0), ...pcm(0), ...pcm(0)]]) await expect(operation(channels, rate, 360)).rejects.toThrow();
        for (const sampleRate of [0, 48000, NaN, Infinity]) await expect(operation(pcm(0), sampleRate, 360)).rejects.toThrow("44100");
        for (const duration of [0, -1, NaN, Infinity]) await expect(operation(pcm(0), rate, duration)).rejects.toThrow("有限正数");
        // 只伪造长度，验证分配前拒绝，不在测试中分配整首 PCM。
        await expect(operation([{ length: rate * 361 + 1 } as Float32Array], rate, 360)).rejects.toThrow("361");
    }
});

test("扫描与编码检查预取消，也在循环中让计时器取消执行", async () => {
    for (const operation of [scanSongPcm, encodeSongHeadroomWav]) {
        const pre = new AbortController();
        pre.abort();
        await expect(operation(pcm(0), rate, 360, pre.signal)).rejects.toHaveProperty("name", "AbortError");
        const active = new AbortController();
        const samples = [new Float32Array(16384 * 4).fill(0.2)];
        const work = operation(samples, rate, 360, active.signal);
        setTimeout(() => active.abort(), 0);
        await expect(work).rejects.toHaveProperty("name", "AbortError");
        expect(samples[0][0]).toBeCloseTo(0.2, 6);
    }
});

const source = readFileSync(new URL("../src/lib/song-quality.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function browserFixture(options: { duration?: number; metadata?: "error" | "pending"; decoding?: Promise<unknown>; decoded?: Record<string, unknown>; contextRate?: number; noContext?: boolean; onYield?: () => void } = {}) {
    const events: string[] = [];
    const timeouts = new Map<number, () => void>();
    let timeoutId = 1000000;
    const decodeStarted = deferred<void>();
    const closed = deferred<void>();
    let urlId = 0;
    const samples = [new Float32Array([0, 0.25, -0.5, 0.25])];
    const decoded = { sampleRate: rate, duration: 4 / rate, length: 4, numberOfChannels: 1, getChannelData: (channel: number) => samples[channel], ...options.decoded };
    class FakeAudio {
        preload = "";
        src = "";
        duration = options.duration ?? 1;
        onloadedmetadata: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() { events.push("audio"); }
        load() {
            if (!this.src) return;
            events.push("metadata");
            queueMicrotask(() => {
                if (options.metadata === "error") this.onerror?.();
                else if (options.metadata !== "pending") this.onloadedmetadata?.();
            });
        }
        pause() { events.push("pause"); }
        removeAttribute(name: string) { if (name === "src") this.src = ""; }
    }
    class FakeContext {
        sampleRate = options.contextRate ?? rate;
        constructor(settings: { sampleRate: number }) {
            expect(settings.sampleRate).toBe(rate);
            events.push("context");
        }
        decodeAudioData(_bytes: ArrayBuffer) {
            events.push("decode");
            decodeStarted.resolve();
            return options.decoding ?? Promise.resolve(decoded);
        }
        async close() { events.push("close"); closed.resolve(); }
    }
    const exports: Record<string, any> = {};
    new Function("exports", "Audio", "URL", "globalThis", "setTimeout", "clearTimeout", compiled)(
        exports,
        FakeAudio,
        { createObjectURL: () => { events.push("url"); return `blob:test-${++urlId}`; }, revokeObjectURL: () => events.push("revoke") },
        { AudioContext: options.noContext ? undefined : FakeContext },
        (callback: () => void, milliseconds: number) => {
            if (milliseconds !== 30000) return setTimeout(() => { options.onYield?.(); callback(); }, milliseconds);
            const id = ++timeoutId;
            timeouts.set(id, callback);
            return id;
        },
        (id: ReturnType<typeof setTimeout>) => {
            if (typeof id === "number" && timeouts.delete(id)) return;
            clearTimeout(id);
        },
    );
    const blob = new Blob(["local audio"], { type: "audio/mpeg" });
    return { api: exports as typeof import("../src/lib/song-quality"), events, timeouts, blob, samples, decodeStarted, closed, decoded, fireTimeout: () => { for (const callback of [...timeouts.values()]) callback(); } };
}

test("浏览器流程先元数据预检和释放 URL，再本地 44100Hz 解码，原 Blob 不变", async () => {
    const f = browserFixture();
    const before = await f.blob.text();
    const report = await f.api.analyzeSongAudioBlob(f.blob, 360);
    expect(report.sampleRate).toBe(rate);
    expect(f.events).toEqual(["audio", "url", "metadata", "pause", "revoke", "context", "decode", "close"]);
    expect(f.timeouts.size).toBe(0);
    const result = await f.api.createSongHeadroomWav(f.blob, 360);
    expect(result.blob).not.toBe(f.blob);
    expect(result.blob.type).toBe("audio/wav");
    expect(result.report.durationSeconds).toBe(report.durationSeconds);
    expect(await f.blob.text()).toBe(before);
    expect(f.samples[0]).toEqual(new Float32Array([0, 0.25, -0.5, 0.25]));
});

test("大于 48MiB、空文件、预取消、非法上限均在读取或解码前拒绝", async () => {
    const f = browserFixture();
    for (const size of [0, SONG_QUALITY_MAX_COMPRESSED_BYTES + 1, Infinity, NaN]) {
        const blob = { size, arrayBuffer: () => { throw new Error("不应读取"); } } as unknown as Blob;
        await expect(f.api.analyzeSongAudioBlob(blob, 360)).rejects.toThrow("48 MiB");
    }
    const controller = new AbortController();
    controller.abort();
    await expect(f.api.createSongHeadroomWav(f.blob, 360, controller.signal)).rejects.toHaveProperty("name", "AbortError");
    await expect(f.api.analyzeSongAudioBlob(f.blob, Infinity)).rejects.toThrow("有限正数");
    expect(f.events).toEqual([]);
});

test("元数据超限、非有限、空时长或格式错误都会释放 URL，且不读 Blob", async () => {
    for (const duration of [361.01, 0, -1, Infinity, NaN]) {
        const f = browserFixture({ duration });
        await expect(f.api.analyzeSongAudioBlob(f.blob, 360)).rejects.toThrow("元数据预检");
        expect(f.events).toEqual(["audio", "url", "metadata", "pause", "revoke"]);
        expect(f.timeouts.size).toBe(0);
    }
    const f = browserFixture({ metadata: "error" });
    await expect(f.api.analyzeSongAudioBlob(f.blob, 360)).rejects.toThrow("元数据");
    expect(f.events).toContain("revoke");
    expect(f.events).not.toContain("context");
});

test("元数据 30 秒超时或取消会回收 URL 并释放操作锁", async () => {
    for (const cancel of [true, false]) {
        const f = browserFixture({ metadata: "pending" });
        const controller = new AbortController();
        const work = f.api.analyzeSongAudioBlob(f.blob, 360, controller.signal);
        const outcome = work.catch((error) => error);
        if (cancel) controller.abort();
        else f.fireTimeout();
        expect(await outcome).toHaveProperty("name", cancel ? "AbortError" : "TimeoutError");
        expect(f.events).toContain("revoke");
        expect(f.events).not.toContain("decode");
        expect(f.timeouts.size).toBe(0);
        const next = new AbortController();
        const retry = f.api.analyzeSongAudioBlob(f.blob, 360, next.signal);
        next.abort();
        await expect(retry).rejects.toHaveProperty("name", "AbortError");
    }
});

test("同一模块分析和导出互斥；解码取消后继续持锁直到原解码真正结束", async () => {
    const decoding = deferred<unknown>();
    const f = browserFixture({ decoding: decoding.promise });
    const controller = new AbortController();
    const work = f.api.analyzeSongAudioBlob(f.blob, 360, controller.signal);
    const outcome = work.catch((error) => error);
    await f.decodeStarted.promise;
    await expect(f.api.createSongHeadroomWav(f.blob, 360)).rejects.toThrow("正忙");
    controller.abort();
    expect(await outcome).toHaveProperty("name", "AbortError");
    await expect(f.api.analyzeSongAudioBlob(f.blob, 360)).rejects.toThrow("正忙");
    expect(f.events.filter((event) => event === "decode")).toHaveLength(1);
    expect(f.events).not.toContain("close");
    decoding.resolve(f.decoded);
    await f.closed.promise;
    await Promise.resolve();
    const report = await f.api.analyzeSongAudioBlob(f.blob, 360);
    expect(report.channels).toBe(1);
});

test("解码 30 秒超时立即返回，但底层失败前不得开始第二份解码", async () => {
    const decoding = deferred<unknown>();
    const f = browserFixture({ decoding: decoding.promise });
    const work = f.api.createSongHeadroomWav(f.blob, 360);
    const outcome = work.catch((error) => error);
    await f.decodeStarted.promise;
    f.fireTimeout();
    expect(await outcome).toHaveProperty("name", "TimeoutError");
    await expect(f.api.analyzeSongAudioBlob(f.blob, 360)).rejects.toThrow("正忙");
    decoding.reject(new Error("底层解码失败"));
    await f.closed.promise;
    await Promise.resolve();
    await expect(f.api.analyzeSongAudioBlob(f.blob, 360)).rejects.toThrow("底层解码失败");
    expect(f.timeouts.size).toBe(0);
});

test("解码后再次拒绝超长、多声道、错误采样率、非法长度且关闭上下文", async () => {
    for (const decoded of [{ duration: 362 }, { duration: Infinity }, { length: rate * 361 + 1 }, { length: 0 }, { sampleRate: 48000 }, { numberOfChannels: 3 }]) {
        const f = browserFixture({ decoded });
        await expect(f.api.analyzeSongAudioBlob(f.blob, 360)).rejects.toThrow();
        expect(f.events).toContain("close");
        expect(f.timeouts.size).toBe(0);
    }
    const unsupported = browserFixture({ noContext: true });
    await expect(unsupported.api.analyzeSongAudioBlob(unsupported.blob, 360)).rejects.toThrow("不支持本地音频解码");
    const wrongRate = browserFixture({ contextRate: 48000 });
    await expect(wrongRate.api.analyzeSongAudioBlob(wrongRate.blob, 360)).rejects.toThrow("44100");
    expect(wrongRate.events).toContain("close");
    expect(wrongRate.events).not.toContain("decode");
});

test("稀疏单点峰值也会被完整扫描，无抽样漏检", async () => {
    const samples = new Float32Array(16384 * 3 + 7);
    samples[16384 + 113] = 1.5;
    const report = await scanSongPcm([samples], rate, 360);
    expect(report.samplePeakDbfs).toBeCloseTo(20 * Math.log10(1.5), 10);
    expect(report.tailRmsDbfs).toBeNull();
});

test("Blob 读取取消后继续持锁，底层读取完成后才释放且不开始解码", async () => {
    const reading = deferred<ArrayBuffer>();
    const started = deferred<void>();
    const f = browserFixture();
    const controller = new AbortController();
    const blob = { size: 4, arrayBuffer: () => { started.resolve(); return reading.promise; } } as unknown as Blob;
    const work = f.api.analyzeSongAudioBlob(blob, 360, controller.signal);
    const outcome = work.catch((error) => error);
    await started.promise;
    controller.abort();
    expect(await outcome).toHaveProperty("name", "AbortError");
    await expect(f.api.analyzeSongAudioBlob(f.blob, 360)).rejects.toThrow("正忙");
    reading.resolve(new ArrayBuffer(4));
    await f.closed.promise;
    await Promise.resolve();
    expect(f.events).not.toContain("decode");
    await f.api.analyzeSongAudioBlob(f.blob, 360);
});

test("WAV 编码阶段也能取消，不产生副本且释放锁", async () => {
    const controller = new AbortController();
    let yields = 0;
    // 小 PCM 的第一次让步在扫描，第二次在 WAV 编码循环。
    const f = browserFixture({ onYield: () => { if (++yields === 2) controller.abort(); } });
    await expect(f.api.createSongHeadroomWav(f.blob, 360, controller.signal)).rejects.toHaveProperty("name", "AbortError");
    expect(yields).toBe(2);
    expect(f.events).toContain("close");
    expect(f.samples[0]).toEqual(new Float32Array([0, 0.25, -0.5, 0.25]));
    await f.api.analyzeSongAudioBlob(f.blob, 360);
});

test("读取失败和虚假文件长度均关闭上下文且不解码", async () => {
    for (const arrayBuffer of [() => Promise.reject(new Error("读取失败")), () => Promise.resolve(new ArrayBuffer(5))]) {
        const f = browserFixture();
        await expect(f.api.analyzeSongAudioBlob({ size: 4, arrayBuffer } as unknown as Blob, 360)).rejects.toThrow();
        expect(f.events).toContain("close");
        expect(f.events).not.toContain("decode");
        await f.closed.promise;
        await Promise.resolve();
        await f.api.analyzeSongAudioBlob(f.blob, 360);
    }
});

test("48MiB 与 361 秒边界可进入解码，限制不是 maxDuration 的硬裁剪", async () => {
    const f = browserFixture({ duration: 361 });
    let read = false;
    const blob = {
        size: SONG_QUALITY_MAX_COMPRESSED_BYTES,
        arrayBuffer: async () => { read = true; return { byteLength: SONG_QUALITY_MAX_COMPRESSED_BYTES }; },
    } as unknown as Blob;
    const report = await f.api.analyzeSongAudioBlob(blob, 0.001);
    expect(read).toBe(true);
    expect(f.events).toContain("decode");
    expect(report.durationSeconds).toBe(4 / rate);
});

test("模块不依赖网关/生成状态/网络/持久缓存，且无展开峰值扫描", () => {
    expect(source).not.toMatch(/\b(?:fetch|XMLHttpRequest|localStorage|localforage)\b|song-studio|generation-log|Math\.max\(\.\.\./);
    expect(source).not.toMatch(/^import\s/m);
});
