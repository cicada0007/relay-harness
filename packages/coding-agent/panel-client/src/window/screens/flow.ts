/**
 * The first run's order (D-82): sign in, connect an AI, about you, the idea. A step already done is passed over. The
 * order is `core/window/first-run.ts`, which the terminal's first run walks too (D-86).
 */

export { afterSignIn, afterWelcome, beforeAbout, nameOf } from "../../../../src/core/window/first-run.js";
