// The sample product templates/cloud-run/ is rendered for (render.test.ts).
import type { RenderInput } from "../src/render.js";

export const SAMPLE: RenderInput = {
  defaultBranch: "main",
  prodProject: "example-prod",
  config: {
    service: "example",
    region: "us-central1",
    image: "us-central1-docker.pkg.dev/example-prod/app/example",
  },
};
