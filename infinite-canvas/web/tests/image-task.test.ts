import { expect, test, afterEach, spyOn } from "bun:test";
import { ensureImageTaskSupport, submitImageTask, readImageTask, waitForImageTask, cancelImageTask, ImageTaskError } from "../src/services/api/image-task";
const fetchOriginal = globalThis.fetch;
afterEach(()=>{globalThis.fetch=fetchOriginal;});
const task={id:"image_test",baseUrl:"http://127.0.0.1:8190"};
const reply=(status:string,patch={})=>Response.json({id:task.id,object:"image",status,...patch});
test("图片恢复只查原ID，阶段到完成，产物使用原网关",async()=>{
 const calls:string[]=[];const statuses=["queued","running","completed"];
 globalThis.fetch=(async(url:any,init:any)=>{calls.push(`${init?.method||"GET"} ${url}`);const status=statuses.shift()!;return reply(status,status==="completed"?{result:{data:[{url:"http://old-host/files/image.png"}]}}:{});}) as any;
 const seen:string[]=[];const result=await waitForImageTask(task,{pollIntervalMs:0,onProgress:t=>seen.push(t.status)});
 expect(calls.every(x=>x.startsWith("GET "))).toBe(true);expect(seen).toEqual(["queued","running","completed"]);expect(result[0].dataUrl).toBe("http://127.0.0.1:8190/files/image.png");
});
test("部分图片已删时只返回未删项且保留原始索引",async()=>{
 globalThis.fetch=(async()=>reply("completed",{result:{data:[{url:null,artifactDeleted:true},{url:"/files/second.png"}]}})) as any;
 expect(await waitForImageTask(task,{pollIntervalMs:0})).toEqual([{id:"image_test:1",dataUrl:"http://127.0.0.1:8190/files/second.png"}]);
});
test("POST丢响应只允许之后GET，不自动重提交",async()=>{
 let posts=0;globalThis.fetch=(async(_url:any,init:any)=>{if(init?.method==="POST"){posts++;throw new TypeError("lost response");}return reply("completed",{result:{data:[{url:"/files/a.png"}]}});}) as any;
 await submitImageTask(task,"/images/generations",{prompt:"a"});await waitForImageTask(task,{pollIntervalMs:0});expect(posts).toBe(1);
});
test("旧网关阻止生成，明确要求升级，不降级同步提交",async()=>{
 globalThis.fetch=(async()=>Response.json({error:{message:"Not found"}},{status:404})) as any;
 await expect(ensureImageTaskSupport(task.baseUrl)).rejects.toThrow("重启");
});
test("404暂失保留任务、不伪成功，取消仅显式调用",async()=>{
 let posts=0;globalThis.fetch=(async(_url:any,init:any)=>{if(init?.method==="POST"){posts++;return reply("cancelled");}return Response.json({error:{message:"not found"}},{status:404});}) as any;
 await expect(waitForImageTask(task,{pollIntervalMs:0})).rejects.toBeInstanceOf(ImageTaskError);expect(posts).toBe(0);
 expect((await cancelImageTask(task)).status).toBe("cancelled");expect(posts).toBe(1);
});
test("multipart沿用参考图并传async和同一task ID",async()=>{
 let body:FormData|undefined;globalThis.fetch=(async(_url:any,init:any)=>{body=init.body;return reply("queued");}) as any;
 const form=new FormData();form.set("image",new Blob(["ref"],{type:"image/png"}),"ref.png");await submitImageTask(task,"/images/edits",form);
 expect(body?.get("async")).toBe("true");expect(body?.get("task_id")).toBe(task.id);expect(body?.get("image")).toBeInstanceOf(Blob);
});

