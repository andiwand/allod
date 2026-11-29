// Picture tags from a model that runs on this server: CLIP (zero-shot image classification via
// transformers.js and ONNX Runtime). The model is downloaded once, into the config folder, the
// first time tags are made; nothing about the photos leaves the server. See "Automatic tags" in
// spec/photos.md.

import { join } from "node:path";

/** Scores a picture (a file path) per tag, 0 to 1. */
export interface Tagger {
  score(image: string): Promise<Record<string, number>>;
}

/** Each tag and the phrases CLIP compares the picture with; a tag's score is the sum of them. */
export const VISION_TAGS: Record<string, string[]> = {
  people: [
    "a photo of people",
    "a portrait of a person",
    "a group photo of friends or family",
    "a selfie",
  ],
  animal: ["a photo of an animal", "a photo of a pet dog or cat", "a photo of a bird"],
  landscape: [
    "a landscape photo",
    "a photo of mountains",
    "a photo of the sea or a lake",
    "a photo of a beach",
  ],
  city: ["a photo of a city street", "a photo of buildings"],
  plant: ["a photo of flowers", "a photo of plants in a garden"],
  food: ["a photo of food", "a photo of a meal on a plate", "a photo of drinks"],
  document: ["a photo of a document", "a scanned page with text", "a photo of a receipt"],
  meme: ["a meme with text over a picture", "an internet meme"],
  internet: ["a screenshot of a website or an app", "a graphic shared on social media"],
  vehicle: ["a photo of a car", "a photo of a train or a plane", "a photo of a bicycle"],
  art: ["a painting", "a drawing or a sketch"],
  night: ["a photo taken at night"],
  sport: ["a photo of people doing sports"],
};

const MODEL = "Xenova/clip-vit-base-patch32";

/** The CLIP tagger; loads the model (and downloads it on first use) when first asked. */
export function clipTagger(configDir: string): Tagger {
  type Classify = (image: string, labels: string[]) => Promise<{ label: string; score: number }[]>;
  let classify: Promise<Classify> | undefined;
  const labels = Object.values(VISION_TAGS).flat();
  const tagOf = new Map(
    Object.entries(VISION_TAGS).flatMap(([tag, phrases]) => phrases.map((p) => [p, tag])),
  );
  return {
    async score(image) {
      classify ??= (async () => {
        const { env, pipeline } = await import("@huggingface/transformers");
        env.cacheDir = join(configDir, "models");
        return (await pipeline("zero-shot-image-classification", MODEL, {
          dtype: "q8",
        })) as unknown as Classify;
      })();
      const results = await (await classify)(image, labels);
      const scores: Record<string, number> = {};
      for (const { label, score } of results) {
        const tag = tagOf.get(label);
        if (tag) scores[tag] = (scores[tag] ?? 0) + score;
      }
      for (const tag of Object.keys(scores))
        scores[tag] = Math.round((scores[tag] as number) * 1000) / 1000;
      return scores;
    },
  };
}
