import { describe, expect, it } from "bun:test";
import {
  POSTURE_ESCALATION_STATUS,
  postureEscalationRejection,
} from "../services/posture-escalation.js";

describe("posture escalation rejection", () => {
  it("is HTTP 422 with the stable code and names parent, child and grantee", () => {
    const r = postureEscalationRejection("read-only", "auto", 'peer "research"');
    expect(POSTURE_ESCALATION_STATUS).toBe(422);
    expect(r.ok).toBe(false);
    expect(r.status).toBe(422);
    expect(r.code).toBe("posture-escalation-rejected");
    expect(r.error).toContain('"read-only"');
    expect(r.error).toContain('"auto"');
    expect(r.error).toContain('peer "research"');
  });
});
