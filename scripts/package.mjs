import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const pluginJsonPath = path.join(root, "plugin.json");
const pluginMeta = JSON.parse(fs.readFileSync(pluginJsonPath, "utf-8"));

const name = pluginMeta.name || "agy-usage-panel";
const version = pluginMeta.version || "0.1.0";

const requiredFiles = [
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "assets/logo.svg",
  "dist/app.html",
  "dist/server.mjs",
];

for (const rel of requiredFiles) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing required runtime file: ${rel}. Run "npm run build" first.`);
  }
}

const releaseDir = path.join(root, "release");
const stagingRoot = path.join(releaseDir, ".staging");
const pkgDir = path.join(stagingRoot, name);
const zipName = `${name}-v${version}.zip`;
const zipPath = path.join(releaseDir, zipName);

fs.rmSync(stagingRoot, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(pkgDir, { recursive: true });

for (const rel of requiredFiles) {
  const src = path.join(root, rel);
  const dst = path.join(pkgDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

try {
  if (process.platform === "win32") {
    const psCmd = `Compress-Archive -LiteralPath '${pkgDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
    execFileSync("powershell", ["-NoProfile", "-Command", psCmd], { stdio: "inherit" });
  } else {
    execFileSync("zip", ["-r", "-q", zipPath, name], {
      cwd: stagingRoot,
      stdio: "inherit",
    });
  }
} finally {
  fs.rmSync(stagingRoot, { recursive: true, force: true });
}

const sizeBytes = fs.statSync(zipPath).size;
console.log(`Packaged ${zipPath} (${(sizeBytes / 1024).toFixed(1)} KB)`);
