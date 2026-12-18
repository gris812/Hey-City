import assert from 'node:assert/strict';
import type { DiscoveryCandidate } from '@heycity/shared';
import {
  cachedStoryEvidenceHint,
  unavailableEvidenceTtl,
  discoveryEvidence,
  retrieveDiscoveryKnowledge,
  knowledgeNameMatches,
  setKnowledgeResearchAdapter,
} from '../src/services/discoveryKnowledge';
import { storyAvailability } from '../src/services/evidence';
import { knowledgePolicy } from '../src/policies/knowledgePolicy';
import { reviewedRelationshipEvidence } from '../src/services/reviewedKnowledgeRelationships';
import { officialParagraphs, officialSourceUrl } from '../src/services/knowledgeSources';
const candidate = (id: string, name = 'Doral'): DiscoveryCandidate => ({
  providerId: id,
  provider: 'google',
  name,
  targetType: 'city',
  latitude: 25.82,
  longitude: -80.35,
  providerTypes: ['locality'],
  distanceMeters: 3000,
  bearingDegrees: 0,
  headingDeltaDegrees: 0,
  isAhead: false,
});
const page = (
  title = 'Doral, Florida',
  extract = 'The city grew around a golf resort opened in 1962. Its name combines the first names of the resort founders. The municipality incorporated in 2003 after several decades of residential and commercial development.',
) => ({
  pageid: 1,
  title,
  extract,
  pageprops: { wikibase_item: 'Q111' },
  coordinates: [{ lat: 25.82, lon: -80.35 }],
});
async function run() {
  for (const [name, latitude, longitude] of [
    ['Buffy the Cow', 43.662268, -92.989917],
    ['Walnut Lake Wildlife Management Area', 43.65551, -93.776615],
  ] as const) {
    const place = { ...candidate('reviewed-' + name, name), latitude, longitude };
    const reviewed = await retrieveDiscoveryKnowledge(place);
    assert.equal(reviewed.attempts[0].level, 'L1');
    assert(reviewed.evidence && storyAvailability(reviewed.evidence).short);
    assert.equal(reviewed.evidence.subjectId, place.providerId);
    assert(reviewed.evidence.items.every(item => item.sourceUrl?.startsWith('https://')));
  }
  const infinity = { ...candidate('ChIJ59Xo7BAwnIgRjVbFvSYkmz8', 'INFINITY Science Center'), targetType: 'museum' as const };
  const nasa = 'NASA’s Stennis Space Center';
  const relationship = {
    provider: infinity.provider, providerId: infinity.providerId,
    subject: infinity.name, institution: nasa,
    relationship: {
      url: 'https://www.nasa.gov/stennis/visit-stennis/',
      claims: [`INFINITY Science Center is the official visitor center for ${nasa}.`],
    },
    institutionContext: {
      url: 'https://www.nasa.gov/stennis/about-stennis/stennis-space-center-history/',
      claims: [
        `${nasa} tested rocket stages used in the Apollo program.`,
        `${nasa} tested main engines for the Space Shuttle program.`,
      ],
    },
  };
  const previousHosts = knowledgePolicy.officialHosts;
  try {
    knowledgePolicy.officialHosts = ['www.nasa.gov'];
    const config = JSON.stringify([relationship]);
    const linked = reviewedRelationshipEvidence(infinity, config);
    assert(linked && storyAvailability(linked).short && storyAvailability(linked).long);
    assert.equal(linked.subjectId, infinity.providerId);
    assert.equal(linked.items[1].sourceUrl, relationship.institutionContext.url);
    assert.equal(reviewedRelationshipEvidence({ ...infinity, providerId: 'nearby-test-stand' }, config), undefined);
    assert.equal(reviewedRelationshipEvidence({ ...infinity, name: 'Other science center' }, config), undefined);
    const unrelated = { ...relationship, relationship: { ...relationship.relationship, claims: ['Two facilities share a highway.'] } };
    assert.equal(reviewedRelationshipEvidence(infinity, JSON.stringify([unrelated])), undefined);
  } finally { knowledgePolicy.officialHosts = previousHosts; }
  const original = global.fetch;
  let calls: URL[] = [];
  global.fetch = (async (value) => {
    const url = new URL(String(value));
    calls.push(url);
    return Response.json({
      query: {
        pages:
          url.searchParams.get('titles') === 'Doral'
            ? {
                '1': {
                  pageid: 2,
                  title: 'Doral',
                  extract: 'Doral may refer to:',
                  pageprops: { disambiguation: '' },
                },
              }
            : url.searchParams.has('pageids')
              ? { '1': page('Doral, Florida', [
                  page().extract,
                  '== History ==',
                  'A fictional fixture railway carried freight across the area for decades.',
                  '== References ==',
                  'A fabricated reference section should not be selected.',
                ].join('\n')) }
              : { '1': page() },
      },
    });
  }) as typeof fetch;
  try {
    const c = candidate('resolved-city');
    const [a, b] = await Promise.all([
      retrieveDiscoveryKnowledge(c),
      retrieveDiscoveryKnowledge(c),
    ]);
    assert.equal(
      calls.length,
      3,
      'coalesced title, text search and one expanded extract for the verified city page',
    );
    assert.deepEqual(a, b);
    assert(storyAvailability(a.evidence!).short);
    assert.equal(a.entity?.name, 'Doral, Florida');
    assert.equal((await retrieveDiscoveryKnowledge(c)).attempts[0].level, 'L1');
    assert.equal(calls.length, 3);
    assert.equal(calls[2].searchParams.get('pageids'), '1');
    assert(a.evidence?.items.some(item => item.claim.includes('fixture railway')));
    assert(!a.evidence?.items.some(item => item.claim.includes('fabricated reference section')));
    assert.equal(await discoveryEvidence(candidate('wrong-buffy', 'Buffy the Cow')), null,
      'the same name at another location never uses reviewed facts');
    assert(!knowledgeNameMatches('Doral', 'Dortmund'));
    assert(knowledgeNameMatches('Knoxville', 'Knoxville, Tennessee'));
    calls = [];
    await discoveryEvidence(candidate('qualified-city', 'Doral, Florida'));
    assert.equal(calls[0].searchParams.get('titles'), 'Doral, Florida');
    global.fetch = (async (value) => {
      const url = new URL(String(value));
      calls.push(url);
      if (url.searchParams.has('titles')) throw new Error('provider timeout');
      return Response.json({ query: { pages: { '1': page() } } });
    }) as typeof fetch;
    assert(
      storyAvailability(
        (await discoveryEvidence(candidate('timeout-recovers')))!,
      ).short,
      'later source query survives first failure',
    );
    global.fetch = (async () =>
      Response.json({
        query: {
          pages: {
            '1': {
              ...page('Doral, Florida'),
              coordinates: [{ lat: 50, lon: 10 }],
            },
          },
        },
      })) as typeof fetch;
    assert.equal(
      await discoveryEvidence(candidate('wrong-continent')),
      null,
      'name alone cannot resolve a city',
    );
    global.fetch = (async () =>
      Response.json({
        query: { pages: { '1': page('Doral, Florida', 'Doral city.') } },
      })) as typeof fetch;
    const weak = await retrieveDiscoveryKnowledge(candidate('weak'));
    assert(!weak.evidence || !storyAvailability(weak.evidence).short);
    assert(unavailableEvidenceTtl(weak) > 0, 'resolved sparse evidence has an expiring verdict');
    assert.equal(unavailableEvidenceTtl({ ...weak, checkedAt: Date.now() - 301_000 }), 0);
    const sparse = candidate('weak');
    assert.equal((await cachedStoryEvidenceHint(sparse))?.status, 'unavailable');
    assert.equal(await cachedStoryEvidenceHint(candidate('cache-only-miss')), undefined);
    global.fetch = (async () => { throw new Error('provider timeout'); }) as typeof fetch;
    const timeout = candidate('timeout-verdict');
    assert.equal(unavailableEvidenceTtl(await retrieveDiscoveryKnowledge(timeout)), 0);
    assert.equal(await cachedStoryEvidenceHint(timeout), undefined);
    global.fetch = (async () => Response.json({ query: { pages: {
      '1': page('Doral, Florida', 'Doral city.'),
      '2': { ...page('Doral, Florida', 'Doral city.'), pageid: 2 },
    } } })) as typeof fetch;
    assert.equal(unavailableEvidenceTtl(await retrieveDiscoveryKnowledge(candidate('ambiguous-verdict'))), 0);

    assert.equal(officialSourceUrl('https://127.0.0.1/private'), null);
    assert.equal(officialSourceUrl('file:///etc/passwd'), null);
    knowledgePolicy.officialHosts = ['city.example'];
    global.fetch = (async (value) => {
      const url = new URL(String(value));
      if (url.hostname === 'city.example')
        return new Response(
          '<p>Doral grew around a golf resort in the 1960s. The founders combined their names to name it.</p>',
        );
      if (url.searchParams.get('action') === 'wbsearchentities')
        return Response.json({ search: [{ id: 'Q111' }] });
      if (url.searchParams.get('action') === 'wbgetentities')
        return Response.json({
          entities: {
            Q111: {
              labels: { en: { value: 'Doral' } },
              claims: {
                P625: [
                  {
                    mainsnak: {
                      datavalue: {
                        value: { latitude: 25.82, longitude: -80.35 },
                      },
                    },
                  },
                ],
                P856: [
                  {
                    mainsnak: {
                      datavalue: { value: 'https://city.example/history' },
                    },
                  },
                ],
              },
            },
          },
        });
      return Response.json({ query: { pages: {} } });
    }) as typeof fetch;
    const official = await retrieveDiscoveryKnowledge(
      candidate('wikidata-official'),
    );
    assert(
      storyAvailability(official.evidence!).short,
      'official source can supply evidence without an encyclopedia match',
    );
    assert.equal(official.evidence?.items[0].sourceType, 'official');
    assert.equal(
      official.evidence?.items[0].sourceUrl,
      'https://city.example/history',
    );

    const block = '<header><h1>River Museum</h1></header><div class="Place__Content">River Museum opened in 1980.<br />A second line.</div>';
    assert.deepEqual(officialParagraphs(block, 'River Museum'), ['River Museum opened in 1980.', 'A second line.']);
    assert.equal(officialParagraphs('<p>Other text</p>' + block, 'River Museum').length, 3);
    assert.deepEqual(officialParagraphs(block, 'Different Museum'), []);
    assert.deepEqual(officialParagraphs('<nav><p>River Museum</p></nav>', 'River Museum'), []);
    const museum = { ...candidate('museum-alias', 'Old River Museum'), targetType: 'museum' as const };
    global.fetch = (async value => {
      const url = new URL(String(value));
      switch (url.searchParams.get('action')) {
        case 'wbsearchentities': return Response.json({search: [{id: 'Q111'}]});
        case 'wbgetentities': return Response.json({entities: {Q111: {
          labels: {en: {value: 'Valley Archive'}}, aliases: {en: [{value: museum.name}]},
          claims: {P625: [{mainsnak: {datavalue: {value: {latitude: 25.82, longitude: -80.35}}}}]},
          sitelinks: {enwiki: {title: 'Valley Archive'}},
        }}});
      }
      if (url.searchParams.get('titles') !== 'Valley Archive') return Response.json({});
      assert.equal(url.searchParams.get('exsectionformat'), 'wiki');
      return Response.json({query: {pages: {'1': page('Valley Archive', [
        'The archive is a fixture for a museum by the river.',
        '== History ==', 'Four families founded the archive in 1892. Students rescued the collections after a flood.',
        '== References ==', 'Never select this extraneous sentence.',
      ].join('\n'))}}});
    }) as typeof fetch;
    const linkedMuseum = await retrieveDiscoveryKnowledge(museum);
    assert.equal(linkedMuseum.entity?.wikidataId, 'Q111');
    assert(linkedMuseum.evidence?.items.some(item => item.claim.includes('1892')));
    assert(!linkedMuseum.evidence?.items.some(item => item.claim.includes('extraneous')));
    assert((linkedMuseum.requestCount ?? Infinity) <= knowledgePolicy.maxRequests);
    assert(!(await retrieveDiscoveryKnowledge({...museum, latitude: 37})).evidence);
    knowledgePolicy.researchEnabled = true;
    setKnowledgeResearchAdapter({
      propose: async () => [
        {
          url: 'https://city.example/history',
          quote: 'Doral was founded by imaginary pirates and hidden kings.',
        },
      ],
    });
    global.fetch = (async (value) => {
      const url = new URL(String(value));
      if (url.hostname === 'city.example')
        return new Response(
          'Doral official city history. A completely different passage.',
        );
      return Response.json({
        query: { pages: { '1': page('Doral, Florida', 'Doral city.') } },
      });
    }) as typeof fetch;
    const rejected = await retrieveDiscoveryKnowledge(
      candidate('invented-research'),
    );
    assert(
      !rejected.evidence?.items.some((x) => x.claim.includes('pirates')),
      'retrieved quote must match; AI prose is not evidence',
    );
    assert(!rejected.evidence || !storyAvailability(rejected.evidence).short);
    const quote =
      'Doral grew around a golf resort in the 1960s and incorporated as a municipality decades later.';
    const sourceFetch = global.fetch;
    global.fetch = (async (value, options) =>
      new URL(String(value)).hostname === 'city.example'
        ? new Response(`<p>${quote}</p>`)
        : sourceFetch(value, options)) as typeof fetch;
    setKnowledgeResearchAdapter({
      propose: async () => [{ url: 'https://city.example/history', quote }],
    });
    const researched = await retrieveDiscoveryKnowledge(
      candidate('verified-research'),
    );
    assert.equal(researched.evidence?.items[0].claim, quote);
    assert.equal(researched.evidence?.items[0].sourceType, 'official_research');
    console.log(
      'knowledge entity, fallback, cache, coalescing, geography, sparse and untrusted-source regressions passed',
    );
  } finally {
    global.fetch = original;
    knowledgePolicy.officialHosts = [];
    knowledgePolicy.researchEnabled = false;
  }
}
void run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
