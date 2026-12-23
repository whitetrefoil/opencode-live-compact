import { test } from "node:test"
import assert from "node:assert/strict"
import type { ModelRef, SessionMessageInfo } from "@opencode/client"
import { displayLines, sessionDisplay } from "../src/tui/display.ts"

const model: ModelRef = {providerID: "fixture", id: "model"}
const msg = (type: string, id: string, data: object = {}) => ({
  type, id, time: { created: 1 }, ...data
}) as SessionMessageInfo
const receipt = {version: 1, beforeTokens: 9000, afterTokens: 6000, items: {"node-tests": 1, typescript: 2}}
const cut = msg("compaction","cut", {status:"completed", model, metadata:{liveCompact:"replacement-v1", liveCompactReceipt:receipt}})
const measured = msg("assistant","use",{model,content:[], tokens:{input:10, output:40,reasoning:65,cache:{read:200,write:90}}})

test("usage switches from measured input including cache to a committed estimate and back after the next request", () => {
  const canonical = {...model,variant:"default"}
  assert.deepEqual(sessionDisplay([measured],canonical).usage,{tokens:300,estimated:false})
  assert.deepEqual(sessionDisplay([measured,cut,cut],canonical),{usage:{tokens:6000,estimated:true},lastCut:receipt})
  const view=sessionDisplay([cut,measured],model)
  assert.deepEqual(view.usage,{tokens:300,estimated:false})
  const wide = displayLines(view,10_000,90)
  assert.match(wide,/300 \/ 10K \(3%\)/)
  assert.match(wide,/~9K → ~6K · ~3K removed \(33%\) · 1 node-tests, 2 typescript/)
  assert.doesNotMatch(displayLines(view,undefined,32),/\n|%/)
})

