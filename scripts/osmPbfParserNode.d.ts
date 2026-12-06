/** Local types for `osm-pbf-parser-node`, whose bundled index.d.ts does not compile under strict checking. */
import type { Transform, TransformOptions } from "node:stream";

type WithTags = boolean | string[];
export interface OSMOptions {
  withTags?: boolean | { node?: WithTags; way?: WithTags; relation?: WithTags };
  withInfo?: boolean;
  writeRaw?: boolean;
}
export declare class OSMTransform extends Transform {
  constructor(osmopts?: OSMOptions, opts?: TransformOptions);
}
export declare function createOSMStream(file: string, opts?: OSMOptions): AsyncGenerator<object, void, unknown>;
