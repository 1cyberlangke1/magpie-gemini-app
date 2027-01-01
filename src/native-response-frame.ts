import { parse, findUniqueField } from '../native-wire/protobuf.ts';
import type { ProtoField } from '../native-wire/protobuf.ts';
import { decodeClientGenerateResponseFields, decodeContinuationResponse, inspectNativeToolReports, MAX_NATIVE_TOOL_STATUS_REPORTS } from '../native-wire/robin-current.ts';
import type { DecodedClientGenerateResponse } from '../native-wire/robin-current.ts';
import { inspectNativeOutput } from './gateway/output-recovery.ts';
import type { NativeOutputInspection } from './gateway/output-recovery.ts';
import { decodePassiveQuota } from './gateway/quota.ts';
import type { PassiveQuotaObservation } from './gateway/quota.ts';
import { protocolError } from './tool-protocol.ts';
import { NATIVE_RESPONSE_LIMITS as RESPONSE_LIMITS, MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH } from './gateway/native-response-limits.ts';

const fail = (code: string, status: number = 502): never => { throw protocolError(code, status); };
const utf8 = new TextDecoder('utf-8', { fatal: true });
const safeParse = (bytes: Buffer): ProtoField[] => { try { return parse(bytes); } catch { return fail('INVALID_NATIVE_RESPONSE'); } };
const safeUtf8 = (bytes: Buffer): string => { try { return utf8.decode(bytes); } catch { return fail('INVALID_NATIVE_RESPONSE'); } };

const one = (fields: readonly ProtoField[], number: number): ProtoField | undefined =>
  findUniqueField(fields, number, () => fail('INVALID_NATIVE_RESPONSE'));
