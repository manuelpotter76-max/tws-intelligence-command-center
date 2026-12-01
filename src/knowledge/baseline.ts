/**
 * The owner-approved knowledge source for M2 (ADR-0003). Changing anything
 * here is a new snapshot decision and needs owner approval.
 */
export interface Baseline {
  repo: string;
  commit: string;
  manifestPath: string;
  manifestBlobSha: string;
  manifestBytes: number;
  /** Row count the manifest itself declares ("All N in-scope blobs"). */
  expectedRows: number;
  /** Tree files that are knowingly outside the manifest. Anything else blocks. */
  excludedPaths: readonly string[];
  /** Distinct IDs the parser must find (M0-03, KNO-M03-03). */
  expectedCounts: { doctrine: number; experiment: number; research: number; tool: number };
}

export const RC10: Baseline = {
  repo: "manuelpotter76-max/tws-marketing-intelligence",
  commit: "96a408af4c094d40bb99fc3bfe9b5d0ece832813",
  manifestPath: "methodology/milestone-7d-3-release-manifest.md",
  manifestBlobSha: "db50587a5a69e3d33882405543adff5ffde1ad18",
  manifestBytes: 14716,
  expectedRows: 115,
  excludedPaths: [
    "CHANGELOG.md", // repository administration, not corpus
    "MIGRATION_STATUS.md", // repository administration, not corpus
    "case-studies/.gitkeep", // empty placeholder
    "playbooks/.gitkeep", // empty placeholder
    "templates/.gitkeep", // empty placeholder
  ],
  expectedCounts: { doctrine: 742, experiment: 721, research: 81, tool: 114 },
};
