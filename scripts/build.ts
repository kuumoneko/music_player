import { resolve } from "node:path";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";

const root = resolve(import.meta.dir, "..");
const dev = process.argv.includes("--dev");

// --- 4.1: jsdom is a DOM-polyfill library that cannot be meaningfully bundled.
// Mark it external and ship its tree alongside the bundle.
const EXTERNAL_PKGS = ["jsdom"];

function copyTree(src: string, dst: string) {
  if (!existsSync(dst)) mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const srcPath = resolve(src, entry.name);
    const dstPath = resolve(dst, entry.name);
    if (entry.isDirectory()) {
      copyTree(srcPath, dstPath);
    } else {
      copyFileSync(srcPath, dstPath);
    }
  }
}

// Build result tracking for metrics (used by 4.3).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Bun.build() returns Promise<Bun.BuildOutput>
let buildResult: any;

try {
  // Attempt a normal Bun.build. If jsdom causes issues, it's already in externals.
  buildResult = await Bun.build({
    entrypoints: [resolve(root, "src", "bun", "index.ts")],
    target: "bun",
    outdir: resolve(root, "build"),
    naming: "backend.js",
    minify: !dev,
    sourcemap: dev ? "none" : "linked",
    external: EXTERNAL_PKGS,
  });
} catch {
  // Fallback: mark everything under node_modules as external and retry.
  buildResult = await Bun.build({
    entrypoints: [resolve(root, "src", "bun", "index.ts")],
    target: "bun",
    outdir: resolve(root, "build"),
    naming: "backend.js",
    minify: !dev,
    sourcemap: dev ? "none" : "linked",
    external: ["*"],
  });
  console.warn(
    "[build] Full-external fallback applied due to previous failure."
  );
}

for (const log of buildResult.logs) console.error(log);
if (!buildResult.success) process.exit(1);

// --- Copy external node_modules trees into build/ ---
// This ensures the bundled backend can resolve `import ... from "jsdom"` at runtime.
const buildNodeModules = resolve(root, "build", "node_modules");
if (existsSync(resolve(root, "node_modules"))) {
  mkdirSync(buildNodeModules, { recursive: true });
  for (const pkg of EXTERNAL_PKGS) {
    const srcPkg = resolve(root, "node_modules", pkg);
    const dstPkg = resolve(buildNodeModules, pkg);
    if (existsSync(srcPkg)) {
      copyTree(srcPkg, dstPkg);
      console.info(`[build] Copied external package: ${pkg}`);
    }
  }
}

// --- Native DLLs ---
const binDir = resolve(root, "build", "bin");
rmSync(binDir, { recursive: true, force: true });
mkdirSync(binDir, { recursive: true });
for (const file of readdirSync(resolve(root, "bin")).filter((f) => f !== ".git")) {
  copyFileSync(resolve(root, "bin", file), resolve(binDir, file));
  // The dev backend runs with cwd = build/ (BunHostService.ResolveDevProcessInfo),
  // and src/bun/index.ts resolves APP_ROOT from the cwd before dlopen'ing
  // libmpv/avcodec/avformat from it - so the DLLs must sit in build/ itself.
  copyFileSync(resolve(root, "bin", file), resolve(root, "build", file));
}

// --- 4.3: Bundle size & cold-start metrics ---
const backendJsPath = resolve(root, "build", "backend.js");
const bundleSizeBytes = statSync(backendJsPath).size;
const bundleSizeKb = Math.round(bundleSizeBytes / 1024);
console.info(`[metrics] backend.js: ${bundleSizeKb} KB (${bundleSizeBytes} bytes)`);
// Cold-start is logged for reference; actual measurement requires a live process
// (the backend starts mpv + WS server which are non-trivial to time in isolation).
console.info("[metrics] cold-start: manual verification required (Phase 7.3)");

console.info("Backend bundle written to build/backend.js (native DLLs copied to build/bin/ and build/).");
process.exit(0);
