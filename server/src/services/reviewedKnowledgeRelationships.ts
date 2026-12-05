import type { DiscoveryCandidate } from '@heycity/shared';
import { normalizeEvidence, type EvidenceBundle } from './evidence';
import { officialSourceUrl } from './knowledgeSources';

type Source = { url: string; claims: string[] };
type ReviewedRelationship = {
  provider: DiscoveryCandidate['provider'];
  providerId: string;
  subject: string;
  institution: string;
  relationship: Source;
  institutionContext: Source;
};

export const reviewedRelationshipConfig = process.env.KNOWLEDGE_REVIEWED_RELATIONSHIPS_JSON ?? '';

/** Operator-reviewed facts, never accepted from requests or inferred from proximity. */
export function reviewedRelationshipEvidence(candidate: DiscoveryCandidate, config = reviewedRelationshipConfig): EvidenceBundle | undefined {
  if (!config || config.length > 100_000) return;
  let records: unknown;
  try { records = JSON.parse(config); } catch { return; }
  if (!Array.isArray(records)) return;
  const matches = records.filter((record): record is ReviewedRelationship =>
    record?.provider === candidate.provider && record.providerId === candidate.providerId &&
    typeof record.subject === 'string' && record.subject.trim().toLowerCase() === candidate.name.trim().toLowerCase());
  if (matches.length !== 1) return;
  const [record] = matches;
  if (typeof record.institution !== 'string' || !record.institution.trim()) return;
  const institution = record.institution.trim();
  const parse = (source: Source | undefined, subjects: string[]) => {
    const url = source && typeof source.url === 'string' && officialSourceUrl(source.url);
    if (!url || !Array.isArray(source.claims) || source.claims.length < 1 || source.claims.length > 8) return;
    if (!source.claims.every(claim => typeof claim === 'string' && claim.length <= 500 &&
      subjects.every(subject => claim.toLowerCase().includes(subject.toLowerCase())))) return;
    return { url: url.href, text: source.claims.join(' ') };
  };
  const relation = parse(record.relationship, [record.subject, institution]);
  const context = parse(record.institutionContext, [institution]);
  if (!relation || !context) return;
  const subject = { id: candidate.providerId, name: candidate.name, category: candidate.targetType };
  const evidence = normalizeEvidence(subject, relation.text, 'Reviewed official relationship', relation.url);
  const additional = normalizeEvidence(subject, context.text, 'Reviewed associated institution', context.url);
  return { ...evidence, items: [...evidence.items, ...additional.items],
    attribution: { label: 'Reviewed official sources', url: relation.url } };
}
