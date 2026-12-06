/**
 * Property 1 (detailed-osm-map-and-road-geometry): Geometry codec round trip.
 *
 * For all valid integer polylines and polygon ring streams, decoding the
 * canonical delta-zigzag-varint encoding and encoding the decoded coordinates
 * again produces identical bytes, and encoding then decoding reproduces the
 * original integer coordinates. Malformed byte streams are rejected.
 *
 * **Validates: Requirements 4.7, 4.8**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  COORDINATE_SCALE,
  PolylineCodecError,
  decodeBase64Url,
  decodeIntegerPolyline,
  decodePolyline,
  decodeRings,
  encodeBase64Url,
  encodeIntegerPolyline,
  encodePolyline,
  encodeRings,
  type GeoPoint,
  type PolylineCodecErrorCode,
} from "../../src/geometry/polylineCodec";
import { propertyConfig } from "./propertyTestHelpers";

const MAX_LAT = 90 * COORDINATE_SCALE;
const MAX_LON = 180 * COORDINATE_SCALE;

/** Scaled integer vertex `[lat, lon]` anywhere in the WGS84 range. */
const wideVertex = fc.tuple(fc.integer({ min: -MAX_LAT, max: MAX_LAT }), fc.integer({ min: -MAX_LON, max: MAX_LON }));

/** Scaled integer vertex near North Carolina, so consecutive deltas are small. */
const localVertex = fc.tuple(
  fc.integer({ min: 3_300_000, max: 3_700_000 }),
  fc.integer({ min: -8_500_000, max: -7_500_000 }),
);

const vertex = fc.oneof(wideVertex, localVertex);

const polylineArbitrary = fc.array(vertex, { minLength: 0, maxLength: 40 });
const ringsArbitrary = fc.array(fc.array(vertex, { minLength: 1, maxLength: 12 }), { minLength: 1, maxLength: 5 });

const toFlat = (vertices: readonly (readonly [number, number])[]): number[] => vertices.flatMap(([lat, lon]) => [lat, lon]);
const toDegrees = (vertices: readonly (readonly [number, number])[]): GeoPoint[] =>
  vertices.map(([lat, lon]) => [lat / COORDINATE_SCALE, lon / COORDINATE_SCALE] as const);

function codecErrorCode(action: () => unknown): PolylineCodecErrorCode | "no-error" | "other-error" {
  try {
    action();
    return "no-error";
  } catch (error) {
    return error instanceof PolylineCodecError ? error.code : "other-error";
  }
}

describe("Property 1: Geometry codec round trip", () => {
  // Feature: detailed-osm-map-and-road-geometry, Property 1: Geometry codec round trip
  it("integer polylines round trip and re-encoding the decoded values yields identical bytes", () => {
    fc.assert(
      fc.property(polylineArbitrary, (vertices) => {
        const flat = toFlat(vertices);
        const bytes = encodeIntegerPolyline(flat);
        const decoded = decodeIntegerPolyline(bytes);
        expect(decoded).toEqual(flat);
        expect(encodeIntegerPolyline(decoded)).toEqual(bytes);

        const degrees = toDegrees(vertices);
        const degreeBytes = encodePolyline(degrees);
        expect(degreeBytes).toEqual(bytes);
        const decodedDegrees = decodePolyline(degreeBytes);
        expect(decodedDegrees).toEqual(degrees);
        expect(encodePolyline(decodedDegrees)).toEqual(degreeBytes);

        // Transport form: base64url without padding is lossless too.
        const text = encodeBase64Url(bytes);
        expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
        expect(decodeBase64Url(text)).toEqual(bytes);
      }),
      propertyConfig("detailed-osm-map-and-road-geometry Property 1"),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 1: Geometry codec round trip
  it("ring streams round trip with their ring offsets and re-encode to identical bytes", () => {
    fc.assert(
      fc.property(ringsArbitrary, (rings) => {
        const degreeRings = rings.map(toDegrees);
        const encoded = encodeRings(degreeRings);
        expect(encoded.ringOffsets[0]).toBe(0);

        const decoded = decodeRings(encoded.bytes, encoded.ringOffsets);
        expect(decoded).toEqual(degreeRings);

        const reencoded = encodeRings(decoded);
        expect(reencoded.bytes).toEqual(encoded.bytes);
        expect(reencoded.ringOffsets).toEqual(encoded.ringOffsets);
      }),
      propertyConfig("detailed-osm-map-and-road-geometry Property 1"),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 1: Geometry codec round trip
  it("rejects truncated, non-canonical, overflowing, and odd-length byte streams", () => {
    fc.assert(
      fc.property(polylineArbitrary, fc.constantFrom("truncated", "non-canonical", "overflow-long", "overflow-value", "odd"), (vertices, kind) => {
        const valid = Array.from(encodeIntegerPolyline(toFlat(vertices)));
        const tail: Record<string, number[]> = {
          truncated: [0x80],
          "non-canonical": [0x80, 0x00, 0x00],
          "overflow-long": [0xff, 0xff, 0xff, 0xff, 0xff],
          "overflow-value": [0xff, 0xff, 0xff, 0xff, 0x7f, 0x00],
          odd: [0x02],
        };
        const expected: Record<string, PolylineCodecErrorCode> = {
          truncated: "truncated-varint",
          "non-canonical": "non-canonical-varint",
          "overflow-long": "varint-overflow",
          "overflow-value": "varint-overflow",
          odd: "odd-coordinate-count",
        };
        const malformed = Uint8Array.from([...valid, ...tail[kind]!]);
        expect(codecErrorCode(() => decodeIntegerPolyline(malformed))).toBe(expected[kind]);
      }),
      propertyConfig("detailed-osm-map-and-road-geometry Property 1"),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 1: Geometry codec round trip
  it("rejects out-of-bounds coordinates and impossible ring offsets", () => {
    fc.assert(
      fc.property(
        fc.array(localVertex, { minLength: 1, maxLength: 20 }),
        fc.nat({ max: 19 }),
        (vertices, pick) => {
          const bytes = encodeIntegerPolyline(toFlat(vertices));

          // A box far from the generated North Carolina vertices.
          const outside = { south: 0, west: 0, north: 1, east: 1 };
          expect(codecErrorCode(() => decodeIntegerPolyline(bytes, { bounds: outside }))).toBe("out-of-bounds");
          expect(codecErrorCode(() => encodeIntegerPolyline(toFlat(vertices), { bounds: outside }))).toBe("out-of-bounds");

          const degrees = toDegrees(vertices);
          const { ringOffsets } = encodeRings([degrees]);
          expect(ringOffsets).toEqual([0]);
          const count = vertices.length;
          const impossible: number[][] = [
            [1],
            [0, count],
            [0, count + 1 + pick],
            [0, 0],
            [-1],
            [],
          ];
          for (const offsets of impossible) {
            expect(codecErrorCode(() => decodeRings(bytes, offsets))).toBe("invalid-ring-offsets");
          }
        },
      ),
      propertyConfig("detailed-osm-map-and-road-geometry Property 1"),
    );
  });
});
