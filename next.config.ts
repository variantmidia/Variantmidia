import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      {
        source: "/preview/lucio-pontes",
        destination: "/preview/lucio-pontes/index.html",
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/preview/lucio-pontes/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ];
  },
};

export default nextConfig;
