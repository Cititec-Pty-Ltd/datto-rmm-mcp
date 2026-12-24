import { describe, expect, it } from "vitest";
import { resolveOutcome } from "../resolve-outcome.js";

const reply = (value: unknown, isError = false) => ({
  isError,
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
});

describe("resolveOutcome", () => {
  it("is resolved for Datto's own reply", () => {
    expect(resolveOutcome(reply({}))).toBe("resolved");
    expect(resolveOutcome({ content: [] })).toBe("resolved");
  });

  it("is pending when the change waits for an administrator", () => {
    const message = "NOT EXECUTED. Ask a human administrator to review this exact request.";
    expect(resolveOutcome(reply({ request_id: "abc", status: "pending", message }))).toBe("pending");
    expect(resolveOutcome(reply({ request_id: "abc", status: "pending", executed: false, message }))).toBe("pending");
  });

  it.each(["declined", "not_confirmed", "confirmation_required"])("is not done for %s", (status) => {
    expect(resolveOutcome(reply({ status, executed: false, message: "NOT EXECUTED." }))).toBe("not_done");
  });

  it("is not done when the gateway refused the change before sending it", () => {
    expect(resolveOutcome(reply({ status: "refused", executed: false, message: "NOT PROPOSED." }, true))).toBe("not_done");
  });

  it("is unknown for a tool error or no result", () => {
    expect(resolveOutcome(reply("Error: Datto RMM API error: 500", true))).toBe("unknown");
    expect(resolveOutcome(undefined)).toBe("unknown");
  });
});
