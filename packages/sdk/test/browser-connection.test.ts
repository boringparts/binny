import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isBinActionError,
  requirePlaywrightBrowserConnection,
  type BinBrowserConnection,
} from "../src/index.ts";

void describe("requirePlaywrightBrowserConnection", () => {
  void it("returns the connection when protocol and playwrightVersion match", () => {
    const connection: BinBrowserConnection = {
      protocol: "playwright",
      endpoint: "ws://127.0.0.1:41234/playwright",
      playwrightVersion: "1.64.2",
    };

    const validated = requirePlaywrightBrowserConnection(connection, "1.64.2");
    assert.deepEqual(validated, connection);
  });

  void it("throws a locatable BinActionError when playwrightVersion mismatches", () => {
    const connection: BinBrowserConnection = {
      protocol: "playwright",
      endpoint: "ws://127.0.0.1:41234/playwright",
      playwrightVersion: "1.99.0",
    };

    assert.throws(
      () => requirePlaywrightBrowserConnection(connection, "1.64.2"),
      (error: unknown) => {
        assert.ok(isBinActionError(error));
        assert.equal(error.failure.code, "browser_playwright_version_mismatch");
        assert.deepEqual(error.failure.path, ["browser", "playwrightVersion"]);
        assert.equal(error.failure.stage, "connecting-browser");
        assert.equal(error.failure.requiresHuman, false);
        assert.match(error.failure.message, /1\.99\.0/u);
        assert.match(error.failure.message, /1\.64\.2/u);
        return true;
      },
    );
  });

  void it("throws a locatable BinActionError when no browser connection is provided", () => {
    assert.throws(
      () => requirePlaywrightBrowserConnection(undefined, "1.64.2"),
      (error: unknown) => {
        assert.ok(isBinActionError(error));
        assert.equal(error.failure.code, "browser_connection_unavailable");
        assert.deepEqual(error.failure.path, ["browser"]);
        assert.equal(error.failure.stage, "connecting-browser");
        assert.equal(error.failure.requiresHuman, false);
        return true;
      },
    );
  });
});
