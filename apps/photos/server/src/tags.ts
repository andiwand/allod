// Tags from what a file says about itself: no model needed. Picture tags (people, animal, …)
// come from a model in the server; see "Automatic tags" in spec/photos.md.

import type { Origin } from "./types.ts";

/** Tags Allod gives by rules, and those a model can give. */
export const META_TAGS = ["phone", "camera", "screenshot", "internet", "video"] as const;

const PHONE =
  /\b(iphone|ipad|pixel|galaxy|oneplus|xiaomi|redmi|poco|huawei|honor|oppo|vivo|realme|motorola|moto [a-z]|nokia|xperia|fairphone|nothing phone|lg-[a-z]|htc)\b|^(samsung )?sm-[a-z]\d/i;

export function isPhone(device: string): boolean {
  return PHONE.test(device);
}

/** The tags a file's camera, origin and kind give it. */
export function metaTags(input: {
  device?: string;
  origin: Origin;
  kind: "photo" | "video";
}): string[] {
  const tags: string[] = [];
  if (input.device) tags.push(isPhone(input.device) ? "phone" : "camera");
  if (input.origin === "screenshot") tags.push("screenshot");
  if (input.origin === "download") tags.push("internet");
  if (input.kind === "video") tags.push("video");
  return tags;
}

/**
 * A model's score for a tag: from SURE up it is applied, between ASK and SURE the user is asked.
 * CLIP's scores are shares of one whole over all tags' phrases, so a clear subject gets ~0.5+.
 */
export const SURE = 0.45;
export const ASK = 0.25;
