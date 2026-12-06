/**
 * `delta-zigzag-varint-v1` geometry codec.
 *
 * Shared by the Node build scripts and the browser runtime, so this module has
 * no Node-only and no browser-only imports (no Buffer, no btoa/atob).
 *
 * Format of one coordinate stream:
 *   1. `[lat, lon]` -> integers `Math.round(value * COORDINATE_SCALE)`.
 *   2. Alternating lat/lon integers are delta-encoded from the origin (0, 0).
 *   3. Each signed delta is zigzag-mapped (0,-1,1,-2,... -> 0,1,2,3,...).
 *   4. Each unsigned value is a canonical little-endian base-128 varint
 *      (7 data bits per byte, high bit = continuation, at most 5 bytes,
 *      no redundant trailing zero groups).
 *   5. Bytes are carried in JSON as base64url without padding.
 *
 * A ring stream is one coordinate stream holding every ring back to back.
 * `ringOffsets` are vertex indexes (not byte offsets) of each ring start:
 * the first is 0 and the rest are strictly increasing and below the vertex
 * count.
 */

export const POLYLINE_CODEC_NAME = "delta-zigzag-varint-v1" as const;
export const COORDINATE_SCALE = 100000;

/** `[latitude, longitude]` in degrees. */
export type GeoPoint = readonly [number, number];

export interface CodecBounds {
  readonly south: number;
  readonly west: number;
  readonly north: number;
  readonly east: number;
}

export interface CodecOptions {
  /** Inclusive coordinate bounds in degrees. Defaults to the WGS84 range. */
  readonly bounds?: CodecBounds;
}

export interface EncodedRings {
  readonly bytes: Uint8Array;
  /** Start vertex index of each ring; the first entry is always 0. */
  readonly ringOffsets: readonly number[];
}

export type PolylineCodecErrorCode =
  | "truncated-varint"
  | "non-canonical-varint"
  | "varint-overflow"
  | "odd-coordinate-count"
  | "invalid-ring-offsets"
  | "out-of-bounds"
  | "invalid-input"
  | "invalid-base64url"
  | "invalid-slice";

export class PolylineCodecError extends Error {
  readonly code: PolylineCodecErrorCode;

  constructor(code: PolylineCodecErrorCode, message: string) {
    super(message);
    this.name = "PolylineCodecError";
    this.code = code;
  }
}

const WGS84_BOUNDS: CodecBounds = { south: -90, west: -180, north: 90, east: 180 };
const MAX_VARINT_BYTES = 5;
const MAX_UINT32 = 4294967295;

interface IntBounds {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLon: number;
  readonly maxLon: number;
}

function resolveBounds(options: CodecOptions | undefined): IntBounds {
  const b = options?.bounds ?? WGS84_BOUNDS;
  if (
    !Number.isFinite(b.south) ||
    !Number.isFinite(b.west) ||
    !Number.isFinite(b.north) ||
    !Number.isFinite(b.east) ||
    b.south > b.north ||
    b.west > b.east
  ) {
    throw new PolylineCodecError("invalid-input", "Codec bounds are not a valid box");
  }
  return {
    minLat: Math.max(Math.round(b.south * COORDINATE_SCALE), -90 * COORDINATE_SCALE),
    maxLat: Math.min(Math.round(b.north * COORDINATE_SCALE), 90 * COORDINATE_SCALE),
    minLon: Math.max(Math.round(b.west * COORDINATE_SCALE), -180 * COORDINATE_SCALE),
    maxLon: Math.min(Math.round(b.east * COORDINATE_SCALE), 180 * COORDINATE_SCALE),
  };
}

function inBounds(lat: number, lon: number, bounds: IntBounds): boolean {
  return lat >= bounds.minLat && lat <= bounds.maxLat && lon >= bounds.minLon && lon <= bounds.maxLon;
}

