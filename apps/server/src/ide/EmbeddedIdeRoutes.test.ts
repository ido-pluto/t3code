import * as Cookies from "effect/http/Cookies";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { describe, expect, it } from "vite-plus/test";

import { buildProxyResponseCookies } from "./EmbeddedIdeRoutes.ts";

describe("buildProxyResponseCookies", () => {
  it("emits separate Set-Cookie headers and preserves raw unencoded slashes in upstream values", () => {
    const upstreamCookies = Cookies.fromSetCookie([
      "vscode-secret-key-path=/api/ide/proxy/vscode/_vscode-cli/mint-key; Domain=127.0.0.1; SameSite=Strict; Path=/",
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
    const secretPathHeader = setCookies.find((header) =>
      header.startsWith("vscode-secret-key-path="),
    );
    expect(secretPathHeader).toBeDefined();
    expect(secretPathHeader).toContain(
      "vscode-secret-key-path=/api/ide/proxy/vscode/_vscode-cli/mint-key;",
    );
    expect(secretPathHeader).not.toContain("%2F");
    expect(secretPathHeader).not.toContain("Domain=");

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

  it("omits Secure/Partitioned and strips Domain on same-origin plain HTTP hosts (Safari compat)", () => {
    const upstreamCookies = Cookies.fromSetCookie([
      "upstream=/raw/path; Domain=127.0.0.1; SameSite=None; Secure; Path=/",
    ]);
    const merged = buildProxyResponseCookies({
      upstreamCookies,
      authCookie: { name: "t3_ide_proxy_auth_3773", value: "grant-token-456" },
      supportsSecurePartitioned: false,
    });

    const response = HttpServerResponse.text("ok").pipe(HttpServerResponse.mergeCookies(merged));
    const setCookies = HttpServerResponse.toWeb(response).headers.getSetCookie();

    expect(setCookies).toHaveLength(2);
    const upstreamHeader = setCookies.find((header) => header.startsWith("upstream=/raw/path;"));
    expect(upstreamHeader).toBeDefined();
    expect(upstreamHeader).toContain("SameSite=Lax");
    expect(upstreamHeader).not.toContain("Secure");
    expect(upstreamHeader).not.toContain("Domain=");

    const authHeader = setCookies.find((header) =>
      header.startsWith("t3_ide_proxy_auth_3773=grant-token-456"),
    );
    expect(authHeader).toBeDefined();
    expect(authHeader).toContain("SameSite=Lax");
    expect(authHeader).not.toContain("Secure");
    expect(authHeader).not.toContain("Partitioned");
  });
});
