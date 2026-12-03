// The sample product the committed files under templates/gce-vm-pull/ are rendered for (render.test.ts).
import type { RenderInput } from "../src/render.js";

export const SAMPLE: RenderInput = {
  product: "example",
  repo: "example-owner/example",
  defaultBranch: "main",
  config: {
    healthUrl: "https://app.example.com/api/health",
    bucket: "example-prod-example-releases",
    signingKey: "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing/cryptoKeyVersions/1",
    pqSigningKey: "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing-slhdsa/cryptoKeyVersions/1",
    build: { nodeVersion: "24", scripts: ["build", "build:server"], pack: ["dist"] },
    entrypoint: "dist/server/index.js",
    port: 3000,
  },
};
