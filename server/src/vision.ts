// A model that runs on this server and looks at pictures: CLIP (via transformers.js and ONNX
// Runtime). One look gives a picture's tags and its vector for search by text; a search phrase
// gives a vector in the same space. The model is downloaded once, into the config folder, the
// first time it is needed; nothing about the photos leaves the server. See "Automatic tags" and
// "Search" in spec/photos.md.

import { join } from "node:path";

export interface Vision {
  /** Which model made the vectors: vectors of different models can't be compared. */
  readonly model: string;
  /**
   * A picture (a file path, or its bytes: a decrypted thumbnail, held in memory only): its score
   * per tag (0 to 1) and its vector (unit length).
   */
  look(
    image: string | Uint8Array,
  ): Promise<{ scores: Record<string, number>; vector: Float32Array }>;
  /** A search phrase's vector (unit length), comparable with pictures' vectors. */
  text(query: string): Promise<Float32Array>;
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
/** CLIP's temperature: its logits are 100 × the cosine similarity. */
const LOGIT_SCALE = 100;

function unit(data: ArrayLike<number>, from: number, size: number): Float32Array {
  const v = new Float32Array(size);
  let n = 0;
  for (let i = 0; i < size; i++) {
    v[i] = data[from + i] as number;
    n += (v[i] as number) ** 2;
  }
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < size; i++) v[i] = (v[i] as number) / n;
  return v;
}

/**
 * CLIP on this server; loads the model (and downloads it on first use) when first asked. The
 * model takes a picture and phrases together: for a picture the phrases are the tags', for a
 * search phrase the picture is a blank one (only the text side's result is used).
 */
export function clipVision(configDir: string): Vision {
  type Model = (inputs: Record<string, unknown>) => Promise<{
    image_embeds: { data: Float32Array; dims: number[] };
    text_embeds: { data: Float32Array; dims: number[] };
  }>;
  let loaded:
    | Promise<{
        model: Model;
        tokens: (texts: string[]) => Record<string, unknown>;
        pixels: (image: string | Uint8Array) => Promise<Record<string, unknown>>;
        blank: Record<string, unknown>;
      }>
    | undefined;
  const load = () => {
    loaded ??= (async () => {
      const t = await import("@huggingface/transformers");
      t.env.cacheDir = join(configDir, "models");
      const [model, tokenizer, processor] = await Promise.all([
        t.CLIPModel.from_pretrained(MODEL, { dtype: "q8" }),
        t.AutoTokenizer.from_pretrained(MODEL),
        t.AutoProcessor.from_pretrained(MODEL),
      ]);
      const pixels = async (image: string | Uint8Array) =>
        (await processor(
          typeof image === "string"
            ? await t.RawImage.read(image)
            : await t.RawImage.fromBlob(new Blob([image as Uint8Array<ArrayBuffer>])),
        )) as Record<string, unknown>;
      const blank = (await processor(
        new t.RawImage(new Uint8ClampedArray(224 * 224 * 3), 224, 224, 3),
      )) as Record<string, unknown>;
      return {
        model: model as unknown as Model,
        tokens: (texts: string[]) =>
          tokenizer(texts, { padding: true, truncation: true }) as Record<string, unknown>,
        pixels,
        blank,
      };
    })();
    loaded.catch(() => (loaded = undefined));
    return loaded;
  };
  const phrases = Object.values(VISION_TAGS).flat();
  const tagOf = Object.entries(VISION_TAGS).flatMap(([tag, list]) => list.map(() => tag));

  return {
    model: `${MODEL}:q8`,
    async look(image) {
      const m = await load();
      const out = await m.model({ ...m.tokens(phrases), ...(await m.pixels(image)) });
      const size = out.image_embeds.dims.at(-1) as number;
      const vector = unit(out.image_embeds.data, 0, size);
      // The tags: a softmax over every phrase (as CLIP's zero-shot classification does), summed
      // per tag.
      const logits = phrases.map((_, i) => {
        const text = unit(out.text_embeds.data, i * size, size);
        let dot = 0;
        for (let k = 0; k < size; k++) dot += (text[k] as number) * (vector[k] as number);
        return LOGIT_SCALE * dot;
      });
      const max = Math.max(...logits);
      const exp = logits.map((l) => Math.exp(l - max));
      const sum = exp.reduce((a, b) => a + b, 0);
      const scores: Record<string, number> = {};
      exp.forEach((e, i) => {
        const tag = tagOf[i] as string;
        scores[tag] = (scores[tag] ?? 0) + e / sum;
      });
      for (const tag of Object.keys(scores))
        scores[tag] = Math.round((scores[tag] as number) * 1000) / 1000;
      return { scores, vector };
    },
    async text(query) {
      const m = await load();
      const out = await m.model({ ...m.tokens([query]), ...m.blank });
      const size = out.text_embeds.dims.at(-1) as number;
      return unit(out.text_embeds.data, 0, size);
    },
  };
}
