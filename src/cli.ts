#!/usr/bin/env node
/**
 * nightsmith CLI — Wave 0 stub.
 *
 * Full command surface (plan • queue • run • status • report • skills •
 * providers • doctor • stop) lands across Waves 1-6. For now: identify
 * ourselves and point at the docs.
 */
const [, , cmd] = process.argv;

if (cmd === "--version" || cmd === "-v") {
  console.log("nightsmith 0.0.1 (wave 0)");
} else {
  console.log(
    [
      "nightsmith — the overnight dev team for solo developers.",
      "",
      "Wave 0 build: core loop + FakeProvider only. Real commands land in",
      "later waves. See https://github.com/Alextechgamer/nightsmith"
    ].join("\n")
  );
}
