import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** The shell script of a workflow step, as GitHub Actions runs it. */
function stepScript(name: string): string {
  const yaml = readFileSync(join(import.meta.dirname, "../.github/workflows/release.yml"), "utf8").replace(/\r\n/g, "\n");
  const start = yaml.indexOf("run: |\n", yaml.indexOf(`- name: ${name}`)) + "run: |\n".length;
  const lines: string[] = [];
  for (const line of yaml.slice(start).split("\n")) {
    if (line && !line.startsWith("          ")) break;
    lines.push(line.slice(10));
  }
  return lines.join("\n");
}

/** Runs the publish step with stand-ins for `gh` and `curl`; `uploadStatus` is what uploading manifest.json answers. */
function publish(uploadStatus: string): { ok: boolean; calls: string; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "release-step-"));
  try {
    writeFileSync(join(dir, "step.sh"), stepScript("Publish the release"));
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/sh\necho "gh $*" >> "${dir}/calls"\ncase "$*" in\n  *"-X PATCH"*) exit 0;;\n  *"releases -f tag_name"*) echo 77; exit 0;;\nesac\nexit 3\n`,
    );
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/sh\necho "curl" >> "${dir}/calls"\ncase "$*" in *manifest.json*) printf "${uploadStatus}"; exit 0;; esac\nprintf 201\n`,
    );
    writeFileSync(join(dir, "calls"), "");
    chmodSync(join(dir, "gh"), 0o755);
    chmodSync(join(dir, "curl"), 0o755);
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "latest", SHA: "tested", VERSION: "1.2.3", PRERELEASE: "false" };
    try {
      const output = execFileSync("bash", ["-e", join(dir, "step.sh")], { env, encoding: "utf8", stdio: "pipe" });
      return { ok: true, calls: readFileSync(join(dir, "calls"), "utf8"), output };
    } catch (error) {
      return { ok: false, calls: readFileSync(join(dir, "calls"), "utf8"), output: String((error as { stdout?: string }).stdout ?? "") };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs the version check in a clone whose manifest says 1.2.3, with main at `latest`. `drafts` is what GitHub lists for 1.2.3.
 * With `placeholder`, the commit has src/placeholder.ts, and main has deleted it since.
 */
function check(event: string, drafts: string, latest = "1.2.3", placeholder = false): { ok: boolean; result: string; output: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "release-check-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" });
  try {
    const origin = join(dir, "origin");
    const clone = join(dir, "clone");
    const commit = (version: string) => {
      writeFileSync(join(origin, "manifest.json"), JSON.stringify({ version }));
      git(origin, "add", ".");
      git(origin, "commit", "--allow-empty", "-m", version);
    };
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    if (placeholder) {
      mkdirSync(join(origin, "src"));
      writeFileSync(join(origin, "src/placeholder.ts"), "");
    }
    commit("1.2.3");
    git(dir, "clone", "-q", origin, clone);
    rmSync(join(origin, "src"), { recursive: true, force: true });
    commit(latest);
    writeFileSync(join(dir, "step.sh"), stepScript("Check the version can be released from this commit"));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "gh $*" >> "${dir}/calls"\nprintf '${drafts}'\n`);
    chmodSync(join(dir, "gh"), 0o755);
    writeFileSync(join(dir, "calls"), "");
    writeFileSync(join(dir, "out"), "");
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: join(dir, "out") };
    let ok = true;
    let output: string;
    try {
      output = execFileSync("bash", ["-e", join(dir, "step.sh")], { cwd: clone, env, encoding: "utf8", stdio: "pipe" });
    } catch (error) {
      ok = false;
      output = String((error as { stdout?: string }).stdout ?? "");
    }
    return { ok, result: readFileSync(join(dir, "out"), "utf8"), output, calls: readFileSync(join(dir, "calls"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// release.yml runs on ubuntu-latest only; skip the bash stub execution on Windows.
describe.skipIf(process.platform === "win32")("release workflow publish step", () => {
  it("publishes the draft once every file uploaded with 201", () => {
    const run = publish("201");
    expect(run.ok).toBe(true);
    expect(run.calls).toContain("-X PATCH repos/o/r/releases/77 -F draft=false");
  });

  it("never publishes a draft whose upload was redirected or failed", () => {
    for (const status of ["307", "500"]) {
      const run = publish(status);
      expect(run.ok).toBe(false);
      expect(run.calls).not.toContain("PATCH");
      expect(run.output).toContain(`got ${status}, not 201`);
    }
  });

  it("releases the tested commit", () => {
    expect(publish("201").calls).toContain("target_commitish=tested");
  });
});

describe.skipIf(process.platform === "win32")("release workflow version check", () => {
  it("releases an unpublished version, by itself or by hand", () => {
    for (const event of ["workflow_run", "workflow_dispatch"]) {
      expect(check(event, "")).toMatchObject({ ok: true, result: "version=1.2.3\nrelease=true\n" });
    }
  });

  it("does nothing by itself for a published version, and refuses it by hand", () => {
    expect(check("workflow_run", "false\\n")).toMatchObject({ ok: true, result: "release=false\n" });
    expect(check("workflow_dispatch", "false\\n")).toMatchObject({ ok: false, result: "" });
  });

  it("does nothing by itself for a version main has moved past", () => {
    const run = check("workflow_run", "", "1.2.4");
    expect(run).toMatchObject({ ok: true, result: "release=false\n" });
    expect(run.output).toContain("main is at 1.2.4 now");
  });

  it("releases nothing while the book views are placeholders, and refuses it by hand", () => {
    const automatic = check("workflow_run", "", "1.2.3", true);
    expect(automatic).toMatchObject({ ok: true, result: "release=false\n", calls: "" });
    expect(automatic.output).toMatch(/^::notice::.*placeholder/);
    const manual = check("workflow_dispatch", "", "1.2.3", true);
    expect(manual).toMatchObject({ ok: false, result: "", calls: "" });
    expect(manual.output).toMatch(/^::error::.*src\/placeholder\.ts/);
  });

  it("refuses a version with a leftover draft", () => {
    expect(check("workflow_run", "true\\n")).toMatchObject({ ok: false, result: "" });
  });
});

describe("release workflow trigger", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../.github/workflows/release.yml"), "utf8").replace(/\r\n/g, "\n");

  it("runs only for a passing Test of this repository's main", () => {
    expect(yaml).toContain("  workflow_run:\n    workflows: [Test]\n    types: [completed]\n    branches: [main]\n");
    expect(yaml).toContain("github.event.workflow_run.conclusion == 'success' &&");
    expect(yaml).toContain("github.event.workflow_run.head_repository.full_name == github.repository &&");
    expect(yaml).toContain("github.event.workflow_run.event == 'push')");
  });

  it("checks right after checkout, and runs every later step only if there is something to release", () => {
    const [checkout, check, ...later] = yaml.slice(yaml.indexOf("    steps:\n")).split(/^      - /m).slice(1);
    expect(checkout).toContain("uses: actions/checkout");
    expect(check).toContain("id: version\n");
    expect(later.length).toBeGreaterThan(0);
    for (const step of later) expect(step).toContain("        if: steps.version.outputs.release == 'true'\n");
  });

  it("uses the tested commit, never the latest one on main", () => {
    expect(yaml).toContain("SHA: ${{ github.event.workflow_run.head_sha || github.sha }}");
    expect(yaml).toContain("ref: ${{ env.SHA }}");
    expect(yaml).not.toContain("$GITHUB_SHA");
  });
});
