import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
if (process.env.RELAY_CLAUDE_TRANSPORT_BINARY) {
  accessSync(process.env.RELAY_CLAUDE_TRANSPORT_BINARY, constants.X_OK);
} else {
  mkdirSync(path.join(root, "bin"), { recursive: true });
  const result = spawnSync("go", ["build", "-trimpath", "-o", path.join(root, "bin/claude-transport"), "."], {
    cwd: path.join(root, "transport/claude"), stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0" },
  });
  if (result.error || result.status !== 0) {
    console.error("Claude transport build failed. Install Go 1.24+ or set RELAY_CLAUDE_TRANSPORT_BINARY to a prebuilt executable.");
    process.exit(1);
  }
}
