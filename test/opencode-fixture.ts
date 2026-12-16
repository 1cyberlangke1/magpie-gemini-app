// Shared synthetic fixtures for OpenCode extension tests.
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { PROVIDER_ID } from '../extensions/opencode/models.ts';
import { MODEL_SPECS } from '../src/openai-contract.ts';
import { must, runAsync } from './strict-helpers.ts';

// Plus accounts keep hydrogen, flash-lite, and auto (Neon and Carbon are excluded on Free and Plus).
export const MODEL_IDS_FOR_PLUS = Object.keys(MODEL_SPECS).filter((id) => id !== 'gemini-neon' && id !== 'gemini-carbon');

// Input: response text plus wire mode/thinking/attribution overrides. Output: encoded native frame bytes.
export function makeFrame(text: string, { mode = 3, thinking = 2, attribution = 'Used 4 Neon High model' }: { mode?: number; thinking?: number; attribution?: string } = {}) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from('resp-1')), m(2, m(1, Buffer.from(text)))])),
        v(9, 1),
        m(30, Buffer.from(attribution)),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
}

interface MockIntegration { id: string; name: string; [key: string]: unknown }
interface MockOAuthMethod { id?: string; method?: { id?: string }; integrationID?: string; [key: string]: unknown }
interface MockProviderEntry { info: { id: string; [key: string]: unknown }; models: unknown; [key: string]: unknown }
export interface MockModel { providerID?: string; id: string; enabled?: boolean; [key: string]: unknown }
type ModelTransform = (ctx: {
  list: (pid?: string) => MockModel[];
  update: (pid: string, mid: string, fn: (model: MockModel) => void) => void;
}) => void;

// Input: optional initial credential. Output: mock OpenCode V2 context plus inspectors/mutators for tests.
export function createMockOpenCodeV2Context({ initialCred = null }: { initialCred?: unknown } = {}) {
  let activeCred: unknown = initialCred;
  const integrations = new Map<string, MockIntegration>();
  const oauthMethods = new Map<string, MockOAuthMethod[]>();
  const providers = new Map<string, MockProviderEntry>();
  const modelTransforms: ModelTransform[] = [];
  const eventQueue: unknown[] = [];
  let eventWake: (() => void) | null = null;
  let modelReloadCount = 0;

  const ctx = {
    integration: {
      transform(cb: (api: {
        list: () => MockIntegration[];
        get: (id: string) => MockIntegration | undefined;
        update: (id: string, fn: (cur: MockIntegration) => void) => void;
        remove: (id: string) => boolean;
        method: {
          list: (id: string) => MockOAuthMethod[];
          update: (reg: MockOAuthMethod) => void;
          remove: () => void;
        };
      }) => void) { return runAsync(() => {
        cb({
          list: () => [...integrations.values()],
          get: (id: string) => integrations.get(id),
          update: (id: string, fn: (cur: MockIntegration) => void) => {
            const cur = integrations.get(id) || { id, name: id };
            fn(cur);
            integrations.set(id, cur);
          },
          remove: (id: string) => integrations.delete(id),
          method: {
            list: (id: string) => oauthMethods.get(id) || [],
            update: (reg: MockOAuthMethod) => {
              const list = oauthMethods.get(reg.integrationID as string) || [];
              const idx = list.findIndex((x) => x.method?.id === reg.method?.id);
              if (idx === -1) list.push(reg);
              else list[idx] = reg;
              oauthMethods.set(reg.integrationID as string, list);
            },
            remove: () => {},
          },
        });
        return { async dispose() {} };
      }); },
      async reload() {},
      connection: {
        active(id: string) { return runAsync(() => {
          if (id !== PROVIDER_ID || !activeCred) return undefined;
          return { type: 'credential', id: 'cred-1' };
        }); },
        resolve() { return runAsync(() => {
          return activeCred ? structuredClone(activeCred) : undefined;
        }); },
      },
    },
    provider: {
      transform(cb: (api: { add: (entry: MockProviderEntry) => void }) => void) { return runAsync(() => {
        cb({
          add(entry: MockProviderEntry) {
            // Mirror OpenCode V2 packages/core/src/provider.ts structuredClone(definition.info)
            providers.set(entry.info.id, {
              info: structuredClone(entry.info),
              models: structuredClone(entry.models),
            });
          },
        });
        return { async dispose() {} };
      }); },
      async reload() {},
    },
    model: {
      transform(cb: ModelTransform) { return runAsync(() => {
        modelTransforms.push(cb);
        return { async dispose() {} };
      }); },
      reload() { return runAsync(() => {
        modelReloadCount++;
      }); },
    },
    event: {
      subscribe({ signal }: { signal?: AbortSignal } = {}) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              if (eventQueue.length > 0) {
                yield eventQueue.shift();
                continue;
              }
              await new Promise<void>((resolve) => {
                eventWake = resolve;
                signal?.addEventListener('abort', () => { resolve(); }, { once: true });
              });
              eventWake = null;
            }
          },
        };
      },
    },
  };

  return {
    ctx,
    integrations,
    oauthMethods,
    providers,
    setActiveCred(next: unknown) {
      activeCred = next;
    },
    emitEvent(ev: unknown) {
      eventQueue.push(ev);
      eventWake?.();
    },
    getModelReloadCount: () => modelReloadCount,
    evaluateEnabledModels(): string[] {
      const entry = must(providers.get(PROVIDER_ID));
      const list = structuredClone(entry.models) as MockModel[];
      for (const cb of modelTransforms) {
        cb({
          list: (pid?: string) => (pid ? list.filter((m) => m.providerID === pid) : list),
          update: (pid: string, mid: string, fn: (model: MockModel) => void) => {
            const target = list.find((m) => m.providerID === pid && m.id === mid);
            if (target) fn(target);
          },
        });
      }
      return list.filter((m) => m.enabled).map((m) => m.id);
    },
  };
}
