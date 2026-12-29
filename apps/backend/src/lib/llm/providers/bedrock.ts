import type { DiscoveredModel } from '@playwright-reports/shared';
import { LLMProviderError, type LLMRequest } from '../types/index.js';
import { OpenAIProvider } from './openai.js';
import type { OpenAIResponse } from './types.js';

const RUNTIME_URL =
  /^https:\/\/bedrock-runtime\.[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com\/openai\/v1\/?$/;

export function bedrockConfigError(baseUrl: string, model: string, apiKey: string | null) {
  if (!RUNTIME_URL.test(baseUrl)) {
    return 'Use https://bedrock-runtime.<region>.amazonaws.com/openai/v1 for Amazon Bedrock.';
  }
  if (!model.trim()) return 'Enter a Bedrock model or inference profile ID.';
  if (!apiKey || /[^!-~]/.test(apiKey)) return 'Enter a valid Bedrock API key.';
  return null;
}

export class BedrockProvider extends OpenAIProvider {
  protected override readonly redirect = 'error';

  protected override getApiEndpoint(): string {
    const { baseUrl, model, apiKey } = this.config;
    const error = bedrockConfigError(baseUrl, model, apiKey);
    if (error) throw new LLMProviderError(error, 'invalid_request');
    return `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  }

  // Runtime has no OpenAI /models endpoint. Initialization must not incur a charge.
  override async validateConfig(): Promise<boolean> {
    this.getApiEndpoint();
    return true;
  }

  override async getAvailableModels(): Promise<string[]> {
    return [];
  }

  override async discoverModels(): Promise<DiscoveredModel[]> {
    return [];
  }

  protected override async detectContextWindow(): Promise<null> {
    return null;
  }

  protected override formatRequestBody(request: LLMRequest) {
    const { max_tokens, ...body } = super.formatRequestBody(request);
    return { ...body, max_completion_tokens: max_tokens };
  }

  override async checkConnection(): Promise<string | null> {
    return this.withTimeout(async (signal) => {
      const response = await this.sendRequest(
        { model: this.config.model, messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 },
        signal
      );
      if (!response.ok) {
        await response.body?.cancel();
        const status = response.status;
        if (status === 401) return 'Bedrock rejected the API key (401). Check the key and region.';
        if (status === 403) return 'Bedrock denied access (403). Check key and model permissions.';
        if (status === 400 || status === 404) {
          return `Check the model ID and Chat Completions support in this region (${status}).`;
        }
        return `Bedrock Chat Completions failed (HTTP ${status}).`;
      }
      const data = (await response.json().catch(() => null)) as OpenAIResponse | null;
      const choice = data?.choices?.[0];
      if (!choice?.message || typeof choice.message !== 'object') {
        return 'Bedrock returned an invalid Chat Completions response.';
      }
      // Reasoning can consume the entire one-token budget before any visible text.
      if (choice.finish_reason === 'length') return null;
      this.readContent(choice);
      return null;
    }, 10_000);
  }

  protected override readContent(choice?: OpenAIResponse['choices'][number]): string {
    const text = choice?.message?.content;
    if (typeof text === 'string') {
      // Runtime GPT-OSS can prefix the answer with an inline reasoning block.
      const answer = text.replace(/^\s*<reasoning>[\s\S]*?(?:<\/reasoning>|$)/, '').trim();
      if (answer) return answer;
    }
    throw new LLMProviderError(
      'Bedrock returned no answer. Check the output token limit.',
      'invalid_response'
    );
  }
}
