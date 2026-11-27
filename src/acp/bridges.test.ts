// node --test src/acp/bridges.test.ts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { sweepStaleTemps } from "./bridges.ts";

test("sweeping removes only install temp dirs older than a day", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridges-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (name: string, ageMs: number) => {
    fs.mkdirSync(path.join(dir, name, "node_modules"), { recursive: true });
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(path.join(dir, name), at, at);
  };
  const day = 24 * 60 * 60 * 1000;
  make(".tmp-crashed", 2 * day);
  make(".tmp-running", 60 * 1000);
  make("0.100.0", 2 * day);

  sweepStaleTemps(dir);

  assert.deepEqual(fs.readdirSync(dir).sort(), [".tmp-running", "0.100.0"]);
});
