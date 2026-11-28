export type SongLyricsAnalysis = {
    hanCharacters: number;
    /** 非汉字的字母/数字词组；标签也按普通文本计数。 */
    wordCount: number;
    lineCount: number;
    /** 独立标签行数；没有标签时统计空行分隔的文本块。 */
    sectionCount: number;
    hanPerSecond: number | null;
    warnings: string[];
};

export type SongQualityReport = {
    version: 1;
    durationSeconds: number;
    sampleRate: number;
    channels: number;
    /** 静音用 null 表示负无穷；这里不是重建真峰值。 */
    samplePeakDbfs: number | null;
    rmsDbfs: number | null;
    tailRmsDbfs: number | null;
    nearDurationLimit: boolean;
    possibleTruncation: boolean;
    warnings: string[];
};

export type SongHeadroomResult = {
    blob: Blob;
    /** 描述输出 WAV 的实际量化采样，不是原始音频的报告。 */
    report: SongQualityReport;
    gainDb: number;
};

export const SONG_QUALITY_SAMPLE_RATE = 44100;
export const SONG_QUALITY_MAX_SECONDS = 361;
export const SONG_QUALITY_MAX_COMPRESSED_BYTES = 48 * 1024 * 1024;
const AUDIO_TIMEOUT_MS = 30000;
const CHUNK_FRAMES = 16384;
const TARGET_PEAK = 10 ** (-3 / 20);
const MAX_FRAMES = SONG_QUALITY_SAMPLE_RATE * SONG_QUALITY_MAX_SECONDS;
let audioOperationBusy = false;

/** 只给建议，不改写歌词，也不把段落标签当作模型的可靠指令。 */
export function analyzeSongLyrics(lyrics: string, maxDuration: number): SongLyricsAnalysis {
    const hanCharacters = (lyrics.match(/\p{Script=Han}/gu) ?? []).length;
    const otherText = lyrics.replace(/\p{Script=Han}/gu, " ");
    const wordCount = (otherText.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).length;
    const lines = lyrics.split(/\r\n?|\n/).filter((line) => line.trim());
    const labels = lines.filter((line) => /^\s*(?:\[[^\]\r\n]+\]|【[^】\r\n]+】)\s*$/.test(line));
    const sectionCount = labels.length || (lyrics.trim() ? lyrics.trim().split(/(?:\r?\n)[\t ]*(?:\r?\n)+/).length : 0);
    const warnings = ["仅供参考，估算不准确：模型没有可靠的歌词长度公式；标签按普通文本统计，不保证控制段落或演唱时长。"];
    const otherLetters = (otherText.match(/\p{L}/gu) ?? []).length;
    const mainlyHan = hanCharacters > 0 && hanCharacters >= otherLetters && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(lyrics);
    let hanPerSecond: number | null = null;
    if (!Number.isFinite(maxDuration) || maxDuration <= 0) {
        warnings.push("时长设置无效，无法估算歌词负荷；此建议不限制生成。");
    } else if (mainlyHan) {
        const outro = Math.max(8, maxDuration * 0.1);
        const budget = maxDuration - outro;
        if (budget > 0) {
            hanPerSecond = hanCharacters / budget;
            warnings.push(`按预留 ${outro.toFixed(1)} 秒尾奏（10% 或至少 8 秒）粗估汉字负荷，未计入前奏、间奏、重复和唱腔变化。`);
            if (hanPerSecond > 4.5) warnings.push("汉字演唱负荷较高，可能出现赶唱、遗漏或结尾不完整；可自行减少歌词或增加时长，不强制修改。");
        } else {
            warnings.push("当前时长不足以预留至少 8 秒尾奏，无法给出有意义的汉字速率估算。");
        }
    } else if (lyrics.trim()) {
        warnings.push("非中文或混合语言不套用汉字速率；词数仅用于参考，不能据此推断可演唱时长。");
    }
    return { hanCharacters, wordCount, lineCount: lines.length, sectionCount, hanPerSecond, warnings };
}

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) throw new DOMException("音频质量操作已取消。", "AbortError");
}

function checkMaxDuration(maxDuration: number): void {
    if (!Number.isFinite(maxDuration) || maxDuration <= 0) throw new RangeError("时长上限必须是有限正数。");
}