function zigzag(n: number): number {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function unzigzag(u: number): number {
  return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
}

function writeVarint(out: number[], value: number): void {
  let v = value;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

/** Reads one strict varint at `pos`; returns the value and the next position. */
function readVarint(bytes: Uint8Array, pos: number): { value: number; next: number } {
  let value = 0;
  let multiplier = 1;
  let i = pos;
  for (let count = 0; count < MAX_VARINT_BYTES; count += 1) {
    if (i >= bytes.length) {
      throw new PolylineCodecError("truncated-varint", `Varint truncated at byte ${pos}`);
    }
    const byte = bytes[i]!;
    i += 1;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      if (byte === 0 && count > 0) {
        throw new PolylineCodecError("non-canonical-varint", `Redundant varint padding at byte ${pos}`);
      }
      if (value > MAX_UINT32) {
        throw new PolylineCodecError("varint-overflow", `Varint at byte ${pos} exceeds 32 bits`);
      }
      return { value, next: i };
    }
    multiplier *= 0x80;
  }
  throw new PolylineCodecError("varint-overflow", `Varint at byte ${pos} is longer than ${MAX_VARINT_BYTES} bytes`);
}

function scaleCoordinate(value: number, index: number): number {
  if (!Number.isFinite(value)) {
    throw new PolylineCodecError("invalid-input", `Coordinate ${index} is not finite`);
  }
  return Math.round(value * COORDINATE_SCALE) + 0;
}

/** Encodes scaled integer coordinates `[lat0, lon0, lat1, lon1, ...]`. */
export function encodeIntegerPolyline(coordinates: ArrayLike<number>, options?: CodecOptions): Uint8Array {
  if (coordinates.length % 2 !== 0) {
    throw new PolylineCodecError("odd-coordinate-count", "Coordinate list has an odd length");
  }
  const bounds = resolveBounds(options);
  const out: number[] = [];
  let prevLat = 0;
  let prevLon = 0;
  for (let i = 0; i < coordinates.length; i += 2) {
    const lat = coordinates[i]!;
    const lon = coordinates[i + 1]!;
    if (!Number.isInteger(lat) || !Number.isInteger(lon)) {
      throw new PolylineCodecError("invalid-input", `Vertex ${i / 2} is not an integer pair`);
    }
    if (!inBounds(lat, lon, bounds)) {
      throw new PolylineCodecError("out-of-bounds", `Vertex ${i / 2} is outside the coordinate bounds`);
    }
    writeVarint(out, zigzag(lat - prevLat));
    writeVarint(out, zigzag(lon - prevLon));
    prevLat = lat;
    prevLon = lon;
  }
  return Uint8Array.from(out);
}

/** Strictly decodes a byte stream to scaled integers `[lat0, lon0, lat1, lon1, ...]`. */
export function decodeIntegerPolyline(bytes: Uint8Array, options?: CodecOptions): number[] {
  const bounds = resolveBounds(options);
  const out: number[] = [];
  let pos = 0;
  let lat = 0;
  let lon = 0;
  while (pos < bytes.length) {
    const latStep = readVarint(bytes, pos);
    pos = latStep.next;
    if (pos >= bytes.length) {
      throw new PolylineCodecError("odd-coordinate-count", "Byte stream ends after a latitude delta");
    }
    const lonStep = readVarint(bytes, pos);
    pos = lonStep.next;
    lat += unzigzag(latStep.value);
    lon += unzigzag(lonStep.value);
    if (!inBounds(lat, lon, bounds)) {
      throw new PolylineCodecError("out-of-bounds", `Vertex ${out.length / 2} is outside the coordinate bounds`);
    }
    out.push(lat, lon);
  }
  return out;
}

/** Encodes `[lat, lon]` degree pairs. */
export function encodePolyline(points: readonly GeoPoint[], options?: CodecOptions): Uint8Array {
  const flat: number[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i]!;
    flat.push(scaleCoordinate(point[0], i), scaleCoordinate(point[1], i));
  }
  return encodeIntegerPolyline(flat, options);
}

/** Strictly decodes to `[lat, lon]` degree pairs. */
export function decodePolyline(bytes: Uint8Array, options?: CodecOptions): GeoPoint[] {
  const flat = decodeIntegerPolyline(bytes, options);
  const points: GeoPoint[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    points.push([flat[i]! / COORDINATE_SCALE, flat[i + 1]! / COORDINATE_SCALE]);
  }
  return points;
}

function validateRingOffsets(ringOffsets: readonly number[], vertexCount: number): void {
  if (ringOffsets.length === 0) {
    if (vertexCount !== 0) {
      throw new PolylineCodecError("invalid-ring-offsets", "Ring offsets are empty but vertices exist");
    }
    return;
  }
  let previous = -1;
  for (let i = 0; i < ringOffsets.length; i += 1) {
    const offset = ringOffsets[i]!;
    if (!Number.isInteger(offset) || offset < 0 || offset >= vertexCount) {
      throw new PolylineCodecError("invalid-ring-offsets", `Ring offset ${i} (${offset}) is outside 0..${vertexCount - 1}`);
    }
    if (i === 0 ? offset !== 0 : offset <= previous) {
      throw new PolylineCodecError("invalid-ring-offsets", `Ring offset ${i} (${offset}) is not canonical`);
    }
    previous = offset;
  }
}

