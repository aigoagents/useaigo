// Builds the npm package "useaigo" into npm/. Publish it from that folder, never from the repository's root.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.join(import.meta.dirname, "..");
process.chdir(root);
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

// The receiver and the fingerprint of the server's signing key are public and fixed here on purpose: changing either takes a new release.
const AIGO = { site: "https://useaigo.com", chain: "base", payTo: "0xfaBcD149A7CC41c2783587dF1bf57a6E914d360D", identity: "93e549a7411e8517e284a2a375f3c83c6a3643ff7d8a1849cd88736cb41149bf", run: "npx useaigo" };
const used = ["@modelcontextprotocol/sdk", "@nktkas/hyperliquid", "@noble/curves", "@noble/post-quantum", "@x402/evm", "@x402/fetch", "viem", "zod"];

rmSync("npm/dist", { recursive: true, force: true });
rmSync("npm/skill", { recursive: true, force: true });
const common = { bundle: true, platform: "node", format: "esm", target: "node24", external: used, define: { AIGO: JSON.stringify(AIGO) }, loader: { ".html": "text", ".md": "text", ".woff2": "binary" } } as const;
await Promise.all([
  build({ ...common, entryPoints: ["web/agent.ts"], outfile: "npm/dist/cli.js", banner: { js: "#!/usr/bin/env node" } }),
  build({ ...common, entryPoints: ["web/sdk.ts"], outfile: "npm/dist/index.js" }),
]);
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "npm/tsconfig.json"], { stdio: "inherit" });
copyFileSync("npm/dist/types/web/sdk.d.ts", "npm/dist/index.d.ts");
rmSync("npm/dist/types", { recursive: true });
mkdirSync("npm/skill/aigo", { recursive: true });
copyFileSync("web/SKILL.md", "npm/skill/aigo/SKILL.md");
const fonts = ["hanken-grotesk", "newsreader"].map((f) => `${f}\n\n${readFileSync(`node_modules/@fontsource-variable/${f}/LICENSE`, "utf8")}`);
writeFileSync("npm/FONT-LICENSES.txt", `Fonts inside dist/cli.js, used on the Guard page.\n\n${fonts.join("\n\n")}`);

// Exact versions, the ones the tests ran with.
const pkg = read("npm/package.json");
pkg.dependencies = Object.fromEntries(used.map((name) => [name, read(`node_modules/${name}/package.json`).version]));
writeFileSync("npm/package.json", `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`Built useaigo ${pkg.version}`);
