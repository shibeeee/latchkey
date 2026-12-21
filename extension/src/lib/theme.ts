// The colours from static/ui.css, for the controls drawn on web pages, which can't load that file.
export type Theme = Record<"bg" | "ink" | "muted" | "line" | "strong" | "accent" | "on-accent" | "bad", string>;

export const LIGHT: Theme = { bg: "#faf9f5", ink: "#1f1e1b", muted: "#66635b", line: "#e4e0d6", strong: "#8d897e", accent: "#a94f30", "on-accent": "#ffffff", bad: "#a63a2c" };
export const DARK: Theme = { bg: "#1f1e1c", ink: "#f2f0ea", muted: "#aeaaa0", line: "#3b3935", strong: "#837f75", accent: "#d98a68", "on-accent": "#1f1e1b", bad: "#e58a7b" };

export const KEY_ICON = "M11.75 12a4.25 4.25 0 1 1-8.5 0a4.25 4.25 0 0 1 8.5 0H21.5v3.75M17 12v2.75";
