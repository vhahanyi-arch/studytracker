import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  // Explicitly pin the workspace root. Without this, Next.js can misdetect
  // it by walking up to a sibling project's leftover pnpm config file in
  // the parent folder, which caused a "multiple lockfiles" warning and may
  // have been contributing to path-resolution issues for native modules.
  turbopack: {
    root: path.resolve("."),
  },
  // @napi-rs/canvas ships a compiled native binary (js-binding.js), which
  // cannot be bundled into an ESM chunk the way pure-JS packages can.
  // Without this, Turbopack fails the build with "non-ecmascript placeable
  // asset" when it tries to bundle it anyway. pdfjs-dist is included too as
  // a defensive measure alongside the worker-registration fix in
  // lib/physics-exam-extraction.ts -- this class of PDF-processing library
  // has been observed needing both mitigations together on Vercel.
  serverExternalPackages: ["@napi-rs/canvas", "pdfjs-dist"],
  // Which Vercel environment built this, for the notice previews show
  // (VERCEL_ENV is set at build time on Vercel; empty elsewhere).
  env: {
    NEXT_PUBLIC_DEPLOY_ENV: process.env.VERCEL_ENV ?? "",
  },
  // Turbopack keeps compiled output in .next/cache between builds, and Vercel
  // carries .next/cache from one deployment to the next. On 2026-09-23 that
  // shipped a production build of be89854 serving the previous deploy's
  // stylesheet -- same content-hashed filename, same byte count -- even though
  // globals.css had changed, and CI plus a READY deployment both reported
  // success. Compiling from source every time costs build time; a deploy that
  // silently ships old code costs far more. Vercel's dependency cache is
  // untouched, so installs stay fast.
  experimental: {
    turbopackFileSystemCacheForBuild: false,
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
  // One canonical address. Clerk binds a production instance to a single
  // domain and its cookies only work there, so anyone arriving on the
  // *.vercel.app address would be unable to sign in once that move happens.
  //
  // Deliberately NOT permanent: a 308 is cached hard by browsers, and undoing
  // one means asking people to clear site data. Switch to permanent: true once
  // studytrack.win has proven itself.
  //
  // Only the two production aliases are matched. Preview deployments keep
  // their own generated hostnames so they stay reachable.
  async redirects() {
    const canonical = "https://studytrack.win";
    return ["studytrack-cambridge-planner.vercel.app", "studytrack-cambridge-planner-mo-0b56.vercel.app"].map(
      (host) => ({
        source: "/:path*",
        has: [{ type: "host" as const, value: host }],
        destination: `${canonical}/:path*`,
        permanent: false,
      }),
    );
  },
};

export default nextConfig;
