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

test("only newer releases advance Latest and no release rewrites the Sparkle migration feed", async () => {
  const script = releaseStep("publish-release", "Create GitHub Release");
  const cache = join(homedir(), ".cache", "tabcurb");
  await mkdir(cache, { recursive: true });
  const cwd = await mkdtemp(join(cache, "release-"));
  try {
    await Bun.write(join(cwd, "release-assets/SHA256SUMS.txt"), "original\n");
    await Bun.write(join(cwd, "release-assets/appcast.xml"), "signed feed");
    for (const { checksum, latest, promote } of [
      { checksum: "missing", latest: "v1.2.2", promote: true },
      { checksum: "missing", latest: "v1.2.10", promote: false },
      { checksum: "missing", latest: "none", promote: true },
      { checksum: "missing", latest: "unavailable" },
      { checksum: "original", latest: "v1.2.3" },
      { checksum: "original", latest: "v1.3.0" },
      { checksum: "changed", latest: "v1.2.3" },
    ]) {
      const result = Bun.spawnSync(["bash", "-eu", "-c", `
        gh() {
          echo "$*" >> calls
          case "$2 $3" in
            "view v1.2.3") [ "$CHECKSUM" != missing ] || return 1; echo false ;;
            "view --repo") [[ "$LATEST" = v* ]] || return 1; echo "$LATEST" ;;
            "list --repo") if [ "$LATEST" = none ]; then echo 0; else echo 1; fi ;;
            "download v1.2.3") echo "$CHECKSUM" ;;
            "create v1.2.3") return 0 ;;
            *) return 1 ;;
          esac
        }
        : > calls
        ${script}
      `], { cwd, env: {
        PATH: process.env.PATH, GITHUB_REPOSITORY: "example/tabcurb", GITHUB_REF_NAME: "v1.2.3",
        CHECKSUM: checksum, LATEST: latest,
      } });
      expect(result.exitCode === 0).toBe(checksum !== "changed" && latest !== "unavailable");
      const calls = (await Bun.file(join(cwd, "calls")).text()).trim().split("\n");
      expect(calls[0]).toStartWith("release view v1.2.3 ");
      if (latest === "unavailable") {
        expect(calls).toHaveLength(3);
        expect(calls[2]).toStartWith("release list --repo example/tabcurb ");
      } else if (checksum === "missing") {
        expect(calls).toHaveLength(latest === "none" ? 4 : 3);
        expect(calls[1]).toStartWith("release view --repo example/tabcurb ");
        expect(calls.at(-1)).toStartWith("release create v1.2.3 ");
        expect(calls.at(-1)).toContain("release-assets/appcast.xml");
        expect(calls.at(-1)).toContain(`--latest=${promote}`);
      } else {
        expect(calls).toHaveLength(2);
        expect(calls[1]).toStartWith("release download v1.2.3 ");
      }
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
