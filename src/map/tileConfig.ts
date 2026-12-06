/**
 * The one basemap of the map: CARTO Dark Matter, a dark street map that lets the coloured route and
 * overlay layers stand out.
 *
 * It is the only tile layer. The graph is drawn above it as vectors; nothing else requests tiles.
 * `{s}` is one of the CARTO subdomains, and `{r}` becomes `@2x` on high-density screens
 * (`detectRetina` in the controller).
 *
 * CARTO's raster basemaps need a free API key (https://carto.com/basemaps/apikey, no account).
 * Without a key CARTO serves tiles that read "API KEY REQUIRED" instead of the street map. Put the key
 * in `VITE_CARTO_API_KEY` (see `.env.example`); it is appended as `?key=`. A CARTO key is meant for use
 * in the browser and can be limited to your site's hosts in the CARTO dashboard.
 *
 * Attribution is required by both data providers: OpenStreetMap (ODbL) and CARTO.
 */
/** The CARTO key from `VITE_CARTO_API_KEY`, trimmed; empty when unset. */
export function configuredCartoKey(): string {
  const key: unknown = import.meta.env["VITE_CARTO_API_KEY"];
  return typeof key === "string" ? key.trim() : "";
}

export const DARK_MATTER_TILE_URL = "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png";

export const BASEMAP_SUBDOMAINS = ["a", "b", "c", "d"] as const;

export const BASEMAP_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions" target="_blank" rel="noopener noreferrer">CARTO</a>';

/** The tile URL template with the API key appended when one is configured. The key is URL-encoded. */
export function basemapTileUrl(key: string = configuredCartoKey()): string {
  return key === "" ? DARK_MATTER_TILE_URL : `${DARK_MATTER_TILE_URL}?key=${encodeURIComponent(key)}`;
}
