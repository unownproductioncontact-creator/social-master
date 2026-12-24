import { describe, expect, it } from "vitest";
import { accountWarning } from "@/lib/account-warning";

describe("accountWarning", () => {
  it("rien pour un compte actif ; sinon le réseau, le compte et quoi faire", () => {
    const account = { platform: "FACEBOOK", username: "Ma Page", status: "ACTIVE" };
    expect(accountWarning(account)).toBeNull();
    const warning = accountWarning({ ...account, status: "NEEDS_REAUTH" });
    expect(warning).toMatch(/^Facebook : le compte Ma Page est à reconnecter/);
    expect(warning).toMatch(/Connexions/);
    expect(accountWarning({ platform: "TIKTOK", username: "clips", label: "Clips", status: "REVOKED" })).toMatch(/Clips \(@clips\)/);
  });
});
