// 协议兼容的 ComfyUI 假服务：验证「网关 → 节点 → 回包 → 落库 → 前端渲染」整条链路。
// 真实 ComfyUI 在本机启动失败（卡在初始化），这里用固定回包代替推理：
// - 文本：识别 llama_cpp_instruct_adv，按 system_prompt 返回预置 JSON
// - 图像 / 视频 / 音频：识别 Save 节点，返回 ffmpeg 现做的占位素材
// 目的是验证漫剧的生成路由、章节/分镜入库、素材落库、成片合成与前端渲染，
// 而不是模型质量。
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const PORT = Number(process.env.MOCK_PORT || 18188);

const NOVEL_JSON = JSON.stringify({
  title: "雾港列车",
  premise: "末班列车穿过浓雾，乘客逐个消失",
  synopsis: "售票员在最后一节车厢里找那本失踪的乘客名册，发现每一页都写着还没上车的人。",
  chapters: [
    { seq: 1, title: "末班车", outline: "目标：清点乘客 / 阻碍：雾里少了一节车厢 / 变化：名册多出一页 / 钩子：那一页写着售票员的名字" },
    { seq: 2, title: "名册", outline: "目标：查名册 / 阻碍：字迹在自己变 / 变化：乘客名单重排 / 钩子：广播念出下一个下车的名字" },
    { seq: 3, title: "第七节", outline: "目标：走到第七节 / 阻碍：走廊无限循环 / 变化：遇见上一位售票员 / 钩子：他说这趟车从没到过站" },
  ],
});

const STORYBOARD_JSON = JSON.stringify({
  characters: [
    { id: "char-1", name: "售票员", role: "主角", appearance: "三十岁男性，短发，眼下有黑眼圈", description: "蓝制服，胸前别旧铜章", prompt: "三十岁男性售票员，蓝制服，旧铜章，站台灯下，国漫厚涂冷色调，半身像" },
    { id: "char-2", name: "老售票员", role: "配角", appearance: "六十岁，灰白头发", description: "褪色制服，手里提着灯", prompt: "六十岁老售票员，褪色制服，提灯，雾中，国漫厚涂" },
  ],
  scenes: [
    { id: "scene-1", name: "末班车厢", description: "午夜，浓雾，老式绿皮车厢，灯管忽明忽暗", prompt: "午夜绿皮车厢内部，浓雾从门缝渗入，灯管频闪，国漫厚涂，冷绿调" },
    { id: "scene-2", name: "连接处", description: "两节车厢之间的折棚，风很大", prompt: "列车连接处折棚，风灌入，铁皮反光，night, cinematic" },
  ],
  props: [
    { id: "prop-1", name: "乘客名册", description: "牛皮封面，页边卷曲", prompt: "牛皮封面乘客名册，页边卷曲，暖色台灯下，特写" },
  ],
  shots: [
    { id: "shot-1", title: "雾里的车头", duration: 5, shotType: "远景", cameraAngle: "平视", storyBeat: "交代环境", actionProgression: "列车从雾里推出，灯扫过铁轨", dialogue: "", positive: "浓雾中的绿皮列车车头，前灯刺破雾气，铁轨反光，国漫厚涂，冷绿调，宽画幅", negative: "模糊，低清", videoMode: "图生视频", refs: { characters: [], scene: "scene-1", props: [] } },
    { id: "shot-2", title: "售票员清点", duration: 6, shotType: "中景", cameraAngle: "平视", storyBeat: "建立目标", actionProgression: "他挨个座位数人，指尖停在空座上", dialogue: "还有一位。", positive: "绿皮车厢内，售票员手持名册逐排清点，空座上有一件外套，灯管频闪，国漫厚涂，冷绿调", negative: "", videoMode: "图生视频", refs: { characters: ["char-1"], scene: "scene-1", props: ["prop-1"] } },
    { id: "shot-3", title: "多出的一页", duration: 4, shotType: "特写", cameraAngle: "俯拍", storyBeat: "抛出钩子", actionProgression: "名册自己翻页，露出写着售票员名字的一行", dialogue: "", positive: "牛皮名册特写，纸页自行翻动，一行墨迹写着名字，暖黄台灯，浅景深，国漫厚涂", negative: "文字乱码", videoMode: "图生视频", refs: { characters: [], scene: "scene-1", props: ["prop-1"] } },
  ],
});

