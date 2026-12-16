// ESLint for web: Next.js recommended rules (core-web-vitals: accessibility, React hook
// rules, <img> and <a> usage) and TypeScript rules. Runs in CI (pnpm --filter web lint).
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) });

const config = [
  { ignores: [".next/**", "node_modules/**", "next-env.d.ts", "public/**"] },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
];

export default config;
