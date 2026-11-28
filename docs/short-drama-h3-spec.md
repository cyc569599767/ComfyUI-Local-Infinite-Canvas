# AI 漫剧：短剧分镜 + MiniMax H3 提示词生成规范

本文件是项目内对「短剧分镜 + MiniMax H3 提示词」生成规则的**唯一规范入口**。
AI 漫剧的小说拆解、分镜生成、H3 提示词编译、交付校验，一律以本文指向的 skill 文件为准，
不得在业务代码里另写一套互相冲突的提示词规则。

## 规范源码

| 路径 | 作用 |
|---|---|
| `comfyui-gateway/prompts/skills/short-drama-h3-prompt/SKILL.md` | 规则正文：人物三层加固、位置锁定、参考图编号、语速气口、说话镜头锁人、常见错误 |
| `comfyui-gateway/prompts/skills/short-drama-h3-prompt/references/template.md` | 分镜表模板、H3 六段式模板、语速示例、人物/滤镜速查、POV 要点 |
| `comfyui-gateway/prompts/skills/short-drama-h3-prompt/NOTICE.md` | 来源与许可说明 |
| `comfyui-gateway/prompts/skills/h3-prompt-writing/` | H3 五模式字段格式（与本规范互补：前者管质量，后者管格式） |

两个 skill 的分工：**h3-prompt-writing 管六段式字段格式，short-drama-h3-prompt 管短剧生成质量**。
全参考（Ref2VA）模式两者同时加载；其它模式只加载格式规范。

## 运行时加载入口

| 入口 | 用途 | 裁剪策略 |
|---|---|---|
| `comfyui-gateway/src/prompt-optimizer.js` | 云端 H3 提示词改写（Ref2VA） | 去掉人工流程章节，只保留生成规则 |
| `comfyui-gateway/src/drama-skill.js` | AI 漫剧分镜 / 锁定表 / H3 编译 | 按步骤分别保留分镜表规范或六段式规范，并保留交付检查清单 |

新增生成能力时必须复用上述加载入口，**不要复制整段规则到提示词字符串里**。
规则文本改动只需改 skill 文件，两条链路同时生效。

## AI 漫剧生产链路

```
小说想法 → 章节骨架 → 章节正文 → 素材库
                                  ↓
                          ① 生成锁定表 locks
                          ② 生成分镜 shots（注入规范 + 引用锁定表）
                          ③ 编译 H3 提示词 h3Prompt
                          ④ 交付校验 audit
                           ↓
                    出定妆图 / 首帧 / 视频 → 成片
```

每一步的产物都落在漫剧项目 JSON（`comfyui-gateway/src/drama-projects.js`），
浏览器 IndexedDB 只存媒体本体。

### ① 锁定表 locks

项目级、整剧统一。字段契约：

```ts
type DramaLockSheet = {
  pictureOrder: Array<{ index: number; name: string; kind: string; assetId: string }>;
  characters: Array<{
    assetId: string; name: string; speakerId: string;
    outfitLock: string; hairLock: string; voiceLock: string;
    positionLock: string; faceNote: string;
  }>;
  scenes: Array<{ assetId: string; name: string; layoutLock: string; lightLock: string }>;
  props: Array<{ assetId: string; name: string; lock: string }>;
};
```

`pictureOrder` 是整剧统一的 `Picture 1/2/3...` 编号，镜头和提示词只能引用这里的条目。

### ② 分镜 shots

除原有字段外，每个镜头必须携带：

| 字段 | 含义 |
|---|---|
| `start` | 本段内起始秒数 |
| `speakerId` | 说话人 ID（对应锁定表 `S1/S2...`） |
| `speakingCharacterId` | 镜头锁定的说话角色 assetId |
| `pauseSeconds` | 气口总时长，`——` 每个按 0.8s 计 |
| `actionSeconds` | 纯动作耗时，需从语速计算中扣除 |
| `pace` | 实际语速 = 台词字数 ÷ (时长 − 气口 − 纯动作) |
| `positionLock` | 本镜空间锚点，与锁定表一致 |

分镜系统提示词由 `drama-skill.js` 注入规范后生成；`validateStoryboard()` 负责返回不合格项。

### ③ H3 提示词 h3Prompt

每镜一份，六个字段固定顺序写入 `subject_definitions`、`summary`、
`retention_analysis`、`detailed_description`、`overall_soundscape`、`non_diegetic_music`。

`detailed_description` 第一句写风格，第二句大写强调服装锁定，每个出现人物的镜头重复服装关键词。
无 BGM 时 `non_diegetic_music = N/A`，环境音保留在 `overall_soundscape`。

### ④ 交付校验 audit

`GET /api/dramas/:id/audit` 返回问题清单，覆盖：

- 语速是否超范围（5 字/秒以上且叠气口直接判不合格）
- 台词字数与镜头时长是否对得上
- 说话镜头是否锁人（`speakingCharacterId` 必须在 `refs.characters` 中）
- 参考图编号是否全部来自锁定表
- 锁定表字段是否齐全、H3 六段式是否完整、BGM 是否误开

## 质量铁律

1. 人物一致性优先：服装、发型、音色、位置每段每镜头重复，不只写一次。
2. 每段第 4 秒必须进入对话，纯动作/环境镜头不超过 3 秒。
3. 语速先扣气口和动作时间再算；说不完就拆镜头或拆段，不硬挤。
4. 空间锚点固定，多人场景优先局部中景，少用全景。
5. 谁说话镜头锁谁，避免错误的人动嘴。
6. 默认无 BGM，只保留环境音。
