import { createGeminiAppOpenCodePlugin } from './extensions/opencode/index.ts';

// Magpie calls every function exported by the entry module as a plugin, so export only the
// plugin function itself; tests reach the factory through the _internal object.
export const GeminiAppPlugin = createGeminiAppOpenCodePlugin();

export const _internal = { createGeminiAppOpenCodePlugin };