test("native windows, provider/model switches, unknown receipts and no-ops do not show stale estimates", () => {
  const noop=msg("compaction","noop",{status:"completed",model,metadata:{liveCompact:"replacement-noop"}})
  assert.equal(sessionDisplay([measured,noop],model).usage?.tokens,300)
  const switched=msg("model-switched","switch",{model})
  assert.deepEqual(sessionDisplay([cut,switched],model),{})
  assert.deepEqual(sessionDisplay([cut],{...model,id:"other"}),{})
  for(const metadata of [{}, {liveCompact:"replacement-v1"}, {liveCompact:"replacement-v1",liveCompactReceipt:{...receipt,afterTokens:9001}}]) {
    const native=msg("compaction","boundary",{status:"completed",model,metadata})
    assert.deepEqual(sessionDisplay([measured,cut,native],model),{})
  }
})
const recall=(state:object)=>msg("assistant","ask",{model,content:[{type:"tool",id:"call",name:"live_compact_recall",state}]})
const completed=(payload:unknown)=>recall({status:"completed",content:[{type:"text",text:JSON.stringify(payload)}]})
test("recall status exposes only actual bounded page counts and known errors, never input or returned text", () => {
  const read=recall({status:"running",input:{reference:"private"}})
  assert.equal(sessionDisplay([read],model).recall,"Retrieving…")
  assert.equal(sessionDisplay([read,msg("idle","end",{outcome:"interrupted"})],model).recall,"Recall interrupted")
  const page=completed({status:"ok",text:"🔎é",nextOffset:2})
  assert.equal(sessionDisplay([page],model).recall,"Retrieved 2 characters · more available")
  assert.equal(sessionDisplay([completed({status:"invalid_range"})],model).recall,"Recall · invalid range")
  assert.equal(sessionDisplay([completed({status:"no_match",reference:"lc1_private",query:"secret"})],model).recall,"Recall · no match")
  assert.equal(sessionDisplay([completed({status:"invalid_query"})],model).recall,"Recall · invalid query")
  for(const reason of ["expired","missing","unreadable","storage-unavailable"]) {
    assert.equal(sessionDisplay([completed({status:"unavailable",reason})],model).recall,"Recall · "+reason)
  }
  assert.equal(sessionDisplay([completed({status:"unavailable",reason:"secret log text"})],model).recall,"Recall result unavailable")
  assert.deepEqual(sessionDisplay([],model),{})
})
const find=(state:object)=>msg("assistant","search",{model,content:[{type:"tool",id:"find",name:"live_compact_find",state}]})
const findCompleted=(payload:unknown)=>find({status:"completed",content:[{type:"text",text:JSON.stringify(payload)}]})
test("find 状态只展示计数与白名单错误，绝不泄露 query、callID 或 matches 内容", () => {
  const interrupted=msg("idle","end",{outcome:"interrupted"})
  const running=find({status:"running",input:{query:"secret query text",callID:"secret call id"}})
  assert.equal(sessionDisplay([running],model).find,"Searching…")
  assert.equal(sessionDisplay([find({status:"streaming"})],model).find,"Searching…")
  assert.equal(sessionDisplay([running,interrupted],model).find,"Search interrupted")
  const failed=find({status:"error",input:{query:"secret query text"}})
  assert.equal(sessionDisplay([failed],model).find,"Search did not complete")
  assert.equal(sessionDisplay([failed,interrupted],model).find,"Search interrupted")
  const matches=(count:number)=>Array.from({length:count},()=>({reference:"lc1_private",offset:0,text:"secret archived text"}))
  assert.equal(sessionDisplay([findCompleted({status:"ok",matches:matches(0),incomplete:false,nextCursor:null})],model).find,"Found 0 matches")
  assert.equal(sessionDisplay([findCompleted({status:"ok",matches:matches(1),incomplete:false,nextCursor:null})],model).find,"Found 1 matches")
  assert.equal(sessionDisplay([findCompleted({status:"ok",matches:matches(3),incomplete:true,nextCursor:"7"})],model).find,"Found 3 matches · more available")
  for(const [status,label] of [["invalid_input","Search · invalid input"],["invalid_query","Search · invalid query"],
    ["invalid_call_id","Search · invalid call ID"],["invalid_cursor","Search · invalid cursor"],
    ["invalid_limit","Search · invalid limit"],["storage-unavailable","Search · storage-unavailable"]] as const) {
    assert.equal(sessionDisplay([findCompleted({status})],model).find,label)
  }
  assert.equal(sessionDisplay([findCompleted({status:"secret query text"})],model).find,"Search result unavailable")
  assert.equal(sessionDisplay([findCompleted({status:"ok"})],model).find,"Search result unavailable")
  assert.equal(sessionDisplay([findCompleted([])],model).find,"Search result unavailable")
  assert.equal(sessionDisplay([find({status:"completed",content:[{type:"text",text:"{broken"}]})],model).find,"Search result unavailable")
  assert.equal(sessionDisplay([find({status:"completed",content:[{type:"text",text:JSON.stringify({status:"ok",matches:[],pad:"x".repeat(30_000)})}]})],model).find,"Search result unavailable")
  assert.equal(sessionDisplay([find({status:"completed",content:[{type:"text",text:"{}"},{type:"text",text:"{}"}]})],model).find,"Search result unavailable")
  assert.equal(sessionDisplay([find({status:"completed",content:[{type:"image"}]})],model).find,"Search result unavailable")
  const secretView=sessionDisplay([find({status:"completed",input:{query:"secret query text",callID:"secret call id"},
    content:[{type:"text",text:JSON.stringify({status:"ok",matches:matches(2),incomplete:true,nextCursor:"secret query text"})}]})],model)
  const secretLines=displayLines(secretView,undefined,32)+"\n"+displayLines(secretView,undefined,90)
  const runningLines=displayLines(sessionDisplay([running],model),undefined,32)
  for(const secret of ["secret query text","secret call id","secret archived text","lc1_private"]) {
    assert.ok(!secretView.find!.includes(secret))
    assert.ok(!secretLines.includes(secret))
    assert.ok(!runningLines.includes(secret))
  }
})
test("recall 与 find 标签在窄屏和宽屏下都正确拼接", () => {
  const both=msg("assistant","both",{model,content:[
    {type:"tool",id:"r",name:"live_compact_recall",state:{status:"completed",content:[{type:"text",text:JSON.stringify({status:"no_match",reference:"lc1_x",query:"secret"})}]}},
    {type:"tool",id:"f",name:"live_compact_find",state:{status:"completed",content:[{type:"text",text:JSON.stringify({status:"ok",matches:[{reference:"lc1_x",offset:0}],incomplete:false})}]}},
  ]})
  const view=sessionDisplay([both],model)
  assert.equal(view.recall,"Recall · no match")
  assert.equal(view.find,"Found 1 matches")
  const narrow=displayLines(view,undefined,32)
  assert.ok(!narrow.includes("\n"))
  assert.equal(narrow,"Recall · no match · Found 1 matches")
  assert.equal(displayLines(view,undefined,90),"Recall · no match\nFound 1 matches")
  const olderFind=findCompleted({status:"invalid_limit"})
  const newerRecall=completed({status:"invalid_range"})
  const ordered=sessionDisplay([olderFind,newerRecall],model)
  assert.equal(ordered.recall,"Recall · invalid range")
  assert.equal(ordered.find,"Search · invalid limit")
  assert.deepEqual(sessionDisplay([],model),{})
})
