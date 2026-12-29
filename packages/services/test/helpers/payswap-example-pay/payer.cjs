// Test operator only. The ledger location is determined by the build pin and profile.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { payerCommand, validProfile } = require("./example-pay.cjs");
try {
  const [profile, ...args] = process.argv.slice(2);
  if (!/^[AB]$/.test(profile ?? "") || !process.env.APPDATA || !path.isAbsolute(process.env.APPDATA)) {
    throw new Error("Use node payer.cjs A list, A pay <reference> 300.00 or A drop-next. Use B for the second profile.");
  }
  const pin = fs.readFileSync(path.join(__dirname, "profile-name.txt"), "utf8").trim();
  if (!validProfile.test(pin)) throw new Error("Wrong conformance build");
  const result = payerCommand(path.join(process.env.APPDATA, pin, profile), args);
  process.stdout.write(JSON.stringify({ simulated: true, profile, ...result }, null, 2) + "\n");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