const ASSETS_JSON = JSON.stringify({
  characters: [{ id: "char-1", name: "售票员", role: "主角", appearance: "三十岁男性", prompt: "三十岁男性售票员，蓝制服，旧铜章，国漫厚涂" }],
  scenes: [{ id: "scene-1", name: "末班车厢", description: "午夜绿皮车厢", prompt: "午夜绿皮车厢内部，浓雾，冷绿调，国漫厚涂" }],
  props: [{ id: "prop-1", name: "乘客名册", description: "牛皮封面", prompt: "牛皮封面乘客名册，特写，暖色台灯" }],
  musics: [{ name: "雾港主题", description: "全片复用，标题与结尾各一次", prompt: "低音提琴长音铺底 + 稀疏钢琴单音，压抑、悬疑，60BPM" }],
});

// 关了背景音乐的项目，模型不应该给 musics —— 这里按提示词里的要求模拟同样的行为。
const ASSETS_NO_MUSIC_JSON = (() => {
  const parsed = JSON.parse(ASSETS_JSON);
  delete parsed.musics;
  return JSON.stringify(parsed);
})();

const LOCKS_JSON = JSON.stringify({
  pictureOrder: [
    { index: 1, name: "售票员", kind: "characters", assetId: "char-1" },
    { index: 2, name: "老售票员", kind: "characters", assetId: "char-2" },
    { index: 3, name: "末班车厢", kind: "scenes", assetId: "scene-1" },
    { index: 4, name: "连接处", kind: "scenes", assetId: "scene-2" },
    { index: 5, name: "乘客名册", kind: "props", assetId: "prop-1" },
  ],
  characters: [
    { assetId: "char-1", name: "售票员", speakerId: "S1", outfitLock: "蓝色制服，胸前别旧铜章，黑色便鞋", hairLock: "短黑发，无秃顶", voiceLock: "低沉男声，3 字/秒", positionLock: "站在车厢过道，不离开名册旁", faceNote: "眼下黑眼圈" },
    { assetId: "char-2", name: "老售票员", speakerId: "S2", outfitLock: "褪色灰制服，手里提旧灯", hairLock: "灰白短发", voiceLock: "沙哑老男声", positionLock: "站在连接处门边", faceNote: "皱纹深" },
  ],
  scenes: [{ assetId: "scene-1", name: "末班车厢", layoutLock: "座椅分列过道两侧，名册在售票员手中", lightLock: "午夜冷绿灯管频闪" }],
  props: [{ assetId: "prop-1", name: "乘客名册", lock: "牛皮封面，页边卷曲" }],
});

const h3Fields = (shotId) => ({
  shotId,
  subject_definitions: "<Subject 1> is the conductor from <Picture 1>, blue uniform, short black hair, (S1).",
  summary: "[reference generation] 5s shot. Conductor LOCKED: blue uniform, short black hair.",
  retention_analysis: "<Subject 1>: fully_preserved - face from <Picture 1>; OUTFIT FULLY PRESERVED.",
  detailed_description: "The target video is in a cool green cel-shaded style. CONDUCTOR OUTFIT LOCKED THROUGHOUT: blue uniform, short black hair.",
  overall_soundscape: "Soft train hum, fluorescent flicker, breath.",
  non_diegetic_music: "N/A",
});
const H3_JSON = JSON.stringify({ prompts: [h3Fields("shot-1"), h3Fields("shot-2"), h3Fields("shot-3")] });

function replyFor(systemPrompt = "", userPrompt = "") {
  // 用系统提示词里的任务标记分派：三段规范正文互相引用，按关键词猜会串台。
  if (/本次任务类型：h3/.test(systemPrompt)) return H3_JSON;
  if (/本次任务类型：locks/.test(systemPrompt)) return LOCKS_JSON;
  if (/本次任务类型：storyboard|分镜|镜头表/.test(systemPrompt)) return STORYBOARD_JSON;
  // 「不要输出 musics」这条规则由提示词控制，这里跟着走，好让无 BGM 的链路也能被测到。
  if (/抽取可复用|素材/.test(systemPrompt)) return /不要输出 "musics"/.test(systemPrompt) ? ASSETS_NO_MUSIC_JSON : ASSETS_JSON;
  if (/章节骨架|总纲|分卷|故事设定/.test(systemPrompt)) return NOVEL_JSON;
  if (/本章正文|一章正文/.test(systemPrompt)) {
    return `雾从门缝里钻进来，像有人在车厢另一头慢慢吐气。售票员把名册翻到新的一页，纸上只有一行字，墨还没干。\n\n"下一位乘客，"广播说，"请在第七节车厢下车。"\n\n他抬头，车厢尽头的灯灭了。（${userPrompt.slice(0, 20)}…）`;
  }
  return "好的。";
}

