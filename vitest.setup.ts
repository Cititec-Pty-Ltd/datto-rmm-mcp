import { beforeEach } from "vitest";
import { clearCredentialCachesForTests } from "./src/component-catalogue.js";

// The component catalogue and SDK clients are cached process-wide per
// credential set; start every test without them so stubs never leak.
beforeEach(() => {
  clearCredentialCachesForTests();
});
