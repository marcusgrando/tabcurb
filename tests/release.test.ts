import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(await Bun.file(".github/workflows/release.yml").text());

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function releaseStep(jobName: string, stepName: string): string {
  if (!record(workflow) || !record(workflow.jobs)) throw new Error("Missing release jobs");
  const job = workflow.jobs[jobName];
  if (!record(job) || !Array.isArray(job.steps)) throw new Error(`Missing job ${jobName}`);
  const step: unknown = job.steps.find((s: unknown) => record(s) && s.name === stepName);
  if (!record(step) || typeof step.run !== "string") throw new Error(`Missing script for ${stepName}`);
  return step.run;
}

test("publishing a version and refreshing the Sparkle feed both preserve Latest", () => {
  const script = releaseStep("publish-release", "Create GitHub Release");
  for (const exists of [false, true]) {
    const result = Bun.spawnSync(["bash", "-eu", "-c", `
      gh() {
        printf '%s\\n' "$*"
        if [ "$2" = view ]; then
          [ "$3" = sparkle ] || return 1
          return ${exists ? 0 : 1}
        fi
      }
      ${script}
    `], { env: { GITHUB_REPOSITORY: "example/tabcurb", GITHUB_REF_NAME: "v1.2.3", GITHUB_SHA: "abcd" } });
    expect(result.exitCode).toBe(0);
    const calls = result.stdout.toString().trim().split("\n");
    expect(calls[0]).toMatch(/^release create v1\.2\.3 .*--latest=false/);
    if (exists) {
      expect(calls.at(-1)).toMatch(/^release upload sparkle .*appcast\.xml .*--clobber/);
    } else {
      expect(calls.at(-1)).toMatch(/^release create sparkle .*appcast\.xml .*--prerelease .*--latest=false/);
    }
  }
});

test("a feed retry only resumes against the exact release already published", async () => {
  const script = releaseStep("publish-release", "Create GitHub Release");
  const cache = join(homedir(), ".cache", "tabcurb");
  await mkdir(cache, { recursive: true });
  const cwd = await mkdtemp(join(cache, "release-"));
  try {
    await Bun.write(join(cwd, "release-assets/SHA256SUMS.txt"), "original\n");
    for (const checksum of ["original", "changed"]) {
      const result = Bun.spawnSync(["bash", "-eu", "-c", `
        gh() {
          case "$2 $3" in
            "view v1.2.3") echo false ;;
            "download v1.2.3") echo "$CHECKSUM" ;;
            "view sparkle") return 0 ;;
            "upload sparkle") echo refreshed ;;
            *) return 1 ;;
          esac
        }
        ${script}
      `], { cwd, env: { GITHUB_REPOSITORY: "example/tabcurb", GITHUB_REF_NAME: "v1.2.3", CHECKSUM: checksum } });
      expect(result.exitCode === 0).toBe(checksum === "original");
      expect(result.stdout.toString().includes("refreshed")).toBe(checksum === "original");
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the Chrome Web Store gate accepts complete releases and rejects a missing Mac package", async () => {
  const script = releaseStep("publish-chrome-web-store", "Verify matching tag and companion release before CWS submission");
  const tag = `v${(await Bun.file("manifest.json").json()).version}`;
  const assets = [
    "SHA256SUMS.txt", "tabcurb-extension.zip", "tabcurb-host-linux-x86_64", "tabcurb-host-linux-arm64",
    "tabcurb-host-darwin-arm64", "tabcurb-host-darwin-x86_64", "tabcurb-host-windows-x86_64.exe",
    "tabcurb-host-windows-arm64.exe", "tabcurb-host-windows-x86.exe", "tabcurb-install-macos.sh",
    "appcast.xml", "TabCurb-macos.zip",
  ];
  const check = (names: string[]) => Bun.spawnSync(["bash", "-eu", "-c", `
    gh() {
      case "$1 $2" in
        "release view") echo "$FIXTURE" ;;
        "api "*) return 0 ;;
        *) return 1 ;;
      esac
    }
    ${script}
  `], { env: {
    PATH: process.env.PATH, GITHUB_REPOSITORY: "example/tabcurb", GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: tag,
    FIXTURE: JSON.stringify({ isDraft: false, isPrerelease: false, assets: names.map(name => ({ name })) }),
  } });
  const complete = check(assets);
  expect(complete.stderr.toString()).toBe("");
  expect(complete.exitCode).toBe(0);
  const missing = check(assets.filter(name => name !== "TabCurb-macos.zip"));
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain(`Missing release assets on ${tag}: TabCurb-macos.zip`);
});