function validatePcm(channels: readonly Float32Array[], sampleRate: number, maxDuration: number): number {
    checkMaxDuration(maxDuration);
    if (sampleRate !== SONG_QUALITY_SAMPLE_RATE) throw new RangeError("仅支持 44100 Hz PCM。");
    if (channels.length !== 1 && channels.length !== 2) throw new RangeError("仅支持单声道或双声道音频。");
    const frames = channels[0]?.length;
    if (!Number.isSafeInteger(frames) || frames <= 0 || frames > MAX_FRAMES) throw new RangeError("音频必须非空且不超过 361 秒。");
    for (const channel of channels) {
        if (!(channel instanceof Float32Array) || channel.length !== frames) throw new RangeError("PCM 必须是等长的 Float32Array 声道。");
    }
    return frames;
}

async function yieldToUi(signal?: AbortSignal): Promise<void> {
    checkAbort(signal);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    checkAbort(signal);
}

type PcmStats = { peak: number; energy: number; tailEnergy: number };

function makeReport(stats: PcmStats, frames: number, channelCount: number, maxDuration: number): SongQualityReport {
    const durationSeconds = frames / SONG_QUALITY_SAMPLE_RATE;
    const tailFrames = Math.min(frames, SONG_QUALITY_SAMPLE_RATE / 10);
    const toDb = (amplitude: number) => amplitude > 0 ? 20 * Math.log10(amplitude) : null;
    const samplePeakDbfs = toDb(stats.peak);
    const rmsDbfs = toDb(Math.sqrt(stats.energy / (frames * channelCount)));
    const tailRmsDbfs = toDb(Math.sqrt(stats.tailEnergy / (tailFrames * channelCount)));
    const nearDurationLimit = Math.abs(durationSeconds - maxDuration) <= 0.25 + 1e-9;
    const activeTail = tailRmsDbfs !== null && tailRmsDbfs > -35;
    const possibleTruncation = nearDurationLimit && activeTail;
    const warnings = ["仅测量采样峰值和 RMS，不是 true peak（真峰值）或 LUFS；不能代替试听。"];
    if (samplePeakDbfs !== null && samplePeakDbfs >= 0) warnings.push("采样峰值达到或超过 0 dBFS，可能存在削波；单凭峰值不能确认，衰减也不能修复已经削波的失真。");
    if (possibleTruncation) warnings.push("时长在设置上限的 0.25 秒容差内，且最后 100 毫秒 RMS 高于 -35 dBFS，疑似截尾；这不是确定判断，请试听结尾。");
    else if (activeTail) warnings.push("最后 100 毫秒仍有较高能量，建议试听结尾是否自然；未满足触顶条件，不据此判断截尾。");
    if (durationSeconds > maxDuration + 0.25) warnings.push("实际音频时长超过设置上限，请核对原始音频；本工具不会裁剪。");
    return { version: 1, durationSeconds, sampleRate: SONG_QUALITY_SAMPLE_RATE, channels: channelCount, samplePeakDbfs, rmsDbfs, tailRmsDbfs, nearDurationLimit, possibleTruncation, warnings };
}

async function scanPcm(channels: readonly Float32Array[], frames: number, signal?: AbortSignal): Promise<PcmStats> {
    const stats: PcmStats = { peak: 0, energy: 0, tailEnergy: 0 };
    const tailStart = Math.max(0, frames - SONG_QUALITY_SAMPLE_RATE / 10);
    for (let start = 0; start < frames; start += CHUNK_FRAMES) {
        await yieldToUi(signal);
        const end = Math.min(frames, start + CHUNK_FRAMES);
        for (const channel of channels) {
            for (let frame = start; frame < end; frame++) {
                const sample = channel[frame];
                if (!Number.isFinite(sample)) throw new RangeError("PCM 含非有限采样值，无法分析或导出。");
                const magnitude = Math.abs(sample);
                if (magnitude > stats.peak) stats.peak = magnitude;
                const energy = sample * sample;
                stats.energy += energy;
                if (frame >= tailStart) stats.tailEnergy += energy;
            }
        }
    }
    checkAbort(signal);
    return stats;
}

