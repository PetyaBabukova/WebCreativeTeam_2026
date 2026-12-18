import type { NextConfig } from "next";
import { canonicalRedirects, loginRewrites } from "./lib/routing";
const config: NextConfig = {
  poweredByHeader: false,
  experimental: { globalNotFound: true },
  async redirects() { return canonicalRedirects; },
  async rewrites() { return loginRewrites; },
};
export default config;
