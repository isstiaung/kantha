/**
 * Whether this is the online demo (`npm run build:demo`): the app in a visitor's browser on made-up data. Written into the build, so
 * everything behind it is left out of the desktop app.
 */
export const DEMO = import.meta.env.MODE === "demo";

export const DOWNLOAD_URL = "https://github.com/isstiaung/kantha/releases";