/** 扫描全部采样，不抽样、不修改输入；长循环分片让出 UI 线程。 */
export async function scanSongPcm(channels: readonly Float32Array[], sampleRate: number, maxDuration: number, signal?: AbortSignal): Promise<SongQualityReport> {
    checkAbort(signal);
    const frames = validatePcm(channels, sampleRate, maxDuration);
    return makeReport(await scanPcm(channels, frames, signal), frames, channels.length, maxDuration);
}

/** 仅衰减到不高于 -3 dBFS 的采样峰值；不放大、不淡出、不修复已削波音频。 */
export async function encodeSongHeadroomWav(channels: readonly Float32Array[], sampleRate: number, maxDuration: number, signal?: AbortSignal): Promise<SongHeadroomResult> {
    checkAbort(signal);
    const frames = validatePcm(channels, sampleRate, maxDuration);
    const original = await scanPcm(channels, frames, signal);
    const gain = original.peak > TARGET_PEAK ? TARGET_PEAK / original.peak : 1;
    const gainDb = gain < 1 ? 20 * Math.log10(gain) : 0;
    checkAbort(signal);
    const blockAlign = channels.length * 2;
    const dataSize = frames * blockAlign;
    // validatePcm 已将分配限制为最多 361 秒、双声道、16 位，绝不按未验证元数据分配。
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const ascii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    ascii(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    ascii(8, "WAVE");
    ascii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels.length, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true);
    ascii(36, "data");
    view.setUint32(40, dataSize, true);
    const output: PcmStats = { peak: 0, energy: 0, tailEnergy: 0 };
    const tailStart = Math.max(0, frames - sampleRate / 10);
    let offset = 44;
    for (let start = 0; start < frames; start += CHUNK_FRAMES) {
        await yieldToUi(signal);
        const end = Math.min(frames, start + CHUNK_FRAMES);
        for (let frame = start; frame < end; frame++) {
            for (const channel of channels) {
                const sample = channel[frame];
                if (!Number.isFinite(sample)) throw new RangeError("PCM 含非有限采样值，无法导出。");
                // 向零量化，避免四舍五入使输出采样峰值略微超过 -3 dBFS。
                const integer = Math.trunc(Math.max(-TARGET_PEAK, Math.min(TARGET_PEAK, sample * gain)) * 32768);
                view.setInt16(offset, integer, true);
                offset += 2;
                const quantized = integer / 32768;
                const magnitude = Math.abs(quantized);
                if (magnitude > output.peak) output.peak = magnitude;
                const energy = quantized * quantized;
                output.energy += energy;
                if (frame >= tailStart) output.tailEnergy += energy;
            }
        }
    }
    checkAbort(signal);
    const report = makeReport(output, frames, channels.length, maxDuration);
    report.warnings.push("WAV16 是独立副本，只保留采样峰值余量；没有淡出或修复失真，不保证真峰值安全，也不修复歌词或截尾。");
    if (original.peak >= 1) report.warnings.push("原音频采样峰值达到或超过 0 dBFS；即使副本峰值降低，也不能修复可能已经发生的削波。");
    return { blob: new Blob([buffer], { type: "audio/wav" }), report, gainDb };
}

function waitForAudioWork<T>(work: Promise<T>, signal: AbortSignal | undefined, stage: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (error: unknown, value?: T) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            if (error) reject(error);
            else resolve(value as T);
        };
        const abort = () => finish(new DOMException("音频质量操作已取消。", "AbortError"));
        // 即使已取消也订阅底层 Promise，防止稍后的解码失败成为未处理拒绝。
        work.then((value) => finish(null, value), (error) => finish(error || new Error(`${stage}失败。`)));
        if (signal?.aborted) { abort(); return; }
        signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => finish(new DOMException(`${stage}超时（30 秒）；若浏览器仍在解码，需等待其结束后再试。`, "TimeoutError")), AUDIO_TIMEOUT_MS);
    });
}

