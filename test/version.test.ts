import { describe, expect, it } from "vitest";
import { series, versionProblems } from "../src/chain/version.js";

describe("contract version check", () => {
  it("accepts the supported series", () => {
    expect(series("0.2.7")).toBe("0.2");
    expect(versionProblems({ repo_agreement: "0.2.0", price_adapter: "0.2.1" })).toEqual([]);
  });
  it("flags deployments without version() and unsupported series", () => {
    const problems = versionProblems({ repo_agreement: null, price_adapter: "0.3.0" });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("no version()");
    expect(problems[1]).toContain("0.3.0");
  });
});
