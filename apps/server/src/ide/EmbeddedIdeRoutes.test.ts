import * as Cookies from "effect/http/Cookies";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { describe, expect, it } from "vite-plus/test";

import { buildProxyResponseCookies } from "./EmbeddedIdeRoutes.ts";

describe("buildProxyResponseCookies", () => {
  it("emits separate Set-Cookie headers for upstream VS Code cookies and proxy auth cookie", () => {
    const upstreamCookies = Cookies.fromSetCookie([
      "vscode-secret-key-path=/api/ide/proxy/vscode/_vscode-cli/mint-key; SameSite=Strict; Path=/",
      "vscode-cli-secret-half=secret-half; SameSite=Strict; HttpOnly; Max-Age=2592000; Path=/",
    ]);

    const merged = buildProxyResponseCookies({
      upstreamCookies,
      authCookie: { name: "t3_ide_proxy_auth_3773", value: "grant-token-123" },
      supportsSecurePartitioned: true,
    });

    const response = HttpServerResponse.text("<html></html>").pipe(
      HttpServerResponse.mergeCookies(merged),
    );
    const setCookies = HttpServerResponse.toWeb(response).headers.getSetCookie();

    expect(setCookies).toHaveLength(3);
    expect(setCookies.some((header) => header.startsWith("vscode-secret-key-path="))).toBe(true);
    expect(setCookies.some((header) => header.startsWith("vscode-cli-secret-half="))).toBe(true);

    const authHeader = setCookies.find((header) =>
      header.startsWith("t3_ide_proxy_auth_3773=grant-token-123"),
    );
    expect(authHeader).toBeDefined();
    expect(authHeader).toContain("Path=/api/ide/proxy");
    expect(authHeader).toContain("HttpOnly");
    expect(authHeader).toContain("SameSite=None");
    expect(authHeader).toContain("Secure");
    expect(authHeader).toContain("Partitioned");

    // Upstream SameSite=Strict cookies are promoted for cross-site Electron t3code:// iframes.
    for (const header of setCookies) {
      expect(header).toContain("SameSite=None");
      expect(header).toContain("Secure");
      expect(header).toContain("Partitioned");
    }
  });

  it("keeps SameSite=Lax on non-secure remote HTTP hosts", () => {
    const upstreamCookies = Cookies.fromSetCookie(["upstream=1; SameSite=Lax; Path=/"]);
    const merged = buildProxyResponseCookies({
      upstreamCookies,
      authCookie: { name: "t3_ide_proxy_auth_3773", value: "grant-token-456" },
      supportsSecurePartitioned: false,
    });

    const response = HttpServerResponse.text("ok").pipe(HttpServerResponse.mergeCookies(merged));
    const setCookies = HttpServerResponse.toWeb(response).headers.getSetCookie();

    expect(setCookies).toHaveLength(2);
    const authHeader = setCookies.find((header) =>
      header.startsWith("t3_ide_proxy_auth_3773=grant-token-456"),
    );
    expect(authHeader).toBeDefined();
    expect(authHeader).toContain("SameSite=Lax");
    expect(authHeader).not.toContain("Secure");
    expect(authHeader).not.toContain("Partitioned");
  });
});
