// node --experimental-strip-types --test translate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.GOOGLE_TRANSLATE_API_KEY = "test-only";
const {default: handler} = await import("./api/translate.ts");
const body = {q: "¿Cómo estás?", source: "auto", target: "en"};
const sent = [];
let status = 200;
globalThis.fetch = async (_, opts) => {
  sent.push(JSON.parse(opts.body));
  return Response.json({data:{translations:[{translatedText:"How are you?", detectedSourceLanguage:"es"}]}}, {status});
};
async function check(payload, expected, calls) {
  sent.length = 0;
  const response = await handler(new Request("https://example.invalid", {
    method:"POST",headers:{"x-cipher-device":"11111111-2222-3333-4444-555555555555"},
    body:JSON.stringify(payload)
  }));
  assert.equal(response.status, expected);
  assert.equal(sent.length,calls);
  return response.json();
}
test("incoming detection omits source, returns language, keeps target",async()=>{
  const result=await check(body,200,1);
  assert.deepEqual(sent[0],{q:body.q,target:"en",format:"text",model:"nmt"});
  assert.equal(result.detectedSourceLanguage,"es");
  assert.equal(result.unchanged,false);
  assert.equal((await check({...body,target:"es"},200,1)).unchanged,true);
});
test("explicit source, scripts and same language",async()=>{
  await check({...body,source:"es",target:"zh"},200,1);
  assert.equal(sent[0].source,"es");
  assert.equal(sent[0].target,"zh-CN");
  await check({...body,source:"zh",target:"zh-TW"},200,1);
  assert.equal(sent[0].source,"zh-CN");
  assert.equal((await check({...body,source:"en"},200,0)).unchanged,true);
});
test("reject invalid inputs before translation",async()=>{
  for(const p of [{q:" "},{q:3},{target:"auto"},{source:"abcd"},{source:null},{source:["es"]}])
    await check({...body,...p},400,0);
  await check(null,400,0);
});
test("never clip text or split emoji",async()=>{
  await check({...body,q:"😀".repeat(500)},200,1);
  assert.equal(sent[0].q,"😀".repeat(500));
  for(const q of ["a".repeat(999)+"😀","a".repeat(1000)+"LAST"])
    assert.equal((await check({...body,q},413,0)).error,"too-long");
});
test("provider unavailable, unsupported and busy are separate",async()=>{
  for(const [code,expected] of [[400,422],[429,503],[500,502]]){
    status=code;
    await check(body,expected,1);
  }
  status=200;
});
