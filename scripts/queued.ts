import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// One host-local runner can coordinate independent clones and repositories.
// The runner sets LOCAL_VALIDATION_ACTIVE so nested scripts inherit the same turn.
const config = join(homedir(), ".config/validation-queue");
const env = process.env;
const args = process.argv.slice(2);
if (!env["CI"] && env["LOCAL_VALIDATION_ACTIVE"] !== "1" && existsSync(config)) {
  env["LOCAL_VALIDATION_QUEUE_DIR"] = join(config, "jobs");
  env["LOCAL_VALIDATION_JOB"] = env["npm_lifecycle_event"] ?? args[0] ?? "validation";
  args.unshift(process.execPath, join(config, "runner.ts"));
}

const command = args[0] && Bun.which(args[0]);
if (!command) throw new Error(`Cannot find validation command: ${args[0]}`);
if (process.execve) process.execve(command, args, env);
const child = Bun.spawn(args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
