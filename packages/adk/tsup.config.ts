import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { defineConfig } from "tsup";

// The CJS sourcemaps name the generated file itself by its absolute build
// path (in "sources" and "file"); keep only the file name so published maps
// carry no local path.
function stripMapPaths(dir: string) {
  const local = (p: unknown) =>
    typeof p === "string" && isAbsolute(p) ? basename(p) : p;
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    if (!name.endsWith(".map")) continue;
    const path = join(dir, name);
    const map = JSON.parse(readFileSync(path, "utf8"));
    map.file = local(map.file);
    map.sources = map.sources?.map(local);
    writeFileSync(path, JSON.stringify(map));
  }
}

const entry = ["src/**/*.ts", "!src/**/*.test.ts"];

export default defineConfig([
  {
    entry,
    format: "esm",
    outDir: "dist/esm",
    dts: true, // Generate .d.ts files only for the ESM build
    sourcemap: true,
    clean: ["dist/esm", "dist/cjs"], // Clean both output folders before building
    splitting: true,
    shims: true,
  },
  {
    entry,
    format: "cjs",
    outDir: "dist/cjs",
    sourcemap: true,
    onSuccess: async () => stripMapPaths("dist/cjs"),
    splitting: true,
    shims: true,
  },
]);
