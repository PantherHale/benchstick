/**
 * createAdapter: ProviderConfig -> ProviderAdapter, by wire protocol.
 * Never imported by scan/report code (see test/no-network.test.ts).
 */
import { createAnthropicAdapter } from './anthropic.ts';
import { createGoogleAdapter } from './google.ts';
import { createOllamaAdapter } from './ollama.ts';
import { createOpenAIAdapter } from './openai.ts';
import { createOpenAICompatibleAdapter } from './openai-compatible.ts';
import type { AdapterDeps, ProviderAdapter, ProviderConfig } from './types.ts';

export function createAdapter(config: ProviderConfig, deps: AdapterDeps): ProviderAdapter {
  switch (config.kind) {
    case 'anthropic':
      return createAnthropicAdapter(config, deps);
    case 'openai':
      return createOpenAIAdapter(config, deps);
    case 'google':
      return createGoogleAdapter(config, deps);
    case 'openai-compatible':
      return createOpenAICompatibleAdapter(config, deps);
    case 'ollama':
      return createOllamaAdapter(config, deps);
  }
}