test.each([
 ["能力检查", (signal: AbortSignal) => ensureImageTaskSupport(task.baseUrl, signal)],
 ["单次查询", (signal: AbortSignal) => readImageTask(task, signal)],
 ["持续等待", (signal: AbortSignal) => waitForImageTask(task, { signal, pollIntervalMs: 60_000 })],
] as const)("%s 中未完成的 GET 可立即中止，且不发送 cancel", async (_name, run) => {
 const controller = new AbortController();
 const reason = new DOMException("切页断开查询", "AbortError");
 const calls: string[] = [];
 let requestSignal: AbortSignal | undefined;
 globalThis.fetch = (async (url: any, init: any) => {
  calls.push(`${init?.method || "GET"} ${url}`);
  requestSignal = init.signal;
  return new Promise<Response>((_resolve, reject) => {
   init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
 }) as any;
 const waiting = run(controller.signal);
 const rejected = waiting.catch(error => error);
 expect(requestSignal?.aborted).toBe(false);
 controller.abort(reason);
 expect(await rejected).toBe(reason);
 expect(requestSignal?.aborted).toBe(true);
 expect(calls).toHaveLength(1);
 expect(calls[0].startsWith(`GET ${task.baseUrl}/v1/`)).toBe(true);
 expect(calls.some(call => call.includes("/cancel"))).toBe(false);
}, 1000);

test.each([
 ["能力检查", (signal: AbortSignal) => ensureImageTaskSupport(task.baseUrl, signal)],
 ["单次查询", (signal: AbortSignal) => readImageTask(task, signal)],
 ["持续等待", (signal: AbortSignal) => waitForImageTask(task, { signal })],
 ["任务提交", (signal: AbortSignal) => submitImageTask(task, "/images/generations", { prompt: "a" }, signal)],
] as const)("%s 已中止时不发起请求", async (_name, run) => {
 const controller = new AbortController();
 controller.abort();
 let calls = 0;
 globalThis.fetch = (async () => { calls++; return reply("queued"); }) as any;
 await expect(run(controller.signal)).rejects.toBe(controller.signal.reason);
 expect(calls).toBe(0);
});

test.each([
 ["stop", false], ["unmount", false], ["stop", true], ["unmount", true],
] as const)("%s 在轮询延迟中立即退出且 0 cancel（查询失败：%s）", async (action, failed) => {
 const controller = new AbortController();
 const reason = new DOMException(action, "AbortError");
 const calls: string[] = [];
 let abortTimer: ReturnType<typeof setTimeout> | undefined;
 globalThis.fetch = (async (url: any, init: any) => {
  calls.push(`${init?.method || "GET"} ${url}`);
  abortTimer = setTimeout(() => controller.abort(reason), 0);
  if (failed) throw new TypeError("查询连接中断");
  return reply("running");
 }) as any;
 const clearTimer = spyOn(globalThis, "clearTimeout");
 try {
  await expect(waitForImageTask(task, { signal: controller.signal, pollIntervalMs: 60_000 })).rejects.toBe(reason);
  expect(clearTimer).toHaveBeenCalledTimes(1);
  expect(calls).toEqual([`GET ${task.baseUrl}/v1/tasks/${task.id}`]);
 } finally {
  clearTimer.mockRestore();
  clearTimeout(abortTimer);
 }
}, 1000);

test("读取响应体时中止保持 AbortError，不误报网关能力不足", async () => {
 const controller = new AbortController();
 const reason = new DOMException("卸载中止响应读取", "AbortError");
 globalThis.fetch = (async () => ({
  ok: true,
  json: async () => { controller.abort(reason); throw reason; },
 })) as any;
 await expect(ensureImageTaskSupport(task.baseUrl, controller.signal)).rejects.toBe(reason);
});

test("进度回调中止后不交付完成产物、不自动取消", async () => {
 const controller = new AbortController();
 const calls: string[] = [];
 globalThis.fetch = (async (url: any, init: any) => {
  calls.push(`${init?.method || "GET"} ${url}`);
  return reply("completed", { result: { data: [{ url: "/files/a.png" }] } });
 }) as any;
 const reason = new DOMException("中止交付", "AbortError");
 const waiting = waitForImageTask(task, { signal: controller.signal, onProgress: () => controller.abort(reason) });
 await expect(waiting).rejects.toBe(reason);
 expect(calls).toEqual([`GET ${task.baseUrl}/v1/tasks/${task.id}`]);
});

test("等待超时保留原 ID 和 baseUrl，之后只 GET 恢复", async () => {
 const reference = Object.freeze({ ...task, baseUrl: `${task.baseUrl}/v1` });
 const calls: string[] = [];
 let complete = false;
 globalThis.fetch = (async (url: any, init: any) => {
  calls.push(`${init?.method || "GET"} ${url}`);
  return complete ? reply("completed", { result: { data: [{ url: "http://old-host/files/a.png?token=original" }] } }) : reply("running");
 }) as any;
 let now = 0;
 const clock = spyOn(Date, "now").mockImplementation(() => now);
 try {
  const error = await waitForImageTask(reference, { timeoutMs: 10, pollIntervalMs: 0, onProgress: () => { now = 11; } }).catch(error => error);
  expect(error).toBeInstanceOf(ImageTaskError);
  expect(error.message).toContain("已保留任务 ID");
  expect(error.terminal).toBe(false);
  expect(reference).toEqual({ id: task.id, baseUrl: `${task.baseUrl}/v1` });
 } finally { clock.mockRestore(); }
 complete = true;
 expect(await waitForImageTask(reference, { pollIntervalMs: 0 })).toEqual([
  { id: `${task.id}:0`, dataUrl: `${task.baseUrl}/files/a.png?token=original` },
 ]);
 expect(calls).toEqual(Array(2).fill(`GET ${task.baseUrl}/v1/tasks/${task.id}`));
});

test.each(["网络失败", "HTTP失败", "无效回包"])("显式 cancel %s 必须失败，不能假成功", async failure => {
 const calls: string[] = [];
 globalThis.fetch = (async (url: any, init: any) => {
  calls.push(`${init?.method || "GET"} ${url}`);
  if (failure === "网络失败") throw new TypeError("取消连接中断");
  if (failure === "HTTP失败") return Response.json({ error: { message: "取消失败" } }, { status: 500 });
  return Response.json({ ok: true });
 }) as any;
 await expect(cancelImageTask(task)).rejects.toThrow();
 expect(calls).toEqual([`POST ${task.baseUrl}/v1/tasks/${task.id}/cancel`]);
});

test("显式取消仅返回实际 cancelling 状态，不伪造 cancelled", async () => {
 globalThis.fetch = (async () => reply("cancelling")) as any;
 expect((await cancelImageTask(task)).status).toBe("cancelling");
});

test("旧调用方式不传 signal 仍支持能力检查与单次查询", async () => {
 globalThis.fetch = (async (url: any) => String(url).endsWith("/capabilities") ? Response.json({ async: true }) : reply("running")) as any;
 await expect(ensureImageTaskSupport(task.baseUrl)).resolves.toBeUndefined();
 expect((await readImageTask(task)).status).toBe("running");
});

test("提交后中止等待保留原任务，只能 GET 恢复且不 cancel 或重发 POST", async () => {
 const controller = new AbortController();
 const calls: string[] = [];
 globalThis.fetch = (async (url: any, init: any) => {
  calls.push(`${init?.method || "GET"} ${url}`);
  if (init?.method === "POST") {
   controller.abort();
   throw controller.signal.reason;
  }
  return reply("completed", { result: { data: [{ url: "/files/a.png" }] } });
 }) as any;
 await submitImageTask(task, "/images/generations", { prompt: "a" }, controller.signal);
 await expect(waitForImageTask(task, { signal: controller.signal })).rejects.toBe(controller.signal.reason);
 await waitForImageTask(task, { pollIntervalMs: 0 });
 expect(calls).toEqual([
  `POST ${task.baseUrl}/v1/images/generations`,
  `GET ${task.baseUrl}/v1/tasks/${task.id}`,
 ]);
});
