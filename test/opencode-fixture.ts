// Shared synthetic fixtures for Magpie provider/tool hook tests.
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { MODEL_SPECS } from '../src/openai-contract.ts';

// Plus accounts keep hydrogen, flash-lite, and auto (Neon and Carbon are excluded on Free and Plus).
export const MODEL_IDS_FOR_PLUS = Object.keys(MODEL_SPECS).filter((id) => id !== 'gemini-neon' && id !== 'gemini-carbon');

// Input: response text plus wire mode/thinking/attribution/convId overrides. Output: encoded native frame bytes.
export function makeFrame(
  text: string,
  {
    mode = 3,
    thinking = 2,
    attribution = 'Used 4 Neon High model',
    convId = null,
  }: { mode?: number; thinking?: number; attribution?: string; convId?: string | null } = {},
) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from('resp-1')), m(2, m(1, Buffer.from(text)))])),
        ...(convId ? [m(2, Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from('req-1'))]))] : []),
        v(9, 1),
        m(30, Buffer.from(attribution)),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
}
