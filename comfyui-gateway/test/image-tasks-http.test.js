import http from "node:http";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { before, after, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";
import { createTaskStore } from "../src/tasks.js";
process.env.DISABLE_NODE_BOOTSTRAP = "1";
let root, gateway, server, url;
let ready = true, fail = false, submissions = 0, cancels = 0;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn) { for(let i=0;i<400;i++){const v=await fn();if(v)return v;await pause(10);}throw Error("timeout"); }
before(async()=>{
 root=await fsp.mkdtemp(path.join(os.tmpdir(),"image-task-test-"));
 const workflowDir=path.join(root,"workflows");await fsp.mkdir(workflowDir);
 await fsp.writeFile(path.join(workflowDir,"registry.json"),JSON.stringify({version:1,workflows:[{id:"test-image",name:"Test",type:"image",file:"image.json",bindings:{}}]}));
 await fsp.writeFile(path.join(workflowDir,"image.json"),JSON.stringify({"1":{class_type:"TestImage",inputs:{}}}));
 gateway=await createGatewayApp({comfyUrl:"http://127.0.0.1:1",comfyDir:"",comfyFrontendDir:"",comfyWorkflowsDir:"",workflowDir,desktopDistribution:true,scanOnStart:false,watchWorkflows:false,updateEnabled:false,resourcesIndexUrl:"",resourcesIndexUrlBackup:"",dataDir:path.join(root,"data"),outputDir:path.join(root,"data","outputs"),requestTimeoutMs:5000,pollIntervalMs:5});
 Object.assign(gateway.comfy,{systemStats:async()=>({}),objectInfo:async()=>({TestImage:{input:{required:{}}}}),folderPaths:async()=>({}),uploadImage:async()=>({name:"input.png",type:"input"}),submit:async()=>({promptId:String(++submissions)}),history:async()=>!ready?null:fail?{status:{status_str:"error",messages:[["execution_error",{exception_message:"fixture failed"}]]}}:{status:{completed:true},outputs:{"1":{images:[{filename:"test.png",type:"output"}]}}},view:async()=>({buffer:Buffer.from("image-test"),contentType:"image/png"}),cancel:async()=>{cancels++;}});
 await gateway.setup.scan();server=gateway.app.listen(0,"127.0.0.1");await once(server,"listening");url=`http://127.0.0.1:${server.address().port}`;
});
after(async()=>{ready=true;if(gateway)await stopGateway(gateway);if(server)await new Promise(r=>server.close(r));if(root)await fsp.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
const get=async(id)=>await(await fetch(`${url}/v1/tasks/${id}`)).json();
const post=async(id,extra={})=>fetch(`${url}/v1/images/generations`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({async:true,task_id:id,model:"test-image",prompt:"fixture",...extra})});
const terminal=(id)=>until(async()=>{const t=await get(id);return ["completed","cancelled","failed"].includes(t.status)&&t;});
test("能力声明、同ID去重、刷新只查询且持久化多图URL",async()=>{
 assert.equal((await(await fetch(`${url}/v1/images/tasks/capabilities`)).json()).async,true);
 ready=false;const before=submissions;const id="image_refresh";
 const replies=await Promise.all([post(id,{n:2}),post(id,{n:2})]);assert.ok(replies.every(r=>r.status===202));
 await until(()=>submissions>before);assert.equal((await get(id)).object,"image");assert.equal(submissions,before+1);
 ready=true;const t=await terminal(id);assert.equal(t.status,"completed",JSON.stringify(t));assert.equal(t.result.data.length,2);assert.equal(submissions,before+2);
 const repeated=await post(id);assert.equal(repeated.status,202);assert.equal(submissions,before+2);
 for(const image of t.result.data){assert.equal((await fetch(`${url}${new URL(image.url).pathname}`)).status,200);assert.equal(image.b64_json,undefined);}
 await gateway.tasks.persistNow();const loaded=createTaskStore({dataDir:path.join(root,"data")});await loaded.load();assert.equal(loaded.get(id).status,"completed");assert.match(loaded.get(id).result.data[0].url,/^\/files\//);
});
test("图生图异步、同步旧协议均保留",async()=>{
 const form=new FormData();form.set("async","true");form.set("task_id","image_edit");form.set("model","test-image");form.set("image",new Blob(["test"],{type:"image/png"}),"in.png");
 assert.equal((await fetch(`${url}/v1/images/edits`,{method:"POST",body:form})).status,202);assert.equal((await terminal("image_edit")).status,"completed");
 const sync=await post(undefined,{async:false});assert.equal(sync.status,200);assert.ok((await sync.json()).data[0].b64_json);
});
test("取消只发一次定向取消，任务失败保留原始错误",async()=>{
 ready=false;const before=submissions,cancelBefore=cancels;await post("image_cancel");await until(()=>submissions>before);
 await fetch(`${url}/v1/tasks/image_cancel/cancel`,{method:"POST"});assert.equal((await terminal("image_cancel")).status,"cancelled");assert.equal(cancels,cancelBefore+1);
 ready=true;fail=true;await post("image_failed");assert.equal((await terminal("image_failed")).status,"failed");fail=false;
});
test("提交回包前断开连接，后台继续完成且刷新不采样",async()=>{
 ready=false;const before=submissions,cancelBefore=cancels;const id="image_disconnect";
 const original=gateway.tasks.persistNow;let release;const gate=new Promise(r=>{release=r;});
 gateway.tasks.persistNow=async()=>{await original();await gate;};
 const body=JSON.stringify({async:true,task_id:id,model:"test-image",prompt:"disconnect"});
 const req=http.request(`${url}/v1/images/generations`,{method:"POST",headers:{"content-type":"application/json","content-length":Buffer.byteLength(body)}});req.on("error",()=>{});req.end(body);
 try {await until(()=>submissions>before);req.destroy();await pause(10);} finally {gateway.tasks.persistNow=original;release();}
 assert.equal((await get(id)).status,"running");assert.equal(cancels,cancelBefore);ready=true;assert.equal((await terminal(id)).status,"completed");assert.equal(submissions,before+1);
});

test("无效任务ID不入队",async()=>{const before=submissions;assert.equal((await post("invalid")).status,400);assert.equal(submissions,before);});
