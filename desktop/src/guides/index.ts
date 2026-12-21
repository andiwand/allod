import { androidGuides } from "./android.ts";
import { iphoneGuides } from "./iphone.ts";

export const guides = [...androidGuides, ...iphoneGuides];
export type { Check, Guide, Hint, Step } from "./types.ts";
