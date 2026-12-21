<script lang="ts" module>
// A few of web-ui's icons (packages/web-ui/src/Icon.svelte), same grid and stroke; copied so
// the window doesn't pull in the whole web-ui package.
const PATHS = {
  photos:
    "M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5zM4 16l4.5-4.5 3.5 3.5 2.5-2.5L20 18M14.5 9h.01",
  messages:
    "M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17h-8l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 5z",
  file: "M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5zM13.5 3.5v5h5",
  mic: "M12 3.5a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1-5 0V6A2.5 2.5 0 0 1 12 3.5zM6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v3.5",
  phone:
    "M8 3.5h8A1.5 1.5 0 0 1 17.5 5v14a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 19V5A1.5 1.5 0 0 1 8 3.5zM11 17.5h2",
  check: "M5 12.5 10 17.5 19 7",
  folder: "M3.5 7A2 2 0 0 1 5.5 5H9l2 2.5h7.5a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z",
  back: "M19 12H5m0 0 6-6m-6 6 6 6",
  right: "M9.5 5.5 16 12l-6.5 6.5",
  key: "M14.5 9.5a4.5 4.5 0 1 1-1.3-3.2M14.5 9.5h7m-2.5 0v3m-2.5-3v2",
  alert: "M12 3.5 21.5 20h-19zM12 10v4.5M12 17.5h.01",
  refresh: "M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4.5H15",
  lock: "M6 11h12v9.5H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3M12 15v2",
  download: "M12 4v11m0 0-4-4m4 4 4-4M5 19.5h14",
};
export type GlyphName = keyof typeof PATHS;
</script>

<script lang="ts">
let { name, size = 20, stroke = 1.8 }: { name: GlyphName; size?: number; stroke?: number } =
  $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={stroke}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d={PATHS[name]} />
</svg>
