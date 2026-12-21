export type AITaskKind =
  | 'final_storytelling'
  | 'complex_follow_up'
  | 'evidence_compression'
  | 'poi_normalization'
  | 'relevance_classification'
  | 'conversation_intent_classification';

export interface GenerativeTaskRequest {
  task: AITaskKind;
  instructions: string;
  input: string;
  /** Provider output ceiling. The caller derives this from the deterministic spoken-word budget. */
  maxOutputTokens?: number;
  userId?: string;
  signal?: AbortSignal;
}

export interface GenerativeTaskResult {
  text: string;
  providerId: string;
  model: string;
  usage?: { inputTokens: number; outputTokens: number; estimatedCostUsd: number };
}

export interface GenerativeProvider {
  readonly id: string;
  supports(task: AITaskKind): boolean;
  generate(request: GenerativeTaskRequest): Promise<GenerativeTaskResult>;
}

/** Safe to classify across providers. Never include a response body or the prompt. */
export class GenerativeFailure extends Error {
  constructor(readonly kind: 'output_limit' | 'incomplete' | 'empty' | 'rate_limit' | 'http') {
    super('Text generation failed');
  }
}
