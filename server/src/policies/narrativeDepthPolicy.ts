import type { EvidenceItem } from '../services/evidence';

const cityCategories = new Set(['city', 'town', 'locality', 'district', 'region']);
export const isCityNarrativeCategory = (category: string) => cityCategories.has(category);
const largeCategories = new Set(['historical_landmark', 'cultural_landmark', 'national_park', 'state_park', 'university', 'museum']);
const dimensions = [
  ['geography', /\b(river|valley|border|geograph\w*|landscape|harbou?r|mountain|coast|lake|confluence)\b/i],
  ['history', /\b(founded|settlement|settled|incorporated|century|war|historic|expedition|treaty|coloniz\w*|era)\b/i],
  ['economy', /\b(industry|railway|railroad|trade|manufactur\w*|stockyards?|farmers?|agricultur\w*|factory|port|market)\b/i],
  ['culture', /\b(cultur\w*|art|music|festival|architectur\w*|theat(?:er|re)|tradition|community)\b/i],
  ['people', /\b(leader|named (?:for|after)|artist|founders?|veterans?|explorer|tribe|indigenous|immigr\w*|inhabited)\b/i],
  ['places', /\b(museum|park|monument|memorial|trail|centre|center|site|garden|gallery)\b/i],
] as const;

// Rank only admitted claims. Stable ties retain source order and original evidence IDs.
export function significance(item: EvidenceItem): number {
  const text = item.claim;
  const origin = /\b(found(?:ed|ers?)|pioneer\w*|invent\w*|originally|began|first|established)\b/i.test(text);
  const turningPoint = /\b(?:began|started|originated) (?:as|with|when)|\b(?:in response to|led to|paved the way|made possible)\b/i.test(text);
  const change = /\b(shortages?|transformed|converted|rescued|restored|rebuilt|replaced|survived|abandoned|in response|struggle\w*|discovered|instead of|became)\b/i.test(text);
  const people = /\b(founders?|farmers?|workers?|friends|families|veterans?|immigrants?|students?|scientists?|volunteers?)\b/i.test(text);
  const concrete = /\b(?:1[0-9]{3}|20[0-9]{2})s?\b|\b\d+ (?:miles|kilometers|years)\b/i.test(text);
  const administrative = /\b(donations?|grants?|tax.exempt|(?:interstate )?exit|parking|opening hours|census)\b/i.test(text);
  return Number(turningPoint) * 3 + Number(origin) * 2 + Number(change) * 3 + Number(people) + Number(concrete && (origin || change || people)) - Number(administrative) * 3;
}

export function prioritizeClaims(items: EvidenceItem[]): EvidenceItem[] {
  return [...items].sort((a, b) => significance(b) - significance(a));
}

export function selectNarrativeDepth(category: string, items: EvidenceItem[]) {
  const scale: 'city' | 'landmark' | undefined = isCityNarrativeCategory(category) ? 'city' : largeCategories.has(category) ? 'landmark' : undefined;
  if (!scale) return undefined;

  // Pick independent claims for distinct dimensions before spending the remaining evidence budget.
  items = prioritizeClaims(items);
  const substantive = items.filter(item => significance(item) >= 0);
  if (substantive.length >= 4) items = substantive;
  const overviewItems = scale === 'city' ? items.filter(item => !/\b(?:population|census|most populous|residents)\b/i.test(item.claim)) : items;
  const anchors: EvidenceItem[] = [];
  const themes = dimensions.flatMap(([theme, pattern]) => {
    const match = overviewItems.find(item => !anchors.includes(item) && pattern.test(item.claim));
    if (!match) return [];
    anchors.push(match);
    return [theme];
  });
  if (scale === 'city' && overviewItems.length >= 6 && anchors.length >= 3) {
    return { scale, themes, targetDurationSec: overviewItems.length >= 10 && anchors.length >= 4 ? 180 : overviewItems.length >= 8 ? 150 : 120,
      items: prioritizeClaims([...new Set([...overviewItems.slice(0, 2), ...anchors, ...overviewItems])].slice(0, 12)) };
  }
  if (scale === 'landmark' && items.length >= 4 && anchors.length >= 2) {
    return { scale, themes, targetDurationSec: items.length >= 8 ? 120 : items.length >= 6 ? 90 : 60,
      items: prioritizeClaims([...new Set([...items.slice(0, 2), ...anchors, ...items])].slice(0, 8)) };
  }
  return undefined;
}

// A driving segment needs a small choice of supporting facts, not a multi-theme overview.
export const vehicleLandmarkClaimLimit = 4;
