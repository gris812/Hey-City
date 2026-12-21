import { openai } from '../config';
import { recordUsage } from '../services/usage';
import { GenerativeFailure } from './generativeProvider';
import type {
  AITaskKind,
  GenerativeProvider,
  GenerativeTaskRequest,
  GenerativeTaskResult,
} from './generativeProvider';

const SUPPORTED_TASKS = new Set<AITaskKind>([
  'final_storytelling',
  'complex_follow_up',
  'evidence_compression',
  'poi_normalization',
  'relevance_classification',
  'conversation_intent_classification',
]);

export class OpenAIGenerativeProvider implements GenerativeProvider {
  readonly id = 'openai';

  supports(task: AITaskKind): boolean {
    return SUPPORTED_TASKS.has(task);
  }

  async generate(request: GenerativeTaskRequest): Promise<GenerativeTaskResult> {
    if (!openai.apiKey) throw new Error('OpenAI provider is not configured');
    const response = await fetch('https://api.openai.com/v1/responses', {
      signal: request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(openai.textTimeoutMs)]) : AbortSignal.timeout(openai.textTimeoutMs),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openai.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: openai.textModel,
        instructions: request.instructions,
        input: request.input,
        max_output_tokens: Math.min(request.maxOutputTokens ?? openai.maxOutputTokens, openai.maxOutputTokens),
        ...( /^(?:gpt-[56]|o\d)/.test(openai.textModel) ? { reasoning: { effort: 'low' } } : {}),
      }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GenerativeFailure(response.status === 429 ? 'rate_limit' : 'http');
    }
    const data = await response.json() as {
      output_text?: string;
      status?: string;
      output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
      incomplete_details?: { reason?: string };
    };
    // output_text is an SDK convenience, not the raw REST response envelope.
    const text = data.output?.filter(item => item.type === 'message')
      .flatMap(item => item.content ?? []).filter(part => part.type === 'output_text')
      .map(part => part.text ?? '').join('\n').trim() || data.output_text?.trim();

    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    const estimatedCostUsd = (inputTokens * openai.textInputUsdPerMillion + outputTokens * openai.textOutputUsdPerMillion) / 1e6;
    await recordUsage({
      userId: request.userId,
      category: 'openai_text',
      operation: openai.textModel,
      inputTokens,
      outputTokens,
      estimatedCostUsd,
      metadata: { aiTask: request.task, provider: this.id },
    });

    if (data.status && data.status !== 'completed') {
      throw new GenerativeFailure(data.incomplete_details?.reason === 'max_output_tokens' ? 'output_limit' : 'incomplete');
    }
    if (!text) throw new GenerativeFailure('empty');
    return { text, providerId: this.id, model: openai.textModel, usage: { inputTokens, outputTokens, estimatedCostUsd } };
  }
}
