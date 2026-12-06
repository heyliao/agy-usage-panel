import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-build-"));
const testOut = path.join(outDir, "quota-audit.test.mjs");

try {
  await esbuild.build({
    entryPoints: ["tests/quota-audit.test.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: testOut,
    external: ["node:*"],
    logLevel: "silent",
  });

  execFileSync(process.execPath, ["--no-warnings", "--test", testOut], {
    stdio: "inherit",
    cwd: process.cwd(),
  });
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
