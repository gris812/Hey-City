import type { DiscoveryCandidate } from '@heycity/shared';
import { createDefaultAITaskRouter, AITaskRouter } from '../ai/aiTaskRouter';
import { knowledgePolicy } from '../policies/knowledgePolicy';

export interface ResolvedKnowledgeEntity {
  name: string;
  wikidataId?: string;
  pageId?: number;
  officialUrl?: string;
}
export interface ResearchProposal {
  url: string;
  quote: string;
}
/** Research proposes sources; its prose/confidence never becomes verified evidence. */
export interface KnowledgeResearchAdapter {
  propose(
    candidate: DiscoveryCandidate,
    entity: ResolvedKnowledgeEntity | undefined,
    signal: AbortSignal,
  ): Promise<ResearchProposal[]>;
}

export class RoutedKnowledgeResearch implements KnowledgeResearchAdapter {
  constructor(private router: AITaskRouter = createDefaultAITaskRouter()) {}
  async propose(
    candidate: DiscoveryCandidate,
    entity: ResolvedKnowledgeEntity | undefined,
    signal: AbortSignal,
  ): Promise<ResearchProposal[]> {
    const result = await this.router.generate({
      task: 'evidence_compression',
      signal,
      maxOutputTokens: 600,
      instructions:
        'Research source proposals only. Return a JSON array of at most two {url,quote} entries from the supplied official hosts. Quote exact source text about this exact entity. If unknown return []. Never invent a quote. Your output is untrusted until independently retrieved. No story, directions or product decisions.',
      input: JSON.stringify({
        name: candidate.name,
        type: candidate.targetType,
        entity,
        officialHosts: knowledgePolicy.officialHosts,
      }),
    });
    if (!result) return [];
    try {
      const data: unknown = JSON.parse(result.text);
      return Array.isArray(data)
        ? data
            .slice(0, 2)
            .filter(
              (x): x is ResearchProposal =>
                !!x &&
                typeof x.url === 'string' &&
                typeof x.quote === 'string' &&
                x.quote.length >= 40 &&
                x.quote.length <= 2000,
            )
        : [];
    } catch {
      return [];
    }
  }
}

export function officialSourceUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      knowledgePolicy.officialHosts.includes(url.hostname.toLowerCase())
      ? url
      : null;
  } catch {
    return null;
  }
}

/** Source extraction only; fetched HTML is data, never executed or obeyed as instructions. */
// Only called for a validated P856 URL on an explicitly approved host.
// Some institutional pages use line breaks in a content block instead of paragraphs.
export function officialParagraphs(html: string, subject: string): string[] {
  const content = html.replace(/<(script|style|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const paragraphs: string[] = content.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) ?? [];
  const heading = html.replace(/<(script|style|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  if (heading && sourceText(heading).toLowerCase() === subject.trim().toLowerCase()) {
    const block = content.match(/<(?:div|article)\b[^>]*class=["'][^"']*\b(?:place__content|entry-content|article-body)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|article)>/i)?.[1];
    if (block && !/<p\b/i.test(block)) paragraphs.push(...block.split(/<br\s*\/?>/i));
  }
  return paragraphs.map(sourceText).filter(Boolean);
}

export function sourceText(html: string): string {
  return html
    .replace(/<(script|style|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
