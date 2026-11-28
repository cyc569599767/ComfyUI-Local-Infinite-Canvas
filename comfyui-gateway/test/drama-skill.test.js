import test from "node:test";
import assert from "node:assert/strict";

import {
  auditDramaProject,
  buildH3CompileSystem,
  buildLocksSystem,
  buildStoryboardSystem,
  computePace,
  countDialogueChars,
  countPauseSeconds,
  formatH3Prompt,
  isCompleteH3Prompt,
  shortDramaSkillFor,
  validateStoryboard,
} from "../src/drama-skill.js";

const h3Fixture = {
  subject_definitions: "subjects",
  summary: "summary",
  retention_analysis: "retention",
  detailed_description: "detail",
  overall_soundscape: "sound",
  non_diegetic_music: "N/A",
};

test("规范从项目内 skill 文件加载，按阶段裁剪无关章节", () => {
  const storyboard = shortDramaSkillFor("storyboard");
  assert.match(storyboard.skill, /语速计算规则/);
  assert.match(storyboard.template, /分镜表模板/);
  assert.doesNotMatch(storyboard.skill, /H3 六段式规范/);

  const h3 = shortDramaSkillFor("h3");
  assert.match(h3.skill, /H3 六段式规范/);
  assert.match(h3.template, /H3 六段式提示词模板/);
  assert.doesNotMatch(h3.skill, /分镜表规范/);

  assert.match(buildStoryboardSystem({ maxShotSeconds: 8 }), /speakingCharacterId/);
  assert.match(buildLocksSystem({}), /pictureOrder/);
  assert.match(buildH3CompileSystem(), /non_diegetic_music/);
});

test("语速计算扣掉气口与纯动作时间", () => {
  const dialogue = "所以你在这干了八年都没做成的事，一个新人七天做成了。赵磊——废物到哪都一样。";
  assert.equal(countPauseSeconds(dialogue), 0.8);
  assert.equal(countDialogueChars(dialogue), 33);
  assert.equal(computePace({ duration: 8, dialogue }), 4.6);
  assert.equal(computePace({ duration: 8, dialogue, actionSeconds: 2 }), 6.3);
  assert.equal(computePace({ duration: 3, dialogue: "你好" }), 0.7);
});

test("分镜校验抓住语速、锁人、时间连续性和编号问题", () => {
  const board = {
    characters: [{ id: "char-1" }, { id: "char-2" }],
    shots: [
      {
        id: "shot-1",
        duration: 8,
        start: 0,
        dialogue: "你——到底想干什么，我不能答应你这样的条件。",
        pauseSeconds: 0,
        speakerId: "S1",
        speakingCharacterId: "char-1",
        refs: { characters: ["char-2"], scene: "scene-9", props: [] },
      },
      { id: "shot-2", duration: 30, start: 7, dialogue: "", refs: { characters: [], scene: "", props: [] } },
    ],
  };
  const issueCodes = validateStoryboard(board, { maxShotSeconds: 8, locks: { pictureOrder: [{ assetId: "scene-1" }] } }).map((item) => item.code);
  assert.ok(issueCodes.includes("pause_mismatch"));
  assert.ok(issueCodes.includes("speaker_not_in_frame"));
  assert.ok(issueCodes.includes("bad_start"));
  assert.ok(issueCodes.includes("bad_duration"));
  assert.ok(issueCodes.includes("ref_not_numbered"));
});

test("六段式必须齐全，拼接时按固定字段顺序", () => {
  assert.equal(isCompleteH3Prompt({ ...h3Fixture, summary: "" }), false);
  assert.equal(isCompleteH3Prompt(h3Fixture), true);
  const output = formatH3Prompt(h3Fixture);
  assert.ok(output.indexOf("subject_definitions:") < output.indexOf("summary:"));
  assert.ok(output.indexOf("detailed_description:") < output.indexOf("non_diegetic_music:"));
});

test("项目交付校验覆盖锁定表、BGM 和 H3 完整性", () => {
  const issues = auditDramaProject({
    settings: { musicEnabled: true, maxShotSeconds: 8 },
    assets: { characters: [{ id: "char-1", name: "岚汐" }] },
    locks: { characters: [{ assetId: "char-1", name: "岚汐", speakerId: "S1" }], scenes: [], props: [], pictureOrder: [] },
    shots: [{ id: "shot-1", duration: 5, dialogue: "", refs: { characters: [], scene: "", props: [] }, h3Prompt: h3Fixture }],
  });
  const codes = issues.map((item) => item.code);
  assert.ok(codes.includes("bgm_enabled"));
  assert.ok(codes.includes("lock_incomplete"));
  assert.ok(!codes.includes("h3_incomplete"));

  const clean = auditDramaProject({
    settings: { musicEnabled: false, maxShotSeconds: 8 },
    assets: { characters: [] },
    locks: {
      characters: [{ assetId: "char-1", speakerId: "S1", outfitLock: "黑色西装", hairLock: "长直发", voiceLock: "低沉女声", positionLock: "坐桌后" }],
      scenes: [],
      props: [],
      pictureOrder: [],
    },
    shots: [{ id: "shot-1", duration: 5, dialogue: "", refs: { characters: [], scene: "", props: [] }, h3Prompt: h3Fixture }],
  });
  assert.deepEqual(clean, []);
});
