// Fresh scoped tests: real gateway/provider/splitter with synthetic native frames.
// No historical tests, real credentials, upstream network, or caller tool execution.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { StateStore, defaults } from '../src/gateway/state.ts';
import { createGateway } from '../src/gateway/app.ts';
import { NativeDirectProvider } from '../src/native-provider.ts';
import { createResponseDelivery as createResponseDeliverySource, type DeliveryMeta } from '../src/gateway/response-delivery.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { asParam } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, parseJson, runAsync, textValue } from './strict-helpers.ts';
const scratch = process.env.PI_SCRATCH_DIR; assert.ok(scratch && path.isAbsolute(scratch));
const directory = fs.mkdtempSync(path.join(scratch, 'nonmonotonic-boundary-'));
const state = asParam<StateStore>(Object.create(StateStore.prototype));
Object.assign(state, { directory, runtimeAdminRequired: false, runtimeAdmin: null, save() {},
  data: { version: 1, admin: null, settings: { ...defaults, host: '127.0.0.1', port: 0 }, accounts: [], keys: [], profile: {} } });
const key = state.createKey('synthetic snapshot boundary');
const accounts = { list: () => [{ id: 'synthetic', enabled: true, status: 'ready', authenticationStatus: 'signed_in' }], getValidAccessToken: () => runAsync(() => 'synthetic-only'), recordProviderSuccess() {}, recordUpstreamError() {}, close() {} };
const str = (n: number, s: string) => m(n, Buffer.from(s));
// Input: one synthetic snapshot. Output: encoded native frame bytes.
interface SnapshotInput { text: string; id?: string | null; complete?: boolean }
const frame = ({ text, id = 'same-id', complete = false }: SnapshotInput) => m(1003, m(1, Buffer.concat([
  m(1, Buffer.concat([...(id == null ? [] : [str(1, id)]), m(2, str(1, text))])), v(9, complete ? 1 : 0), str(30, 'Used 4 Neon High model'), v(41, 3), v(42, 2) ])));
