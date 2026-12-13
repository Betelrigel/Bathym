import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // lib/maritime-tools.ts reads data/*.json with fs at runtime; make sure Vercel ships them
  // with every function that uses the shared library.
  outputFileTracingIncludes: {
    "/api/**/*": ["./data/*.json"],
  },
};

export default nextConfig;
