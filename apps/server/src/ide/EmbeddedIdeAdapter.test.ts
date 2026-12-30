import { describe, expect, it } from "vite-plus/test";

import { EMBEDDED_IDE_ADAPTERS, getEmbeddedIdeAdapter } from "./EmbeddedIdeAdapter.ts";

describe("EmbeddedIdeAdapter", () => {
  it("registers the VS Code serve-web adapter with expected spawn arguments", () => {
    const adapter = getEmbeddedIdeAdapter("vscode");
    expect(adapter).toBeDefined();
    expect(EMBEDDED_IDE_ADAPTERS.some((entry) => entry.id === "vscode")).toBe(true);

    const spec = adapter!.buildSpawnSpec({
      executable: "/usr/local/bin/code",
      port: 41234,
      token: "secret-token",
      basePath: "/api/ide/proxy/vscode",
    });

    expect(spec.command).toBe("/usr/local/bin/code");
    expect(spec.args).toContain("serve-web");
    expect(spec.args).toContain("--port");
    expect(spec.args).toContain("41234");
    expect(spec.args).toContain("--without-connection-token");
    expect(spec.args).toContain("--server-base-path");
    expect(spec.args).toContain("/api/ide/proxy/vscode");
  });

  it("encodes optional folder in the entry query", () => {
    const adapter = getEmbeddedIdeAdapter("vscode")!;
    expect(adapter.buildEntryQuery({ token: "abc" })).toBe("");
    const withFolder = new URLSearchParams(
      adapter.buildEntryQuery({ token: "abc", folder: "/Users/ido/Documents/code/app" }),
    );
    expect(withFolder.get("folder")).toBe("/Users/ido/Documents/code/app");
  });
});
