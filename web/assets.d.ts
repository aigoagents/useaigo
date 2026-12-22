// Files esbuild packs into the agent.
declare module "*.html" { const text: string; export default text; }
declare module "*.woff2" { const bytes: Uint8Array; export default bytes; }
declare module "*.md" { const text: string; export default text; }
