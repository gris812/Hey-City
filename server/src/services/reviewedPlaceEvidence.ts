import type { DiscoveryCandidate } from '@heycity/shared';
import { normalizeEvidence } from './evidence';
import { distanceMeters } from './geo';

const reviewedPlaces = [
  {
    providerId: 'ChIJ4UTSEwDh0YARQ1D7qR6DuJI', names: ['Topock Railroad Water Tower'],
    latitude: 34.717847, longitude: -114.483427, radiusMeters: 120, category: 'historical_landmark',
    source: 'USGS · Scientific Investigations Map 3236',
    url: 'https://pubs.usgs.gov/sim/3236/sim3236_pamphlet.pdf#page=10',
    facts: ['The historic water tower above the tracks at Topock belonged to the Santa Fe Railroad.'],
    additionalSource: {
      source: 'The Route 66 · Topock', url: 'https://www.theroute-66.com/topock.html',
      facts: [
        'The railroad built the water tower in 1908 to store water for steam locomotives.',
        'A Route 66 emblem was painted on the railroad water tower.',
        'The cylindrical tank has a conical roof and stood beside a small railway depot.',
      ],
    },
  },
  {
    providerId: 'ChIJSR2MiIV8xIARLjqsmKuk5eA', names: ['Mojave River Valley Museum'],
    latitude: 34.8878753, longitude: -117.0238005, radiusMeters: 150, category: 'museum',
    source: 'Mojave River Valley Museum · History', url: 'https://mrvmuseum.org/about/',
    facts: [
      'The Barstow Women’s Club marked the future museum site with a monument and laid paths and walls of local rock.',
      'In 1966 residents built a museum just 20 by 30 feet as a chapter of the San Bernardino County Museum Association.',
      'Three Barstow service clubs organized a community barbecue to raise funds for the museum building.',
    ],
    additionalSource: {
      source: 'Mojave River Valley Museum · Archives', url: 'https://mrvmuseum.org/',
      facts: [
        'The museum preserves the cultural, scientific and historical heritage of the Mojave Desert.',
        'Its archive includes local newspapers going back to 1911 and more than twenty thousand photographs.',
        'Exhibits connect the Mojave River Valley’s mining and railway history with the space program.',
      ],
    },
  },
  {
    providerId: 'ChIJ5WNttYZ-xIARRGSsXxRQ7AU', names: ['California Welcome Center'],
    latitude: 34.8472185, longitude: -117.0849165, radiusMeters: 180, category: 'visitor_center',
    source: 'Visit California · Barstow', url: 'https://www.visitcalifornia.com/welcome-centers/california-welcome-center-barstow/',
    facts: [
      'The Barstow welcome center serves travelers crossing the Mojave between Los Angeles and Las Vegas.',
      'Barstow connects Interstate 15 and Interstate 40 with historic Route 66.',
      'Visit California highlights the Mojave National Preserve and Joshua Tree National Park as regional destinations for travelers through Barstow.',
    ],
  },
  {
    providerId: 'ChIJ59Xo7BAwnIgRjVbFvSYkmz8', names: ['INFINITY Science Center'],
    latitude: 30.319, longitude: -89.607, radiusMeters: 750, category: 'museum',
    source: 'NASA · Stennis', url: 'https://www.nasa.gov/wp-content/uploads/2015/05/november_lagniappe_0.pdf#page=14',
    facts: [
      'INFINITY Science Center became the official visitor center for NASA’s Stennis Space Center.',
      'The Apollo 4 capsule was moved to INFINITY Science Center for exhibition.',
      'The Apollo 4 mission tested the three-stage Saturn V rocket before later flights.',
    ],
  },
  {
    providerId: 'ChIJoXUJf9qanocRjtlwds8HmXI',
    names: ['Heartland Museum of Military Vehicles'],
    latitude: 40.742835,
    longitude: -99.736931,
    radiusMeters: 200,
    category: 'museum',
    source: 'Heartland Museum of Military Vehicles',
    url: 'https://www.heartlandmuseum.com/about-us',
    facts: [
      'The collection includes dozens of restored military vehicles.',
      'Four friends in Lexington founded the museum in 1986.',
      'The founders took restored vehicles to Veterans Day events around Nebraska, where veterans could ride in them or drive them.',
      'The response at those events encouraged the founders to search central Nebraska for more historic vehicles.',
      'Most vehicles in the collection came from within 150 miles of Lexington.',
      'During tractor shortages in the 1940s and early 1950s, farmers used many of the vehicles now in the collection.',
      'After retirement, many of those former farm vehicles were left among windbreaks.',
    ],
    additionalSource: {
      source: 'KOLN 10/11 NOW · interview with museum director Colton Oser',
      url: 'https://www.1011now.com/2026/02/13/our-town-lexington-heartland-museum-military-vehicles/',
      facts: [
        'The collection began with two M38 Jeeps used when the founders appeared as extras in the 1986 filming of the miniseries Amerika.',
        'Three half-tracks on display came from one ranch in Overton, Nebraska.',
      ],
    },
  },
  {
    providerId: 'ChIJTbv2w1-T7IcRtaqTyw4H0NI',
    names: ['Siemens B45 Integra Turbine Blade'],
    latitude: 41.49743,
    longitude: -94.572712,
    radiusMeters: 120,
    category: 'historical_landmark',
    source: 'Iowa Department of Transportation',
    url: 'https://iowadot.gov/media/170/download?inline=',
    facts: [
      'The vertical turbine blade at the westbound Adair County rest area on Interstate 80 stands 148 feet tall.',
      'The rest area at milepost 80 uses public art by David B. Dahlquist to explore wind power.',
      'Inside the rest area a floor mural depicts the electricity grid, with a light bulb at the entrance.',
      'The design of the picnic shelters echoes a Dutch windmill.',
    ],
  },
  {
    providerId: 'ChIJc5OEBAIjdocRYktrDwk8XQQ',
    names: ['20th Century Veterans Memorial'],
    latitude: 41.1079435,
    longitude: -100.7629303,
    radiusMeters: 100,
    category: 'monument',
    source: 'Visit Nebraska',
    url: 'https://visitnebraska.com/north-platte/20th-century-veterans-memorial',
    facts: [
      'The North Platte memorial uses a brick mural to commemorate five conflicts and recognize women and different ethnic groups who served.',
      'The memorial also features bronze figures larger than life and plaques remembering people who died in service.',
      'The site hosts commemorations on Veterans Day and Memorial Day.',
    ],
  },
  {
    names: ['Buffy the Cow'],
    latitude: 43.662268,
    longitude: -92.989917,
    radiusMeters: 500,
    category: 'cultural_landmark',
    source: 'Austin Convention and Visitors Bureau',
    url: 'https://austinmn.com/wp-content/uploads/2020/10/Austin-CVB-Statues-4-002.pdf',
    facts: [
      'The fiberglass Guernsey cow is about 20 feet long and 15 feet tall.',
      'The statue was a landmark at a local family business from 1965 before moving to the Mower County Fairgrounds in 2011.',
      'A contest to name the cow in 1966 attracted more than five thousand entries.',
    ],
  },
  {
    names: ['Walnut Lake Wildlife Management Area', 'Walnut Lake State Wildlife Management Area', 'Walnut Lake WMA'],
    latitude: 43.65551,
    longitude: -93.776615,
    radiusMeters: 3500,
    category: 'natural_feature',
    source: 'FilledTag, based on Minnesota DNR WMA data',
    url: 'https://www.filledtag.com/minnesota/wma/walnut-lake-wma/',
    facts: [
      'The Minnesota Department of Natural Resources manages the wildlife area in Faribault County near Wells.',
      'The wildlife area covers roughly 2,900 acres across three separate parcels.',
      'The DNR data for the area lists wildlife including pheasants, ducks and geese.',
    ],
  },
] as const;

export function reviewedPlaceEvidence(candidate: DiscoveryCandidate) {
  const name = candidate.name.trim().toLowerCase();
  const entry = reviewedPlaces.find(place =>
    (!('providerId' in place) || (candidate.provider === 'google' && candidate.providerId === place.providerId)) &&
    place.names.some(alias => alias.toLowerCase() === name) &&
    distanceMeters(candidate.latitude, candidate.longitude, place.latitude, place.longitude) <= place.radiusMeters);
  if (!entry) return undefined;
  const subject = { id: candidate.providerId, name: candidate.name, category: entry.category };
  const evidence = normalizeEvidence(subject, entry.facts.join(' '), entry.source, entry.url);
  if ('additionalSource' in entry) {
    const extra = entry.additionalSource;
    evidence.items.push(...normalizeEvidence(subject, extra.facts.join(' '), extra.source, extra.url).items);
    evidence.attribution = { label: 'Multiple sources' };
  }
  return evidence;
}