export function extractContinuationHandle(bytes: unknown): { conversationId: string; bytes: Buffer } | null {
  if (!Buffer.isBuffer(bytes) || bytes.length > RESPONSE_LIMITS.frameBytes) return null;
  let outer: ProtoField[];
  try { outer = parse(bytes); } catch { return null; }
  const ext = outer.find((field: ProtoField) => field.number === 1014 && field.wire === 2);
  if (!ext) return null;
  let decoded: ReturnType<typeof decodeContinuationResponse>;
  try { decoded = decodeContinuationResponse(ext.payload); } catch { return null; }
  if (!decoded || !decoded.conversationId || !Buffer.isBuffer(decoded.bytes)) return null;
  if (decoded.conversationId.length > MAX_CONVERSATION_ID_LENGTH || decoded.bytes.length === 0 || decoded.bytes.length > MAX_CONTINUATION_BYTES) {
    return null;
  }
  return { conversationId: decoded.conversationId, bytes: decoded.bytes };
}
export interface NativeFrameInfo extends DecodedClientGenerateResponse {
  text: string | null;
  responseId: string | null;
  thoughtText?: string | undefined;
  thoughtSummary?: string | undefined;
  thoughtWrapped?: boolean | undefined;
  outputShape: NativeOutputInspection;
  quotaObservation: PassiveQuotaObservation | null;
  toolStatusCount?: number | undefined;
  implicitGoogleReports?: number | undefined;
}
export function frameInfo(
  bytes: unknown,
  {
    includeThoughts = false,
    preferWrappedThought = false,
    nativeToolTurn = false,
    allowDataAnalysis = false,
    toolStatusRemaining = MAX_NATIVE_TOOL_STATUS_REPORTS,
  }: {
    includeThoughts?: boolean | undefined;
    preferWrappedThought?: boolean | undefined;
    nativeToolTurn?: boolean | undefined;
    allowDataAnalysis?: boolean | undefined;
    toolStatusRemaining?: number | undefined;
  } = {},
): NativeFrameInfo | null {
  if (!Buffer.isBuffer(bytes) || bytes.length > RESPONSE_LIMITS.frameBytes) fail('INVALID_NATIVE_RESPONSE');
  const wrapper = one(safeParse(bytes as Buffer), 1003);
  if (!wrapper) return null; // Opaque continuation handles deliberately ignored.
  if (wrapper.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
  const client = one(safeParse(wrapper.payload), 1);
  if (!client) return null;
  if (client.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
  const fields = safeParse(client.payload);
  // Ambiguous evidence must not be resolved by a decoder's first/last field rule.
  // Fields 9/11/30/31/41/42 uniqueness and UTF-8 are enforced by decodeClientGenerateResponseFields.
  let model: ProtoField | undefined;
  let flag9: ProtoField | undefined;
  let flag11: ProtoField | undefined;
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry === undefined) continue;
    if (entry.number === 1) {
      if (model !== undefined) fail('INVALID_NATIVE_RESPONSE');
      model = entry;
    } else if (entry.number === 9) {
      flag9 = entry;
    } else if (entry.number === 11) {
      flag11 = entry;
    } else if (entry.number === 30) {
      if (entry.wire !== 2 || entry.payload.length > 4096) fail('INVALID_NATIVE_RESPONSE');
    }
  }
  let info!: NativeFrameInfo;
  try {
    info = decodeClientGenerateResponseFields(fields, { includeModels: false }) as NativeFrameInfo;
  } catch {
    fail('INVALID_NATIVE_RESPONSE');
  }
  if (info.hasToolOperations) {
    const err = protocolError('UNSUPPORTED_NATIVE_TOOL_EVENT', 502) as Error & { nativeToolTurn?: boolean };
    if (nativeToolTurn) err.nativeToolTurn = true;
    throw err;
  }
  // Search/YouTube inspect typed reports in their buffered wrapper. Ordinary turns
  // still request disableNativeTools (field 15=1) and isPersonalContextDisabled
  // (field 39=1), but tolerate typed `google` grounding reports with no observed
  // mutation or field-7 tool operations while rejecting all other native tools.
  let toolStatusCount = 0;
  let implicitGoogleReports = 0;
  if (!nativeToolTurn && fields.some(f => f.number === 6 || f.number === 8)) {
    let reports: ReturnType<typeof inspectNativeToolReports>;
    try { reports = inspectNativeToolReports(fields, 'google', toolStatusRemaining, { allowDataAnalysis }); }
    catch (reportErr) {
      const err = protocolError('UNSUPPORTED_NATIVE_TOOL_REPORT', 502) as Error & { nativeToolReportReason?: string };
      const errCode = reportErr && typeof reportErr === 'object' ? (reportErr as { code?: unknown }).code : undefined;
      err.nativeToolReportReason = errCode === 'NATIVE_TOOL_STATUS_LIMIT' ? 'report_limit' : 'invalid_report';
      throw err;
    }
    if (reports.unexpected > 0) {
      const err = protocolError('UNSUPPORTED_NATIVE_TOOL_REPORT', 502) as Error & { nativeToolReportReason?: string };
      err.nativeToolReportReason = reports.unexpectedToolInvocations > 0 ? 'unexpected_tool' : 'unverified_report';
      throw err;
    }
    toolStatusCount = reports.count;
    implicitGoogleReports = reports.events.filter((e) => e.toolId === 'google').length;
    if (includeThoughts && reports.thoughtSummaries && reports.thoughtSummaries.length > 0) {
      info.thoughtSummary = reports.thoughtSummaries[0];
    }
  }
  info.toolStatusCount = toolStatusCount;
  info.implicitGoogleReports = implicitGoogleReports;
  if (flag9 && (flag9.payload.length !== 1 || (flag9.payload[0] ?? 0) > 1)) fail('INVALID_NATIVE_RESPONSE');
  if (flag11 && (flag11.payload.length !== 1 || (flag11.payload[0] ?? 0) > 1)) fail('INVALID_NATIVE_RESPONSE');
  info.text = null;
  info.responseId = null;
  let modelFields: ProtoField[] | null = null;
  if (model) {
    if (model.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
    modelFields = safeParse(model.payload);
    const responseId = one(modelFields, 1);
    if (responseId) {
      if (responseId.wire !== 2 || responseId.payload.length > 4096) fail('INVALID_NATIVE_RESPONSE');
      info.responseId = safeUtf8(responseId.payload);
    }
    const display = one(modelFields, 2);
    if (display) {
      if (display.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
      const text = one(safeParse(display.payload), 1);
      if (text) {
        if (text.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
        info.text = safeUtf8(text.payload);
      }
    }
    info.models = [{ responseId: info.responseId, text: info.text }];
  }
  const thoughtState: { text: string | null; wrapped: boolean } = { text: null, wrapped: false };
  info.outputShape = inspectNativeOutput(
    fields,
    modelFields,
    includeThoughts
      ? {
          includeThoughts: true,
          preferWrappedThought,
          onThoughtText: (value: string, meta: { wrapped: boolean }) => {
            thoughtState.text = value;
            if (meta.wrapped) thoughtState.wrapped = true;
          },
        }
      : undefined,
  );
  if (thoughtState.text !== null) {
    info.thoughtText = thoughtState.text;
    if (thoughtState.wrapped) info.thoughtWrapped = true;
  }
  info.quotaObservation = decodePassiveQuota(client.payload, undefined, fields);
  return info;
}
