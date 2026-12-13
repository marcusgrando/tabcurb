import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

for (const installer of ["install.sh", "native-host/install.sh"]) {
  test.skipIf(process.platform !== "linux")(`${installer} removes installed files and preserves nested backups`, async () => {
    const cache = path.join(homedir(), ".cache", "tabcurb");
    await mkdir(cache, { recursive: true });
    const home = await mkdtemp(path.join(cache, "uninstall-"));
    try {
      const config = path.join(home, ".config/tabcurb");
      const app = path.join(home, ".local/share/tabcurb");
      const files = [config + "/host.json", app + "/tabcurb-host", app + "/extension/manifest.json"];
      const backups = [config, app, app + "/extension"].map(dir => dir + "/backup/devices/profile/index.json");
      for (const file of [...files, ...backups]) await Bun.write(file, "{}");
      const result = Bun.spawnSync(["bash", installer, "--uninstall", "--yes"], {
        env: { HOME: home, PATH: "/usr/bin:/bin" },
      });
      expect(result.exitCode).toBe(0);
      for (const file of backups) expect(await Bun.file(file).text()).toBe("{}");
      for (const file of files) expect(await Bun.file(file).exists()).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}