// ---- 节点清单：从已注册的工作流 JSON 里刮出所有 class_type ----
// 网关的出图/出视频前置会拿 /object_info 校验「节点是否齐全」，
// 空清单会导致所有模型报 workflow_unavailable，所以必须回一份超集。
function collectNodeClasses() {
  const root = path.resolve(import.meta.dirname, "..", "workflows");
  const classes = new Set();
  const walk = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value.class_type === "string" && value.class_type) classes.add(value.class_type);
    for (const child of Object.values(value)) walk(child);
  };
  const visit = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      try {
        walk(JSON.parse(fs.readFileSync(full, "utf8")));
      } catch {
        // 坏文件跳过即可，mock 不需要完整性。
      }
    }
  };
  visit(root);
  return classes;
}

let NODE_CLASSES = new Set();
function objectInfo() {
  const info = {};
  for (const name of NODE_CLASSES) {
    info[name] = { input: { required: {} }, input_order: { required: [] }, output: [], output_name: [], output_node: /Save|Preview/i.test(name), name, display_name: name, category: "mock", description: "" };
  }
  return info;
}

// ---- 占位素材：用 ffmpeg 现做一次，之后常驻内存 ----
const mediaDir = path.join(os.tmpdir(), "drama-e2e-mock");
let PNG = null;
let MP4 = null;
let WAV = null;