async function preflightAudio(blob: Blob, signal?: AbortSignal): Promise<void> {
    checkAbort(signal);
    if (typeof Audio === "undefined") throw new Error("当前环境不支持浏览器本地音频元数据预检。");
    const audio = new Audio();
    const url = URL.createObjectURL(blob);
    try {
        audio.preload = "metadata";
        const loaded = new Promise<void>((resolve, reject) => {
            audio.onloadedmetadata = () => resolve();
            audio.onerror = () => reject(new Error("无法读取音频元数据；浏览器可能不支持该格式。"));
        });
        audio.src = url;
        audio.load();
        await waitForAudioWork(loaded, signal, "读取音频元数据");
        if (!Number.isFinite(audio.duration) || audio.duration <= 0 || audio.duration > SONG_QUALITY_MAX_SECONDS) throw new RangeError("元数据预检失败：音频必须非空且不超过 361 秒。");
    } finally {
        audio.onloadedmetadata = null;
        audio.onerror = null;
        try {
            audio.pause();
            audio.removeAttribute("src");
            audio.load();
        } finally {
            URL.revokeObjectURL(url);
        }
    }
}

async function withDecodedAudio<T>(blob: Blob, maxDuration: number, signal: AbortSignal | undefined, process: (channels: readonly Float32Array[]) => Promise<T>): Promise<T> {
    checkAbort(signal);
    checkMaxDuration(maxDuration);
    if (!Number.isSafeInteger(blob.size) || blob.size <= 0 || blob.size > SONG_QUALITY_MAX_COMPRESSED_BYTES) throw new RangeError("音频文件必须非空且不超过 48 MiB。");
    if (audioOperationBusy) throw new Error("音频质量工具正忙，请等待当前操作或底层解码结束后再试。");
    audioOperationBusy = true;
    let context: AudioContext | null = null;
    let pending: Promise<unknown> | null = null;
    const release = async () => {
        try { await context?.close(); } catch { /* 关闭失败不覆盖质量分析结果。 */ }
        finally { audioOperationBusy = false; }
    };
    try {
        await preflightAudio(blob, signal);
        checkAbort(signal);
        const Ctor = globalThis.AudioContext || (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) throw new Error("当前浏览器不支持本地音频解码。");
        context = new Ctor({ sampleRate: SONG_QUALITY_SAMPLE_RATE });
        if (context.sampleRate !== SONG_QUALITY_SAMPLE_RATE) throw new Error("浏览器未能建立 44100 Hz 解码上下文。");
        const reading = blob.arrayBuffer();
        pending = reading;
        const compressed = await waitForAudioWork(reading, signal, "读取音频文件");
        pending = null;
        checkAbort(signal);
        if (compressed.byteLength !== blob.size || compressed.byteLength > SONG_QUALITY_MAX_COMPRESSED_BYTES) throw new RangeError("音频文件大小异常。");
        const decoding = context.decodeAudioData(compressed);
        pending = decoding;
        const decoded = await waitForAudioWork(decoding, signal, "解码音频");
        pending = null;
        checkAbort(signal);
        if (decoded.sampleRate !== SONG_QUALITY_SAMPLE_RATE || !Number.isFinite(decoded.duration) || decoded.duration <= 0 || decoded.duration > SONG_QUALITY_MAX_SECONDS || !Number.isSafeInteger(decoded.length) || decoded.length <= 0 || decoded.length > MAX_FRAMES) throw new RangeError("解码音频必须为 44100 Hz 且不超过 361 秒。");
        if (decoded.numberOfChannels !== 1 && decoded.numberOfChannels !== 2) throw new RangeError("仅支持单声道或双声道音频。");
        const channels: Float32Array[] = [];
        for (let channel = 0; channel < decoded.numberOfChannels; channel++) channels.push(decoded.getChannelData(channel));
        return await process(channels);
    } finally {
        // decodeAudioData 无标准取消接口。超时/取消立即返回，但锁必须等待实际解码结束。
        if (pending) void pending.then(release, release);
        else await release();
    }
}

/** 全程浏览器本地处理，不上传、不访问网关，不持久缓存 PCM。 */
export function analyzeSongAudioBlob(blob: Blob, maxDuration: number, signal?: AbortSignal): Promise<SongQualityReport> {
    return withDecodedAudio(blob, maxDuration, signal, (channels) => scanSongPcm(channels, SONG_QUALITY_SAMPLE_RATE, maxDuration, signal));
}

export function createSongHeadroomWav(blob: Blob, maxDuration: number, signal?: AbortSignal): Promise<SongHeadroomResult> {
    return withDecodedAudio(blob, maxDuration, signal, (channels) => encodeSongHeadroomWav(channels, SONG_QUALITY_SAMPLE_RATE, maxDuration, signal));
}
