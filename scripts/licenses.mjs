import { mkdir, readdir, copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";

const pkg = JSON.parse(await readFile("package.json", "utf8"));
await mkdir("public/licenses", { recursive: true });
for (const dep of Object.keys(pkg.dependencies ?? {})) {
  const dir = join("node_modules", dep),
    names = await readdir(dir);
  const license = names.find((name) => /^licen[cs]e(?:\.|$)/i.test(name));
  if (!license) throw new Error(`Missing license: ${dep}`);
  await copyFile(
    join(dir, license),
    join("public/licenses", dep.replace("/", "_") + ".txt"),
  );
}
