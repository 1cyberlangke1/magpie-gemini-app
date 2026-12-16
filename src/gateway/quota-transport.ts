// Read-only Google quota RPC; no generation, quota reset, retry, redirects or model switching.
import {GrpcMessageReader,frameGrpcMessage} from "../../native-wire/robin-current.ts";
import {connectHttp2,resolveOutboundUserAgent} from "./outbound-proxy.ts";
import type http2 from "node:http2";
import { bestEffort } from '../best-effort.ts';
export const QUOTA_ORIGIN = "https://robinfrontend-pa.googleapis.com";
export const QUOTA_RPC = "/assistant.mobile.robin.RobinService/GetUsageInfo";
/** 输入：错误码与状态；输出：带 quotaEvidence 槽位的错误；行为：证据在结算时回填。 */
export interface QuotaFailure extends Error {
  code: string;
  status: number;
  quotaEvidence?: { httpStatus: number | null; grpcStatus: number | null };
}
export interface QuotaUsageResult {
  payload: Buffer;
  observedAt: string;
  httpStatus: number | null;
  grpcStatus: number | null;
}
export interface FetchGoogleUsageInfoOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}
const failure=(code: string,status: number=502): QuotaFailure=>Object.assign(new Error(code),{code,status});
export async function fetchGoogleUsageInfo(accessToken: string,{signal,timeoutMs=10000,connect=connectHttp2}: FetchGoogleUsageInfoOptions={}): Promise<QuotaUsageResult> {
  if(typeof accessToken!=="string"||!accessToken||accessToken.length>65536||/\s/.test(accessToken))throw failure("QUOTA_CREDENTIAL_REQUIRED",401);
  if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>15000)throw failure("INVALID_QUOTA_TIMEOUT",400);
  if(signal?.aborted)throw failure("QUOTA_CANCELLED",499);
  return new Promise((resolve,reject)=>{
    let client: http2.ClientHttp2Session|undefined,request: http2.ClientHttp2Stream|undefined,settled=false,httpStatus: number|null=null,grpcStatus: number|null=null,received=0;
    const payloads: Buffer[]=[],reader=new GrpcMessageReader({maxBytes:512*1024});
    const finish=(error: QuotaFailure|null,result?: QuotaUsageResult)=>{
      if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);
      bestEffort(()=>{request?.close();});
      bestEffort(()=>{client?.destroy();});
      if(error){error.quotaEvidence={httpStatus,grpcStatus};reject(error);}else resolve(result as QuotaUsageResult);
    };
    const abort=():void=>{finish(failure("QUOTA_CANCELLED",499));};
    const reset=():boolean=>{const rstCode=request?.rstCode;if(Number.isInteger(rstCode)&&typeof rstCode==="number"&&rstCode>0){finish(failure("QUOTA_STREAM_RESET"));return true;}return false;};
    const status=(headers: Record<string,string|string[]|undefined>):void=>{
      if(headers[":status"]!==undefined){
        httpStatus=Number(headers[":status"]);
        if(httpStatus===429){finish(failure("QUOTA_RATE_LIMITED",429));return;}
        if(httpStatus===401||httpStatus===403){finish(failure("QUOTA_AUTH_REJECTED",httpStatus));return;}
        if(httpStatus!==200){finish(failure("QUOTA_HTTP_REJECTED"));return;}
      }
      if(headers["grpc-status"]!==undefined){
        const raw=String(headers["grpc-status"]);
        if(!/^\d{1,2}$/.test(raw)||Number(raw)>16){finish(failure("QUOTA_INVALID_STATUS"));return;}
        grpcStatus=Number(raw);
        if(grpcStatus===8){finish(failure("QUOTA_RATE_LIMITED",429));return;}
        if([7,16].includes(grpcStatus)){finish(failure("QUOTA_AUTH_REJECTED",403));return;}
        if(grpcStatus!==0){finish(failure(grpcStatus===9?"QUOTA_PRECONDITION_REQUIRED":"QUOTA_UPSTREAM_REJECTED"));return;}
      }
    };
    signal?.addEventListener("abort",abort,{once:true});
    const timer=setTimeout(()=>{finish(failure("QUOTA_TIMEOUT",504));},timeoutMs);
    try{
      client=connect(QUOTA_ORIGIN);client.on("error",()=>{finish(failure("QUOTA_CONNECTION_FAILED"));});
      request=client.request({":method":"POST",":path":QUOTA_RPC,authorization:"Bearer "+accessToken,"content-type":"application/grpc",te:"trailers","grpc-timeout":`${String(timeoutMs)}m`,"user-agent":resolveOutboundUserAgent()});
      request.on("response",status);request.on("trailers",status);
      request.on("data",chunk=>{if(settled)return;received+=chunk.length;if(received>1024*1024){finish(failure("QUOTA_RESPONSE_TOO_LARGE"));return;}try{payloads.push(...reader.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)));if(payloads.length>1)finish(failure("QUOTA_INVALID_RESPONSE"));}catch{finish(failure("QUOTA_INVALID_RESPONSE"));}});
      request.on("error",()=>{if(!settled&&!reset())finish(failure("QUOTA_STREAM_FAILED"));});
      request.on("close",()=>{if(!settled&&!reset())finish(failure("QUOTA_STREAM_CLOSED_EARLY"));});
      request.on("end",()=>{if(settled||reset())return;try{reader.finish();if(httpStatus!==200||grpcStatus!==0||payloads.length!==1){finish(failure("QUOTA_INCOMPLETE_RESPONSE"));return;}finish(null,{payload:payloads[0] as Buffer,observedAt:new Date().toISOString(),httpStatus,grpcStatus});}catch{finish(failure("QUOTA_INVALID_RESPONSE"));}});
      request.end(frameGrpcMessage(Buffer.alloc(0)));
    }catch{finish(failure("QUOTA_CONNECTION_FAILED"));}
  });
}
