import type { NextConfig } from "next";

const isCloudflareBuild = process.env.CLOUDFLARE_BUILD === '1';
const authServerUrl = (process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:4032').replace(/\/$/, '');

const nextConfig: NextConfig = isCloudflareBuild
  ? {
      output: 'export',
      images: {
        unoptimized: true,
      },
    }
  : {
      async rewrites() {
        return [
          {
            source: '/api/auth/:path*',
            destination: `${authServerUrl}/:path*`,
          },
        ];
      },
      async headers() {
        return [
          {
            source: '/sw.js',
            headers: [
              { key: 'Service-Worker-Allowed', value: '/' },
              { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
            ],
          },
        ];
      },
    };

export default nextConfig;