/** Encodes rings as one stream. Every ring must contain at least one vertex. */
export function encodeRings(rings: readonly (readonly GeoPoint[])[], options?: CodecOptions): EncodedRings {
  const flat: GeoPoint[] = [];
  const ringOffsets: number[] = [];
  for (let r = 0; r < rings.length; r += 1) {
    const ring = rings[r]!;
    if (ring.length === 0) {
      throw new PolylineCodecError("invalid-ring-offsets", `Ring ${r} is empty`);
    }
    ringOffsets.push(flat.length);
    for (const point of ring) {
      flat.push(point);
    }
  }
  return { bytes: encodePolyline(flat, options), ringOffsets };
}

/** Strictly decodes a ring stream, validating `ringOffsets` against the vertex count. */
export function decodeRings(
  bytes: Uint8Array,
  ringOffsets: readonly number[],
  options?: CodecOptions,
): GeoPoint[][] {
  const points = decodePolyline(bytes, options);
  validateRingOffsets(ringOffsets, points.length);
  const rings: GeoPoint[][] = [];
  for (let r = 0; r < ringOffsets.length; r += 1) {
    const end = r + 1 < ringOffsets.length ? ringOffsets[r + 1]! : points.length;
    rings.push(points.slice(ringOffsets[r]!, end));
  }
  return rings;
}

/** Returns the `[offset, offset + length)` byte range of a shared geometry stream. */
export function sliceGeometryStream(stream: Uint8Array, offset: number, length: number): Uint8Array {
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > stream.length
  ) {
    throw new PolylineCodecError(
      "invalid-slice",
      `Geometry slice ${offset}+${length} is outside the ${stream.length}-byte stream`,
    );
  }
  return stream.subarray(offset, offset + length);
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP: Int8Array = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/** base64url without padding. */
export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      BASE64URL_ALPHABET[(n >> 18) & 63]! +
      BASE64URL_ALPHABET[(n >> 12) & 63]! +
      BASE64URL_ALPHABET[(n >> 6) & 63]! +
      BASE64URL_ALPHABET[n & 63]!;
  }
  const remaining = bytes.length - i;
  if (remaining === 1) {
    const n = bytes[i]! << 16;
    out += BASE64URL_ALPHABET[(n >> 18) & 63]! + BASE64URL_ALPHABET[(n >> 12) & 63]!;
  } else if (remaining === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      BASE64URL_ALPHABET[(n >> 18) & 63]! + BASE64URL_ALPHABET[(n >> 12) & 63]! + BASE64URL_ALPHABET[(n >> 6) & 63]!;
  }
  return out;
}

/** Strict base64url decoder: no padding, no foreign characters, zero trailing bits. */
export function decodeBase64Url(text: string): Uint8Array {
  const length = text.length;
  if (length % 4 === 1) {
    throw new PolylineCodecError("invalid-base64url", "base64url length is impossible");
  }
  const values = new Array<number>(length);
  for (let i = 0; i < length; i += 1) {
    const code = text.charCodeAt(i);
    const value = code < 128 ? BASE64URL_LOOKUP[code]! : -1;
    if (value < 0) {
      throw new PolylineCodecError("invalid-base64url", `Invalid base64url character at ${i}`);
    }
    values[i] = value;
  }
  const out = new Uint8Array(Math.floor((length * 3) / 4));
  let o = 0;
  let i = 0;
  for (; i + 3 < length; i += 4) {
    const n = (values[i]! << 18) | (values[i + 1]! << 12) | (values[i + 2]! << 6) | values[i + 3]!;
    out[o++] = (n >> 16) & 255;
    out[o++] = (n >> 8) & 255;
    out[o++] = n & 255;
  }
  const remaining = length - i;
  if (remaining === 2) {
    const n = (values[i]! << 18) | (values[i + 1]! << 12);
    if ((n & 0xffff) !== 0) {
      throw new PolylineCodecError("invalid-base64url", "Non-zero trailing bits");
    }
    out[o++] = (n >> 16) & 255;
  } else if (remaining === 3) {
    const n = (values[i]! << 18) | (values[i + 1]! << 12) | (values[i + 2]! << 6);
    if ((n & 0xff) !== 0) {
      throw new PolylineCodecError("invalid-base64url", "Non-zero trailing bits");
    }
    out[o++] = (n >> 16) & 255;
    out[o++] = (n >> 8) & 255;
  }
  return out;
}

export function encodePolylineBase64Url(points: readonly GeoPoint[], options?: CodecOptions): string {
  return encodeBase64Url(encodePolyline(points, options));
}

export function decodePolylineBase64Url(text: string, options?: CodecOptions): GeoPoint[] {
  return decodePolyline(decodeBase64Url(text), options);
}
