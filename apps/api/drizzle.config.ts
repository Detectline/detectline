import { config } from "dotenv";
import { defineConfig } from "drizzle-kit";

// Read the .env file at the repository root (the command runs from apps/api)
config({ path: "../../.env" });

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
