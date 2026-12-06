/**
 * Human-readable Asheville names for a few audited intersections.
 *
 * Only display text and place-name matching use this table. The graph, the reducer, routing,
 * analysis, and every test keep working on the numeric intersection IDs, which are always shown
 * next to a name (`"<Name> (#<id>)"`). An intersection without an entry is shown the way it
 * always was.
 */

export interface IntersectionLandmark {
  readonly name: string;
  /** Short description of where the intersection is. */
  readonly area: string;
}

export const INTERSECTION_LANDMARKS: Readonly<Record<number, IntersectionLandmark>> = Object.freeze({
  3471362460: { name: "East Asheville Staging Hub (Tunnel Rd)", area: "East Asheville / Swannanoa" },
  169659519: { name: "West Asheville Shelter (Haywood Rd)", area: "West Asheville / I-240" },
  169723693: { name: "Tunnel Rd & Haw Creek Junction", area: "Beverly Hills / US-70" },
  169596451: { name: "Swannanoa\u2013Tunnel Rd Feeder Neck", area: "East Asheville Connector" },
  3274026513: { name: "River Arts District Crossing", area: "French Broad Riverfront" },
  169681727: { name: "Bent Creek South River Crossing", area: "South Asheville / Arden" },
  1788734181: { name: "Swannanoa River Gauge #145", area: "Biltmore / Swannanoa" },
  172079738: { name: "French Broad Central Gauge #249", area: "Downtown / River Arts" },
  169607408: { name: "West French Broad Gauge #271", area: "West Asheville" },
});

/** The landmark for an intersection, or `null`. */
export function getIntersectionLandmark(id: number): IntersectionLandmark | null {
  return Object.prototype.hasOwnProperty.call(INTERSECTION_LANDMARKS, id) ? (INTERSECTION_LANDMARKS[id] as IntersectionLandmark) : null;
}

/** `"<Name> (#<id>)"` when a landmark exists, otherwise `"Intersection #<id>"`. */
export function formatIntersectionLabel(id: number): string {
  const landmark = getIntersectionLandmark(id);
  return landmark === null ? `Intersection #${id}` : `${landmark.name} (#${id})`;
}

/**
 * Display text for UI that already has its own wording for plain intersections: the landmark label
 * when one exists, otherwise `fallback` unchanged.
 */
export function landmarkLabelOr(id: number, fallback: string): string {
  return getIntersectionLandmark(id) === null ? fallback : formatIntersectionLabel(id);
}

// ---------------------------------------------------------------------------
// Place-name matching
// ---------------------------------------------------------------------------

/** Extra phrases that identify a landmark, besides its full name. Every word of a phrase must be present. */
const LANDMARK_ALIASES: Readonly<Record<number, readonly string[]>> = Object.freeze({
  3471362460: ["east asheville staging", "staging hub", "east asheville hub"],
  169659519: ["west asheville shelter", "haywood rd shelter", "asheville shelter"],
  169723693: ["haw creek", "tunnel rd haw creek", "beverly hills junction"],
  169596451: ["swannanoa feeder", "feeder neck", "tunnel rd feeder", "swannanoa tunnel rd"],
  3274026513: ["river arts", "river arts district crossing", "river arts crossing"],
  169681727: ["bent creek", "bent creek river crossing"],
  1788734181: ["swannanoa river gauge", "gauge 145"],
  172079738: ["french broad central gauge", "gauge 249"],
  169607408: ["west french broad gauge", "gauge 271"],
});

const STOP_WORDS: ReadonlySet<string> = new Set(["the", "a", "an", "and", "at", "of", "to", "on", "in"]);

/** Lower-cases, folds punctuation to spaces, spells "road" as "rd", and drops filler words. */
function placeTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ")) {
    if (raw === "" || STOP_WORDS.has(raw)) continue;
    tokens.push(raw === "road" ? "rd" : raw);
  }
  return tokens;
}

interface PlacePhrase {
  readonly id: number;
  readonly tokens: readonly string[];
}

const PLACE_PHRASES: readonly PlacePhrase[] = Object.freeze(
  Object.keys(INTERSECTION_LANDMARKS).flatMap((key) => {
    const id = Number(key);
    const landmark = INTERSECTION_LANDMARKS[id] as IntersectionLandmark;
    return [landmark.name, ...(LANDMARK_ALIASES[id] ?? [])].map((phrase) => ({ id, tokens: placeTokens(phrase) }));
  }),
);

/**
 * Finds the one landmark a piece of text names, e.g. "close Tunnel Rd & Haw Creek" or "block the
 * Swannanoa feeder". A landmark matches when every word of one of its phrases appears in the text;
 * the longest matching phrase wins. Returns `null` when nothing matches or when two landmarks tie
 * (for example, "Tunnel Rd" alone), so a command never silently picks the wrong place.
 */
export function resolveLandmarkNameToId(text: string): number | null {
  if (typeof text !== "string") return null;
  const words = new Set(placeTokens(text));
  if (words.size === 0) return null;
  let bestScore = 0;
  const best = new Set<number>();
  for (const phrase of PLACE_PHRASES) {
    if (phrase.tokens.length === 0 || !phrase.tokens.every((token) => words.has(token))) continue;
    if (phrase.tokens.length > bestScore) {
      bestScore = phrase.tokens.length;
      best.clear();
    }
    if (phrase.tokens.length === bestScore) best.add(phrase.id);
  }
  return best.size === 1 ? ([...best][0] as number) : null;
}

/** One line per landmark for the model prompt: `<id>: <name> - <area>`. */
export function landmarkPromptLines(): string[] {
  return Object.keys(INTERSECTION_LANDMARKS).map((key) => {
    const id = Number(key);
    const landmark = INTERSECTION_LANDMARKS[id] as IntersectionLandmark;
    return `${id}: ${landmark.name} - ${landmark.area}`;
  });
}
