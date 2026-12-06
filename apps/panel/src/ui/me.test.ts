import { describe, expect, it } from "vitest";
import { updatePath } from "./me";
import type { Me } from "./types";

const owner: Me = { name: "Dona", email: "dona@example.test", role: "owner", installationAdmin: true };

// Settings hub, part 8: the update page belongs only to the installation area and uses installation admin
// access independently of organization role.
describe("updatePath", () => {
  it("Sends an installation administrator to the installation area", () => {
    expect(updatePath(owner)).toBe("/installation/update");
  });

  it("Offers no installation link to an organization owner without installation admin access", () => {
    expect(updatePath({ ...owner, installationAdmin: false })).toBeNull();
    expect(updatePath({ ...owner, installationAdmin: undefined })).toBeNull();
  });

  it("Offers no installation link to an operator without installation admin access", () => {
    expect(updatePath({ ...owner, role: "operator", installationAdmin: false })).toBeNull();
  });

  it("Offers no installation link when no user is loaded", () => {
    expect(updatePath(null)).toBeNull();
  });
});
