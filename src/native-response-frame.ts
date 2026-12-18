import { parse, findUniqueField } from '../native-wire/protobuf.ts';
import type { ProtoField } from '../native-wire/protobuf.ts';
import { decodeClientGenerateResponseFields, decodeContinuationResponse } from '../native-wire/robin-current.ts';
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

const UNIQUE_FRAME_FIELDS = new Set([1, 9, 11, 30, 31, 41, 42]);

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
  thoughtWrapped?: boolean | undefined;
  outputShape: NativeOutputInspection;
  quotaObservation: PassiveQuotaObservation | null;
}
export function frameInfo(
  bytes: unknown,
  { includeThoughts = false, preferWrappedThought = false }: { includeThoughts?: boolean | undefined; preferWrappedThought?: boolean | undefined } = {},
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
  let model: ProtoField | undefined;
  let flag9: ProtoField | undefined;
  let flag11: ProtoField | undefined;
  let attribution: ProtoField | undefined;
  let seen31 = false;
  let seen41 = false;
  let seen42 = false;
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry === undefined || !UNIQUE_FRAME_FIELDS.has(entry.number)) continue;
    switch (entry.number) {
      case 1:
        if (model !== undefined) fail('INVALID_NATIVE_RESPONSE');
        model = entry;
        break;
      case 9:
        if (flag9 !== undefined) fail('INVALID_NATIVE_RESPONSE');
        flag9 = entry;
        break;
      case 11:
        if (flag11 !== undefined) fail('INVALID_NATIVE_RESPONSE');
        flag11 = entry;
        break;
      case 30:
        if (attribution !== undefined) fail('INVALID_NATIVE_RESPONSE');
        attribution = entry;
        break;
      case 31:
        if (seen31) fail('INVALID_NATIVE_RESPONSE');
        seen31 = true;
        break;
      case 41:
        if (seen41) fail('INVALID_NATIVE_RESPONSE');
        seen41 = true;
        break;
      case 42:
        if (seen42) fail('INVALID_NATIVE_RESPONSE');
        seen42 = true;
        break;
    }
  }
  if (attribution) {
    if (attribution.wire !== 2 || attribution.payload.length > 4096) fail('INVALID_NATIVE_RESPONSE');
    safeUtf8(attribution.payload);
  }
  const info = decodeClientGenerateResponseFields(fields, { includeModels: false }) as NativeFrameInfo;
  if (info.hasToolOperations) fail('UNSUPPORTED_NATIVE_TOOL_EVENT');
  if (flag9 && (flag9.wire !== 0 || flag9.payload.length !== 1 || (flag9.payload[0] ?? 0) > 1)) fail('INVALID_NATIVE_RESPONSE');
  if (flag11 && (flag11.wire !== 0 || flag11.payload.length !== 1 || (flag11.payload[0] ?? 0) > 1)) fail('INVALID_NATIVE_RESPONSE');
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
