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

  protected override async readErrorBody(response: Response): Promise<string> {
    // Never pass a reflected provider error to logs, jobs or the test dialog.
    await response.body?.cancel().catch(() => undefined);
    const status = response.status;
    if (status === 401) return 'Bedrock rejected the API key (401). Check the key and region.';
    if (status === 403) return 'Bedrock denied access (403). Check key and model permissions.';
    if (status === 400 || status === 404) {
      return `Check the model ID and Chat Completions support in this region (${status}).`;
    }
    return `Bedrock Chat Completions failed (HTTP ${status}).`;
  }

  protected override async readResponse(response: Response): Promise<OpenAIResponse> {
    const data = await super.readResponse(response).catch(() => null);
    const message = data?.choices?.[0]?.message;
    if (
      !data ||
      !Array.isArray(data.choices) ||
      message?.role !== 'assistant' ||
      (message.content !== null && typeof message.content !== 'string')
    ) {
      throw new LLMProviderError(
        'Bedrock returned an invalid Chat Completions response.',
        'invalid_response'
      );
    }
    return data;
  }

  override async checkConnection(): Promise<string | null> {
    return this.withTimeout(async (signal) => {
      const response = await this.sendRequest(
        { model: this.config.model, messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 },
        signal
      );
      if (!response.ok) return this.readErrorBody(response);
      const choice = (await this.readResponse(response)).choices[0];
      // Reasoning can consume the entire one-token budget before any visible text.
      if (choice.finish_reason === 'length') return null;
      this.readContent(choice);
      return null;
    }, 10_000);
  }

  protected override readContent(choice?: OpenAIResponse['choices'][number]): string {
    if (choice?.finish_reason !== 'stop') {
      throw new LLMProviderError(
        choice?.finish_reason === 'length'
          ? 'Bedrock truncated the answer. Increase the output token limit.'
          : 'Bedrock did not finish the answer.',
        'invalid_response'
      );
    }
    // GPT-OSS can return multiple leading reasoning blocks in the text channel.
    let answer = choice.message.content?.trim() ?? '';
    while (answer.startsWith('<reasoning>')) {
      const end = answer.indexOf('</reasoning>');
      answer = end < 0 ? '' : answer.slice(end + '</reasoning>'.length).trimStart();
    }
    if (answer) return answer;
    throw new LLMProviderError(
      'Bedrock returned no answer. Check the output token limit.',
      'invalid_response'
    );
  }
}
