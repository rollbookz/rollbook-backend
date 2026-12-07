/**
 * Which contract versions this backend was written against. The contracts
 * expose `version()` from 0.2.0; older deployments have no such function.
 */
export const SUPPORTED_CONTRACT_SERIES = ["0.2"];

export interface ContractVersions {
  repo_agreement: string | null;
  price_adapter: string | null;
}

/** "0.2.3" -> "0.2". */
export function series(version: string): string {
  return version.split(".").slice(0, 2).join(".");
}

/** Problems worth logging; empty when both contracts are supported. */
export function versionProblems(v: ContractVersions): string[] {
  const problems: string[] = [];
  for (const [name, version] of Object.entries(v)) {
    if (version === null) {
      problems.push(`${name} has no version() (deployed before 0.2.0); upgrade it`);
    } else if (!SUPPORTED_CONTRACT_SERIES.includes(series(version))) {
      problems.push(`${name} is ${version}; this backend supports ${SUPPORTED_CONTRACT_SERIES.join(", ")}.x`);
    }
  }
  return problems;
}
