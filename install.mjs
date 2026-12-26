#!/usr/bin/env node
// Backwards-compatible entry point for users who installed directly from a checkout.
import { main } from "./skills/grill-by-jev/scripts/setup.mjs";

main(true).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