function buildMedia() {
  fs.mkdirSync(mediaDir, { recursive: true });
  const png = path.join(mediaDir, "mock.png");
  const mp4 = path.join(mediaDir, "mock.mp4");
  const wav = path.join(mediaDir, "mock.wav");
  const run = (args) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { stdio: "ignore" });
  if (!fs.existsSync(png)) {
    run(["-f", "lavfi", "-i", "color=c=0x2b3a55:s=640x360", "-frames:v", "1", "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=0x8fa8c8@0.35:t=8", png]);
  }
  if (!fs.existsSync(mp4)) {
    run(["-f", "lavfi", "-i", "color=c=0x1d2b3a:s=640x360:d=3:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4]);
  }
  if (!fs.existsSync(wav)) {
    run(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", wav]);
  }
  PNG = fs.readFileSync(png);
  MP4 = fs.readFileSync(mp4);
  WAV = fs.readFileSync(wav);
}

// 上一次 /prompt 提交的产物种类，供 /history 回包使用
// 每个 prompt_id 记住自己的产物种类与文本，避免并发请求互相覆盖
const jobs = new Map();
let jobSeq = 0;
let lastJobId = "";
let lastJob = { kind: "text", nodeId: "4", filename: "mock.png", text: "" };

function detectKind(workflow) {
  const entries = Object.entries(workflow || {});
  const byClass = (re) => entries.find(([, node]) => node && re.test(String(node.class_type || "")));
  const llm = byClass(/llama_cpp_instruct/);
  if (llm) {
    // 文本结果落在 TE_text_display 节点上，网关读的是那个节点，不是 llama 节点本身。
    const display = byClass(/TE_text_display/);
    return { kind: "text", nodeId: display ? display[0] : llm[0], filename: "" };
  }
  const video = byClass(/SaveVideo|SaveWEBM|SaveAnimatedWEBP|VideoCombine|SaveMP4/i);
  if (video) return { kind: "video", nodeId: video[0], filename: "mock-video.mp4" };
  const audio = byClass(/SaveAudio|SaveFlac|SaveMp3|PreviewAudio/i);
  if (audio) return { kind: "audio", nodeId: audio[0], filename: "mock-audio.wav" };
  const image = byClass(/SaveImage|PreviewImage/i);
  if (image) return { kind: "image", nodeId: image[0], filename: "mock-image.png" };
  return { kind: "image", nodeId: entries[0]?.[0] || "1", filename: "mock-image.png" };
}

function outputFor(job) {
  const file = { filename: job.filename, subfolder: "", type: "output" };
  const key = job.kind === "video" ? "gifs" : job.kind === "audio" ? "audio" : "images";
  return { [job.nodeId]: { [key]: [file] } };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (url.pathname === "/system_stats") {
    return send(200, { system: { os: "nt", ram_total: 32000000000, ram_free: 16000000000, comfyui_version: "mock" }, devices: [{ name: "mock-cuda", type: "cuda", vram_total: 16000000000, vram_free: 12000000000 }] });
  }
  if (url.pathname === "/object_info") return send(200, objectInfo());
  if (url.pathname === "/models") return send(200, []);
  if (url.pathname.startsWith("/models/")) return send(200, []);
  if (url.pathname === "/queue") return send(200, { queue_running: [], queue_pending: [] });
  if (url.pathname === "/interrupt" || url.pathname === "/free") return send(200, {});
  if (url.pathname === "/upload/image" || url.pathname === "/upload/mask") {
    // 只回包，不落盘：参考图上传只用于拼工作流，mock 不真的读图。
    let size = 0;
    req.on("data", (chunk) => (size += chunk.length));
    req.on("end", () => send(200, { name: `mock-upload-${size}.png`, subfolder: "", type: "input" }));
    return;
  }
  if (url.pathname === "/prompt" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let job = { kind: "text", nodeId: "4", filename: "", text: "好的。" };
      try {
        const payload = JSON.parse(body || "{}");
        const workflow = payload.prompt || {};
        job = { ...detectKind(workflow), text: "" };
        if (job.kind === "text") {
          const llm = Object.values(workflow).find((node) => node && /llama_cpp_instruct/.test(String(node.class_type || "")));
          job.text = replyFor(llm?.inputs?.system_prompt || "", llm?.inputs?.custom_prompt || "");
        } else {
          // 记下工作流里真正请求的尺寸：分辨率档是否传到出图链，只有这里能看清。
          const dims = Object.values(workflow)
            .map((node) => node?.inputs || {})
            .map((inputs) => `${inputs.width ?? ""}x${inputs.height ?? ""}`)
            .find((pair) => /^\d+x\d+$/.test(pair));
          console.log(`[${job.kind}] ${dims || "no-size"}`);
        }
      } catch {
        // 兜底保留默认文本回包
      }
      jobSeq += 1;
      const promptId = `mock-prompt-${jobSeq}`;
      jobs.set(promptId, job);
      lastJobId = promptId;
      lastJob = job;
      send(200, { prompt_id: promptId, number: jobSeq, node_errors: {} });
    });
    return;
  }
  if (url.pathname.startsWith("/history/")) {
    const id = decodeURIComponent(url.pathname.split("/").pop());
    const job = jobs.get(id) || lastJob;
    const outputs = job.kind === "text"
      ? { [job.nodeId || "4"]: { text: [job.text || "好的。"] } }
      : outputFor(job);
    return send(200, {
      [id]: {
        prompt: [],
        outputs,
        status: { status_str: "success", completed: true, messages: [["execution_start", { prompt_id: id }], ["execution_success", { prompt_id: id }]] },
      },
    });
  }
  if (url.pathname === "/history") return send(200, {});
  if (url.pathname === "/view") {
    const name = String(url.searchParams.get("filename") || "");
    const isVideo = /\.mp4$/i.test(name);
    const isAudio = /\.(wav|mp3|flac)$/i.test(name);
    const buf = isVideo ? MP4 : isAudio ? WAV : PNG;
    res.writeHead(200, { "Content-Type": isVideo ? "video/mp4" : isAudio ? "audio/wav" : "image/png", "Content-Length": buf.length });
    res.end(buf);
    return;
  }
  send(404, { error: "not found" });
});

try {
  buildMedia();
} catch (error) {
  console.error("ffmpeg 生成占位素材失败：", error?.message || error);
}
try {
  NODE_CLASSES = collectNodeClasses();
  console.log(`已加载节点清单 ${NODE_CLASSES.size} 个`);
} catch (error) {
  console.error("扫描工作流节点失败：", error?.message || error);
}
server.listen(PORT, "127.0.0.1", () => console.log(`mock comfyui on ${PORT}（文本 + 图/视频/音频）`));