const tools = [{ type: 'function', function: { name: 'probe', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } } }];
const tool = (value: string) => '```tool_call\n' + JSON.stringify({ name: 'probe', arguments: { value } }) + '\n```\n';
const short = 'OLD_DRAFT', revised = 'NEW_FINAL', oldLong = 'O'.repeat(2048), newLong = 'N'.repeat(2600);
interface BoundaryCase {
  name: string; snapshots: SnapshotInput[]; text: string; revisions?: number; error?: string;
  site?: string; streamingError?: string; streamText?: string; tools?: boolean;
  callValue?: string; streamCallValue?: string;
}
const cases: BoundaryCase[] = [
  { name: 'held_rewrite', snapshots: [{ text: short }, { text: revised, complete: true }], text: revised, revisions: 1 },
  { name: 'held_to_long', snapshots: [{ text: short }, { text: newLong, complete: true }], text: newLong, revisions: 1 },
  { name: 'exact_2047', snapshots: [{ text: 'a'.repeat(2047) }, { text: revised, complete: true }], text: revised, revisions: 1 },
  { name: 'utf8_2046', snapshots: [{ text: '中'.repeat(682) }, { text: revised, complete: true }], text: revised, revisions: 1 },
  { name: 'several_revisions', snapshots: [{ text: 'draft1' }, { text: 'draft2' }, { text: revised, complete: true }], text: revised, revisions: 2 },
  { name: 'shrink_then_append', snapshots: [{ text: 'old longish draft' }, { text: 'new' }, { text: 'new answer', complete: true }], text: 'new answer', revisions: 1 },
  { name: 'empty_replacement_then_new', snapshots: [{ text: short }, { text: '' }, { text: revised, complete: true }], text: revised, revisions: 1 },
  { name: 'tool_prefix_removed', snapshots: [{ text: 'old text\n```tool_call\n{"name":"probe",' }, { text: revised, complete: true }], text: revised, revisions: 1 },
  { name: 'prior_complete_invalidated', snapshots: [{ text: short, complete: true }, { text: revised }], text: revised, error: 'INCOMPLETE_NATIVE_RESPONSE' },
  { name: 'anonymous_revision', snapshots: [{ text: short, id: null }, { text: revised, id: null, complete: true }], text: short, error: 'NON_MONOTONIC_NATIVE_RESPONSE', site: 'snapshot_identity' },
  { name: 'new_identity_cannot_authorize_old', snapshots: [{ text: short, id: null }, { text: revised, complete: true }], text: short, error: 'NON_MONOTONIC_NATIVE_RESPONSE', site: 'snapshot_identity' },
  { name: 'changed_identity', snapshots: [{ text: short }, { text: revised, id: 'other-id', complete: true }], text: short, error: 'INVALID_NATIVE_RESPONSE' },
  { name: 'missing_identity', snapshots: [{ text: short }, { text: revised, id: null, complete: true }], text: short, error: 'INVALID_NATIVE_RESPONSE' },
  { name: 'anonymous_append', snapshots: [{ text: 'old', id: null }, { text: 'old new', id: null, complete: true }], text: 'old new', revisions: 0 },
  { name: 'published_2048', snapshots: [{ text: oldLong }, { text: newLong, complete: true }], text: newLong, revisions: 1, streamingError: 'NON_MONOTONIC_NATIVE_RESPONSE', streamText: oldLong, site: 'snapshot_stream' },
  { name: 'utf8_published_2049', snapshots: [{ text: '中'.repeat(683) }, { text: revised, complete: true }], text: revised, revisions: 1, streamingError: 'NON_MONOTONIC_NATIVE_RESPONSE', streamText: '中'.repeat(683), site: 'snapshot_stream' },
  { name: 'validated_call_replaced', tools: true, snapshots: [{ text: tool('old') }, { text: tool('new'), complete: true }], text: '\n', revisions: 1, callValue: 'new', streamCallValue: 'new' },
];
let current: BoundaryCase = must(cases[0]), attempts = 0, passed = 0;
const openTurn = () => { attempts++; return { cancel() {}, events: { [Symbol.asyncIterator]() { return asyncFromSync((function* () {
  yield { type: 'headers', httpStatus: 200 };
  for (const s of current.snapshots) yield { type: 'frame', bytes: frame(s) };
  yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
})()); } } }; };
const app = createGateway(asParam<Parameters<typeof createGateway>[0]>({ store: state, accounts, openTurn, allowFailover: false, allowQuotaFailover: false, allowEmptyResponseFailover: false, allowAutomaticRecovery: false }));
// Input: raw HTTP/SSE body plus route/stream flags. Output: extracted text, calls, incomplete flag and error code.
interface ParsedCall { function?: { arguments?: string }; arguments?: string; type?: string; [key: string]: unknown }
interface ParsedChoice { delta?: { content?: string; tool_calls?: ParsedCall[] }; message?: { content?: string; tool_calls?: ParsedCall[] } }
interface ParsedOutputPart { type?: string; text?: string; content?: ParsedOutputPart[]; [key: string]: unknown }
interface ParsedBody { choices?: ParsedChoice[]; output?: ParsedOutputPart[]; status?: string; error?: { code?: string }; [key: string]: unknown }
interface ParsedEvent {
  type?: string; choices?: ParsedChoice[]; delta?: string; item?: ParsedCall; incomplete?: boolean;
  error?: { code?: string }; incomplete_details?: { code?: string };
  response?: { error?: { code?: string }; incomplete_details?: { code?: string } };
  [key: string]: unknown;
}
interface ParsedOutput { text: string | undefined; calls: ParsedCall[]; incomplete: boolean; code: string | undefined; events: ParsedEvent[] }
function parsed(raw: string, route: string, stream: boolean): ParsedOutput {
  if (!stream) { const b = JSON.parse(raw) as ParsedBody; return { text: route === 'chat' ? b.choices?.[0]?.message?.content : (b.output ?? []).filter(i => i.type === 'message').flatMap(i => i.content ?? []).map(i => i.text).join(''),
    calls: route === 'chat' ? b.choices?.[0]?.message?.tool_calls ?? [] : (b.output ?? []).filter(i => i.type === 'function_call'), incomplete: b.status === 'incomplete', code: b.error?.code, events: [] }; }
  const events = raw.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)) as ParsedEvent);
  return { events, text: route === 'chat' ? events.flatMap(e => e.choices ?? []).map(c => c.delta?.content ?? '').join('') : events.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join(''),
    calls: route === 'chat' ? events.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []) : events.filter(e => e.type === 'response.output_item.added' && e.item?.type === 'function_call').map(e => must(e.item)),
    incomplete: events.some(e => e.incomplete || e.type === 'response.incomplete'), code: events.find(e => e.error)?.error?.code ?? events.find(e => e.incomplete_details)?.incomplete_details?.code ?? events.at(-1)?.response?.error?.code ?? events.at(-1)?.response?.incomplete_details?.code };
}
class Sink extends EventEmitter {
  chunks: string[]=[]; destroyed=false; writableEnded=false; headersSent=false;
  writeHead() { this.headersSent=true; }
  write(s: unknown) { this.chunks.push(String(s)); return true; }
  end(s?: unknown) { if(s)this.write(s);this.writableEnded=true; }
  text() { return this.chunks.join(''); }
}
type DeliveryOptions = { route?: string; stream?: boolean; model?: string; [key: string]: unknown };
// Wrapper: source delivery options omit runtime-supported `model`; cast once at this boundary.
function createResponseDelivery(sink: Sink, options: DeliveryOptions): ReturnType<typeof createResponseDeliverySource> {
  return createResponseDeliverySource(asParam<Parameters<typeof createResponseDeliverySource>[0]>(sink),
    asParam<Parameters<typeof createResponseDeliverySource>[1]>(options));
}
// Input: unknown thrown value. Output: fault fields asserted by rejection validators.
const faultInfo = (e: unknown) => e as { code?: string; nativeEvidence?: { nonMonotonicSite?: string; publishedBytes?: number }; partialResult?: { content?: string } };
const timer=setTimeout(()=>{console.error('BOUNDARY_PROBE_TIMEOUT');process.exit(2);},30000);
try {
  const base=await app.listen({host:'127.0.0.1',port:0});
  for(const spec of cases) for(const route of ['chat','responses']) for(const stream of [false,true]) {
    current=spec;const before=attempts;
    const body={model:'gemini-argon',stream,...(route==='chat'?{messages:[{role:'user',content:'synthetic revision boundary'}],...(spec.tools?{tools}:{})}:{input:'synthetic revision boundary',...(spec.tools?{tools:tools.map(t=>({type:'function',...t.function}))}:{})})};
    const res=await fetch(base+'/v1/'+(route==='chat'?'chat/completions':'responses'),{method:'POST',headers:{Authorization:'Bearer '+key.key,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)});
    const out=parsed(await res.text(),route,stream),expectedError=stream&&spec.streamingError||spec.error;
    assert.equal(res.status,200,spec.name);assert.equal(attempts-before,1,'same attempt, no retry or splicing');
    assert.equal(out.text,stream&&spec.streamText!==undefined?spec.streamText:spec.text,`${spec.name}/${route}/${textValue(stream)}`);
    assert.equal(out.incomplete,!!expectedError,spec.name);assert.equal(out.code??null,expectedError??null,spec.name);
    if(!expectedError)assert.equal(must(app.overview().requests[0]).nativeResponseRevisions,spec.name==='anonymous_append'?undefined:spec.revisions);
    if(expectedError&&spec.site){const e=must(app.overview().requests[0]).nativeEvidence as { nonMonotonicSite?: string; publishedBytes?: number };assert.equal(e.nonMonotonicSite,spec.site);assert.equal(e.publishedBytes,stream&&spec.streamingError?Buffer.byteLength(must(spec.streamText)):0);}
    if(spec.tools){assert.equal(out.calls.length,1);const args=route==='chat'?must(must(out.calls[0]).function).arguments:stream?out.events.filter(e=>e.type==='response.function_call_arguments.delta').map(e=>e.delta).join(''):must(out.calls[0]).arguments;assert.equal(parseJson<{ value?: unknown }>(must(args)).value, stream ? spec.streamCallValue : spec.callValue);}
    passed++;
  }
  // Sink reset: atomic, only explicitly same identity, and no committed output.
  for(const route of ['chat','responses']) {
    const sink=new Sink(),d=createResponseDelivery(sink,{route,stream:true,model:'gemini-argon'});
    await d.accept({content:short});assert.deepEqual(d.outputCommitState(),{publishedBytes:0,toolCallCount:0});
    await assert.rejects(d.accept({reset:true}),e=>faultInfo(e).nativeEvidence?.nonMonotonicSite==='delivery_reset');
    await d.accept({reset:true,sameResponseIdentity:true});assert.equal(d.hasContent,false);
    await d.accept({content:newLong});
    await assert.rejects(d.accept({reset:true,sameResponseIdentity:true}),e=>faultInfo(e).nativeEvidence?.publishedBytes===2600);
    assert.equal(d.publishedBytes,2600);passed++;
    // Final reconciliation can replace held text only with matching verified identity.
    for(const verified of [false,true]) {
      const s=new Sink(),delivery=createResponseDelivery(s,{route,stream:true,model:'gemini-argon'}),identity=asParam<DeliveryMeta>({id:'chatcmpl-fixed',model:'gemini-argon'});
      await delivery.accept({content:short,response:identity});const result={...identity,content:revised,calls:[],nativeEvidence:{nativeResponseIdentityVerified:verified}};
      if(verified){await delivery.complete(result);assert.equal(parsed(s.text(),route,true).text,revised);}else await assert.rejects(delivery.complete(result),e=>faultInfo(e).nativeEvidence?.nonMonotonicSite==='delivery_final');
      passed++;
    }
  }
  // Refused reset must not clear the provider's previous partial before the sink accepts.
  current=must(cases[0]);const provider=asParam<{ runTurn: (account: string, body: unknown, onDelta: (event: { reset?: boolean }) => void, options: Record<string, unknown>) => Promise<unknown> }>(new NativeDirectProvider(asParam<ConstructorParameters<typeof NativeDirectProvider>[0]>(accounts),asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({openTurn})));
  await assert.rejects(provider.runTurn('synthetic',{model:'gemini-argon',messages:[{role:'user',content:'test'}]},event=>{if(event.reset)throw Object.assign(Error('synthetic sink rejection'),{code:'NATIVE_STREAM_FAILED'});},{incrementalOutput:true,outputMode:'stream',getOutputCommitState:()=>({publishedBytes:0,toolCallCount:0})}),e=>faultInfo(e).partialResult?.content===short);passed++;
  // Unknown commit feedback must remain conservative, never authorize stream rewrites.
  for(const callback of [undefined,()=>({publishedBytes:-1,toolCallCount:0}),()=>{throw Error('unavailable');}]) {
    current=must(cases[0]);await assert.rejects(provider.runTurn('synthetic',{model:'gemini-argon',messages:[{role:'user',content:'test'}]},()=>{}, {incrementalOutput:true,outputMode:'stream',...(callback?{getOutputCommitState:callback}:{})}),e=>faultInfo(e).code==='NON_MONOTONIC_NATIVE_RESPONSE'&&faultInfo(e).nativeEvidence?.nonMonotonicSite==='snapshot_stream');passed++;
  }
  console.log(JSON.stringify({passed:true,cases:passed,realUpstreamRequests:0,callerToolExecutions:0,oneAttemptPerHttp:true,identityAndCommittedOutputGuardsPreserved:true}));
} finally {clearTimeout(timer);app.server.closeAllConnections();await app.close();fs.rmSync(directory,{recursive:true,force:true});}
