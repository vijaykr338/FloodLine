/**
 * The only Cypher the graph session will run on request. Each entry is a fixed, read-only
 * template: the text is compared exactly, so no caller can pass arbitrary Cypher through the session.
 *
 * The Command Center shows the last of these it ran, with its parameters and measured time.
 */
export const INCIDENT_ROADS_QUERY = [
  "MATCH (n:Intersection)-[r:ROAD]-()",
  "WHERE n.id IN $disabled",
  "RETURN count(DISTINCT r) AS roadsIncidentToDisabled",
].join("\n");

const ALLOWED: ReadonlySet<string> = new Set([INCIDENT_ROADS_QUERY]);

export function isAllowedReadOnlyQuery(query: string): boolean {
  return ALLOWED.has(query);
}
