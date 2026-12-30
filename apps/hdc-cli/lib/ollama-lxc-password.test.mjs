import { describe, expect, it } from "vitest";
import { resolveLxcRootPassword } from "hdc/clump/services/ollama/lib/lxc-password.mjs";

/** Vault read returns no value, so config, flag, and cache paths stay reachable. */
const emptyVault = {
  async getSecret() {
    return "";
  },
};

describe("resolveLxcRootPassword", () => {
  it("uses config password when set", async () => {
    const pw = await resolveLxcRootPassword(
      "ollama-a",
      470,
      { password: "from-config" },
      {},
      { vault: emptyVault, log() {} },
    );
    expect(pw).toBe("from-config");
  });

  it("uses --password flag", async () => {
    const pw = await resolveLxcRootPassword("ollama-a", 470, {}, { password: "from-flag" });
    expect(pw).toBe("from-flag");
  });

  it("uses cache without prompting", async () => {
    const pw = await resolveLxcRootPassword(
      "ollama-b",
      471,
      {},
      {},
      { cached: "cached-pw", vault: emptyVault, log() {} },
    );
    expect(pw).toBe("cached-pw");
  });
});
