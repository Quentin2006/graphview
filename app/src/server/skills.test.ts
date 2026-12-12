import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSkillInput, findSkillMentions, formatSkillMd, parseSkillMd, SKILL_NAME_RE, type SkillInput,
} from "../shared/skills.ts";
import { SkillStore } from "./skills.ts";
import { createApp } from "./app.ts";
import { writeArchitect } from "./architect.ts";

let configDir: string;
let dataDir: string;
let projectDir: string;
let agentsDir: string;
let builtinDir: string;
let store: SkillStore;

const makeAgentsSkill = (dir: string, name: string, md: string): void => {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), md);
};

const input = (name: string, over: Partial<SkillInput> = {}): SkillInput => ({
  name, description: `Use ${name} for work`, default: false, architect: false, content: `# ${name}\n\nDo the thing.\n`, ...over,
});

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "graphview-skills-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-skills-data-"));
  projectDir = mkdtempSync(join(tmpdir(), "graphview-skills-project-"));
  agentsDir = mkdtempSync(join(tmpdir(), "graphview-skills-agents-"));
  builtinDir = mkdtempSync(join(tmpdir(), "graphview-skills-builtin-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_AGENTS_SKILLS_DIR = agentsDir;
  process.env.GRAPHVIEW_BUILTIN_SKILLS_DIR = builtinDir;
  store = new SkillStore();
});
afterEach(() => {
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GRAPHVIEW_AGENTS_SKILLS_DIR;
  delete process.env.GRAPHVIEW_BUILTIN_SKILLS_DIR;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(agentsDir, { recursive: true, force: true });
  rmSync(builtinDir, { recursive: true, force: true });
});

const call = async (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (() => { try { return JSON.parse(text); } catch { return text; } })() };
};

describe("shared skill helpers", () => {
  it("round-trips frontmatter with quoting", () => {
    const skill = input("review", { description: 'Say "hi": keep it short', default: true, content: "# Review\n\nUse `git diff`.\n" });
    const md = formatSkillMd(skill);
    expect(md.startsWith("---\nname: review\n")).toBe(true);
    expect(parseSkillMd(md)).toEqual({ input: skill, errors: [] });
    const quoted = formatSkillMd(input("x", { description: "true" }));
    expect(parseSkillMd(quoted).input.description).toBe("true");
  });

  it("validates names, descriptions and content", () => {
    for (const name of ["Review", "a_b", "", "-x", "x".repeat(65)]) expect(SKILL_NAME_RE.test(name)).toBe(false);
    expect(checkSkillInput(input("a-1")).ok).toBe(true);
    expect(checkSkillInput({ ...input("a"), description: "" }).ok).toBe(false);
    expect(checkSkillInput({ ...input("a"), description: "x".repeat(301) }).ok).toBe(false);
    expect(checkSkillInput({ ...input("a"), default: "yes" }).ok).toBe(false);
    expect(checkSkillInput({ ...input("a"), content: "x".repeat(65 * 1024) }).ok).toBe(false);
    expect(parseSkillMd("no frontmatter").errors.length).toBeGreaterThan(0);
  });

  it("finds distinct known @mentions with a word boundary", () => {
    expect(findSkillMentions("Use @review and @review, not @unknown and email@review", ["review", "unknown", "else"]))
      .toEqual(["review", "unknown"]);
    expect(findSkillMentions("(@a) x-@b @c!", ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  });
});

describe("SkillStore", () => {
  it("saves, reads and removes global skills atomically", async () => {
    await store.save("global", input("review", { default: true }));
    const file = join(configDir, "skills", "review", "SKILL.md");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("default: true");
    expect(await store.get("review")).toMatchObject({ name: "review", default: true, scope: "global", content: input("review").content });
    await store.setDefault("global", "review", false);
    expect((await store.get("review"))!.default).toBe(false);
    await store.remove("global", "review");
    expect(await store.get("review")).toBeUndefined();
    expect((await store.remove("global", "review").catch((e) => e))).toMatchObject({ status: 404 });
  });

  it("project skills override global content and default flag", async () => {
    await store.save("global", input("review", { default: true, content: "global" }));
    await store.save("global", input("other", { content: "other" }));
    await store.save("project", input("review", { content: "local" }), projectDir);
    expect((await store.list(projectDir)).map((s) => [s.name, s.scope, s.overridesGlobal])).toEqual([
      ["other", "global", undefined], ["review", "project", true],
    ]);
    const effective = await store.get("review", projectDir);
    expect(effective).toMatchObject({ scope: "project", default: false, content: "local", overridesGlobal: true });
    expect(await store.defaults(projectDir)).toEqual([]);
    await store.setDefault("project", "review", true, projectDir);
    expect((await store.defaults(projectDir)).map((s) => s.name)).toEqual(["review"]);
    expect((await store.listScope("project", projectDir)).map((s) => s.name)).toEqual(["review"]);
    expect(await store.resolve(["review", "review"], projectDir)).toEqual([effective && { ...effective, default: true }]);
    expect(await store.resolveWithUnknown(["review", "missing", "missing"], projectDir)).toEqual({
      skills: [{ ...effective, default: true }], unknown: ["missing"],
    });
  });

  it("never follows a symlink out of the skills folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "graphview-skills-outside-"));
    try {
      writeFileSync(join(outside, "SKILL.md"), formatSkillMd(input("evil")));
      mkdirSync(join(configDir, "skills"), { recursive: true });
      symlinkSync(outside, join(configDir, "skills", "evil"), "dir");
      expect(await store.get("evil")).toBeUndefined();
      await expect(store.remove("global", "evil")).rejects.toMatchObject({ status: 409 });
      await expect(store.save("global", input("evil"))).rejects.toMatchObject({ status: 409 });
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("ignores a malformed SKILL.md with one warning", async () => {
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      const dir = join(configDir, "skills", "broken");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), "---\nname: broken\n---\nbody\n"); // missing description
      expect(await store.get("broken")).toBeUndefined();
      await store.list();
      expect(warnings.filter((w) => w.includes("malformed SKILL.md")).length).toBe(1);
    } finally { console.warn = warn; }
  });
});

describe(".agents/skills", () => {
  it("lists global and project .agents skills with source agents", async () => {
    makeAgentsSkill(agentsDir, "agents-global", formatSkillMd(input("agents-global", { default: true })));
    mkdirSync(join(projectDir, ".agents", "skills", "agents-project"), { recursive: true });
    writeFileSync(join(projectDir, ".agents", "skills", "agents-project", "SKILL.md"),
      formatSkillMd(input("agents-project", { content: "local agents body" })));
    expect(await store.list()).toEqual([{ name: "agents-global", description: "Use agents-global for work", default: true, architect: false, scope: "global", source: "agents" }]);
    expect(await store.list(projectDir)).toEqual([
      { name: "agents-global", description: "Use agents-global for work", default: true, architect: false, scope: "global", source: "agents" },
      { name: "agents-project", description: "Use agents-project for work", default: false, architect: false, scope: "project", source: "agents" },
    ]);
    expect(await store.get("agents-project", projectDir)).toEqual({
    name: "agents-project", description: "Use agents-project for work", default: false, architect: false, scope: "project", source: "agents", content: "local agents body",
    });
    expect((await store.defaults(projectDir)).map((s) => s.name)).toEqual(["agents-global"]);
    expect(await store.listScope("global")).toMatchObject([{ name: "agents-global", source: "agents" }]);
    expect(await store.listScope("project", projectDir)).toMatchObject([{ name: "agents-project", source: "agents" }]);
    const { skills, unknown } = await store.resolveWithUnknown(["agents-global", "agents-project", "nope"], projectDir);
    expect(skills.map((s) => s.name)).toEqual(["agents-global", "agents-project"]);
    expect(unknown).toEqual(["nope"]);
  });

  it("disables the global agents root when the env override is empty", async () => {
    makeAgentsSkill(agentsDir, "agents-global", formatSkillMd(input("agents-global")));
    process.env.GRAPHVIEW_AGENTS_SKILLS_DIR = "";
    const emptyStore = new SkillStore();
    expect(emptyStore.agentsGlobalDir).toBeUndefined();
    expect(await emptyStore.list(projectDir)).toEqual([]);
  });

  it("prefers managed skills within a scope, and project over global", async () => {
    makeAgentsSkill(agentsDir, "shared", formatSkillMd(input("shared", { content: "agents global" })));
    makeAgentsSkill(agentsDir, "only-agents", formatSkillMd(input("only-agents")));
    await store.save("global", input("shared", { content: "managed global" }));
    mkdirSync(join(projectDir, ".agents", "skills", "shared"), { recursive: true });
    writeFileSync(join(projectDir, ".agents", "skills", "shared", "SKILL.md"), formatSkillMd(input("shared", { content: "agents project" })));
    expect((await store.get("shared"))?.content).toBe("managed global");
    expect((await store.get("shared"))?.source).toBe("graphview");
    expect(await store.get("shared", projectDir)).toMatchObject({ content: "agents project", scope: "project", source: "agents", overridesGlobal: true });
    await store.save("project", input("shared", { content: "managed project" }), projectDir);
    expect(await store.get("shared", projectDir)).toMatchObject({ content: "managed project", source: "graphview", overridesGlobal: true });
    expect((await store.list(projectDir)).find((s) => s.name === "shared")).toMatchObject({ source: "graphview", scope: "project" });
    expect((await store.list(projectDir)).find((s) => s.name === "only-agents")).toMatchObject({ source: "agents", scope: "global" });
  });

  it("follows symlinked agents roots, skill folders and SKILL.md files", async () => {
    const real = mkdtempSync(join(tmpdir(), "graphview-skills-dotfiles-"));
    try {
      makeAgentsSkill(real, "from-root", formatSkillMd(input("from-root", { content: "root link" })));
      rmSync(agentsDir, { recursive: true, force: true });
      symlinkSync(real, agentsDir, "dir");
      makeAgentsSkill(real, "linked-folder-target", formatSkillMd(input("linked-folder", { content: "folder link" })));
      symlinkSync(join(real, "linked-folder-target"), join(real, "linked-folder"), "dir");
      makeAgentsSkill(join(real, "outside"), "linked-file", formatSkillMd(input("linked-file", { content: "file link" })));
      mkdirSync(join(real, "linked-file-dir"));
      symlinkSync(join(real, "outside", "linked-file", "SKILL.md"), join(real, "linked-file-dir", "SKILL.md"));
      expect((await store.get("from-root"))?.content).toBe("root link");
      expect((await store.get("linked-folder"))?.content).toBe("folder link");
      expect((await store.get("linked-file-dir"))?.content).toBe("file link");
      expect((await store.list()).map((s) => s.name).sort()).toEqual(["from-root", "linked-file-dir", "linked-folder", "linked-folder-target"]);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it("does not follow project .agents symlinks out of the project", async () => {
    const outside = mkdtempSync(join(tmpdir(), "graphview-skills-outside-"));
    try {
      makeAgentsSkill(outside, "leak", formatSkillMd(input("leak", { content: "OUTSIDE-SECRET-CONTENT" })));
      mkdirSync(join(projectDir, ".agents", "skills"), { recursive: true });
      symlinkSync(join(outside, "leak"), join(projectDir, ".agents", "skills", "leak"), "dir");
      expect(await store.get("leak", projectDir)).toBeUndefined();
      expect((await store.listScope("project", projectDir)).map((s) => s.name)).not.toContain("leak");

      mkdirSync(join(projectDir, ".agents", "skills", "file-leak"));
      symlinkSync(join(outside, "leak", "SKILL.md"), join(projectDir, ".agents", "skills", "file-leak", "SKILL.md"));
      expect(await store.get("file-leak", projectDir)).toBeUndefined();

      // Links that stay inside the project still work, for skill folders and SKILL.md files.
      makeAgentsSkill(join(projectDir, ".agents", "skills"), "inside-target", formatSkillMd(input("inside", { content: "inside body" })));
      symlinkSync(join(projectDir, ".agents", "skills", "inside-target"), join(projectDir, ".agents", "skills", "inside"), "dir");
      expect((await store.get("inside", projectDir))?.content).toBe("inside body");

      mkdirSync(join(projectDir, ".agents", "skills", "file-inside"));
      symlinkSync(join(projectDir, ".agents", "skills", "inside-target", "SKILL.md"), join(projectDir, ".agents", "skills", "file-inside", "SKILL.md"));
      expect((await store.get("file-inside", projectDir))?.content).toBe("inside body");

      // The .agents/skills root itself is a symlink out of the project.
      rmSync(join(projectDir, ".agents", "skills"), { recursive: true, force: true });
      makeAgentsSkill(outside, "root-leak", formatSkillMd(input("root-leak", { content: "ROOT-OUTSIDE-CONTENT" })));
      symlinkSync(outside, join(projectDir, ".agents", "skills"), "dir");
      expect(await store.get("root-leak", projectDir)).toBeUndefined();
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("reads project .agents skills when the project path is a symlink", async () => {
    const holder = mkdtempSync(join(tmpdir(), "graphview-skills-link-"));
    try {
      makeAgentsSkill(join(projectDir, ".agents", "skills"), "linked-project", formatSkillMd(input("linked-project", { content: "project link body" })));
      const projectLink = join(holder, "project");
      symlinkSync(projectDir, projectLink, "dir");
      expect((await store.get("linked-project", projectLink))?.content).toBe("project link body");
    } finally { rmSync(holder, { recursive: true, force: true }); }
  });

  it("accepts long folded descriptions and extra frontmatter keys from .agents skills", async () => {
    const long = "x".repeat(400);
    makeAgentsSkill(agentsDir, "verbose", [
      "---",
      "name: verbose",
      "allowed-tools: Read, Bash",
      "license: MIT",
      "metadata:",
      "  key: value",
      "description: >",
      `  ${long}`,
      "default: false",
      "---",
      "# Verbose",
    ].join("\n"));
    makeAgentsSkill(agentsDir, "literal", [
      "---",
      "name: literal",
      "description: |",
      "  line one",
      "  line two",
      "---",
      "body",
    ].join("\n"));
    const verbose = await store.get("verbose");
    expect(verbose?.description).toBe(`${long.slice(0, 299)}…`);
    expect(verbose?.description.length).toBe(300);
    expect(verbose?.content).toContain("# Verbose");
    expect((await store.get("literal"))?.description).toBe("line one line two");
    // Managed roots keep the strict validation.
    const dir = join(configDir, "skills", "verbose");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: verbose\ndescription: ${long}\n---\nbody\n`);
    expect(await store.get("verbose")).toMatchObject({ description: `${long.slice(0, 299)}…`, source: "agents" });
  });

  it("refuses to remove an .agents skill and copies it when made default or saved", async () => {
    mkdirSync(join(agentsDir, "Review"), { recursive: true }); // bad folder name: skipped
    writeFileSync(join(agentsDir, "Review", "SKILL.md"), formatSkillMd(input("review")));
    makeAgentsSkill(agentsDir, "review", formatSkillMd(input("review", { content: "agents body" })));
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      expect(await store.get("Review")).toBeUndefined();
      expect(await store.list()).toMatchObject([{ name: "review", source: "agents" }]);
      expect(warnings.some((w) => w.includes("invalid skill folder name"))).toBe(true);
    } finally { console.warn = warn; }
    await expect(store.remove("global", "review")).rejects.toMatchObject({
      status: 409, message: 'skill "review" is managed in .agents/skills; edit it there',
    });
    expect(existsSync(join(configDir, "skills", "review"))).toBe(false);
    expect(await store.setDefault("global", "review", true)).toMatchObject({ default: true, source: "graphview", content: "agents body" });
    expect(existsSync(join(configDir, "skills", "review", "SKILL.md"))).toBe(true);
    expect((await store.list()).find((s) => s.name === "review")).toMatchObject({ source: "graphview", default: true });
    await store.remove("global", "review");
    makeAgentsSkill(join(projectDir, ".agents", "skills"), "local", formatSkillMd(input("local")));
    await expect(store.remove("project", "local", projectDir)).rejects.toMatchObject({ status: 409 });
    expect((await store.setDefault("project", "local", true, projectDir)).source).toBe("graphview");
    await store.save("project", input("local", { content: "copy" }), projectDir);
    expect((await store.get("local", projectDir))?.content).toBe("copy");
  });

  it("skips malformed .agents skills with one warning", async () => {
    makeAgentsSkill(agentsDir, "broken", "---\nname: broken\n---\nbody\n");
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      expect(await store.get("broken")).toBeUndefined();
      await store.list();
      expect(warnings.filter((w) => w.includes("malformed SKILL.md")).length).toBe(1);
    } finally { console.warn = warn; }
  });

  it("finds an .agents skill as the previous content of a proposal", async () => {
    makeAgentsSkill(agentsDir, "review", formatSkillMd(input("review", { content: "agents body" })));
    const proposal = await store.proposeSkill(projectDir, "g", "global", input("review", { content: "new body" }));
    expect(proposal.kind).toBe("update");
    expect(proposal.previous?.content).toBe("agents body");
  });
});

describe("built-in skills", () => {
  const makeBuiltin = (name: string, over: Partial<SkillInput> = {}) =>
    makeAgentsSkill(builtinDir, name, formatSkillMd(input(name, { content: `builtin ${name} body`, ...over })));

  it("lists built-in skills with source builtin, lowest precedence", async () => {
    makeBuiltin("graphview-architect", { architect: true, description: "How to design graphs" });
    makeBuiltin("shared");
    makeAgentsSkill(agentsDir, "shared", formatSkillMd(input("shared", { content: "agents global" })));
    expect(await store.list()).toMatchObject([
      { name: "graphview-architect", source: "builtin", architect: true, scope: "global" },
      { name: "shared", source: "agents", scope: "global" },
    ]);
    const effective = (await store.list(projectDir)).find((s) => s.name === "shared")!;
    expect(effective).toMatchObject({ source: "agents", scope: "global" });
    expect((await store.get("graphview-architect", projectDir))?.content).toBe("builtin graphview-architect body");
    expect((await store.get("graphview-architect"))?.architect).toBe(true);
    expect((await store.listWithContent(projectDir)).find((s) => s.name === "graphview-architect")?.content)
      .toContain("builtin graphview-architect body");
  });

  it("any global or project skill overrides a built-in of the same name", async () => {
    makeBuiltin("shared");
    await store.save("global", input("shared", { content: "managed global" }));
    expect(await store.get("shared")).toMatchObject({ content: "managed global", source: "graphview", overridesBuiltin: true });
    await store.save("project", input("shared", { content: "managed project" }), projectDir);
    expect(await store.get("shared", projectDir)).toMatchObject({ content: "managed project", scope: "project", overridesBuiltin: true });
    await store.remove("project", "shared", projectDir);
    expect(await store.get("shared")).toMatchObject({ content: "managed global", scope: "global" });
  });

  it("refuses to delete a built-in; editing/toggling saves a global copy; reset restores it", async () => {
    makeBuiltin("guide", { content: "builtin guide body" });
    await expect(store.remove("global", "guide")).rejects.toMatchObject({
      status: 409, message: 'skill "guide" is built-in and read-only; edit it to save a managed copy',
    });
    await expect(store.remove("project", "guide", projectDir)).rejects.toMatchObject({ status: 409 });
    expect(await store.setDefault("global", "guide", true)).toMatchObject({ source: "graphview", default: true, content: "builtin guide body", overridesBuiltin: true });
    expect(existsSync(join(configDir, "skills", "guide", "SKILL.md"))).toBe(true);
    await store.resetToBuiltin("global", "guide");
    expect(await store.get("guide")).toMatchObject({ source: "builtin", default: false, content: "builtin guide body" });
    // A project copy plus a global copy: reset removes both so the built-in shows again.
    await store.save("global", input("guide", { content: "copy" }));
    await store.save("project", input("guide", { content: "local copy" }), projectDir);
    await store.resetToBuiltin("project", "guide", projectDir);
    expect(await store.get("guide", projectDir)).toMatchObject({ source: "builtin", content: "builtin guide body" });
  });

  it("can be disabled by an empty GRAPHVIEW_BUILTIN_SKILLS_DIR", async () => {
    makeBuiltin("guide");
    process.env.GRAPHVIEW_BUILTIN_SKILLS_DIR = "";
    const disabled = new SkillStore();
    expect(disabled.builtinDir).toBeUndefined();
    expect(await disabled.list()).toEqual([]);
    await expect(disabled.resetToBuiltin("global", "guide")).rejects.toMatchObject({ status: 404 });
  });

  it("resolves from the module location by default, not the cwd", async () => {
    const { defaultBuiltinSkillsDir } = await import("./skills.ts");
    delete process.env.GRAPHVIEW_BUILTIN_SKILLS_DIR;
    const originalVitest = process.env.VITEST;
    const originalNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = "production";
    try {
      expect(defaultBuiltinSkillsDir()).toMatch(/app[\\/]skills[\\/]?$/);
    } finally {
      if (originalVitest !== undefined) process.env.VITEST = originalVitest;
      if (originalNodeEnv !== undefined) process.env.NODE_ENV = originalNodeEnv;
      else delete process.env.NODE_ENV;
      process.env.GRAPHVIEW_BUILTIN_SKILLS_DIR = builtinDir;
    }
  });
});

describe("architect skills", () => {
  it("parses, formats and validates the architect flag", () => {
    const skill = input("design", { architect: true, description: "How to design graphs" });
    const md = formatSkillMd(skill);
    expect(md).toContain("architect: true");
    expect(parseSkillMd(md)).toEqual({ input: skill, errors: [] });
    expect(parseSkillMd(formatSkillMd(input("plain"))).input.architect).toBe(false);
    expect(checkSkillInput({ ...skill, architect: "yes" }).ok).toBe(false);
    const bothFlags = checkSkillInput({ ...skill, default: true });
    expect(bothFlags.ok ? "" : bothFlags.errors.join(" ")).toMatch(/cannot both be true/);
    const both = `---\nname: both\ndescription: d\ndefault: true\narchitect: true\n---\nbody\n`;
    expect(parseSkillMd(both).errors.join(" ")).toMatch(/cannot both be true/);
  });

  it("never applies architect skills to nodes and rejects the flag from the API", async () => {
    await store.save("global", input("design", { architect: true }));
    await store.save("global", input("normal", { default: true }));
    expect((await store.defaults(projectDir)).map((s) => s.name)).toEqual(["normal"]);
    expect((await store.architectSkills(projectDir)).map((s) => s.name)).toEqual(["design"]);
    const app = createApp({ projectDir, skills: store });
    expect((await call(app, "PUT", "/global/skills/design", { ...input("design"), default: true, architect: true })).status).toBe(400);
    expect((await call(app, "PATCH", "/global/skills/design", { default: true })).status).toBe(400);
    expect((await call(app, "PATCH", "/global/skills/design", { architect: true })).body).toMatchObject({ architect: true });
    expect((await call(app, "GET", "/global/skills")).body.find((s: any) => s.name === "design")).toMatchObject({ architect: true });
  });
});

describe("skill proposals", () => {
  it("queues create and update proposals, then approves and rejects them", async () => {
    const first = await store.proposeSkill(projectDir, "g", "project", input("review", { content: "v1" }));
    expect(first).toMatchObject({ graph: "g", scope: "project", kind: "create" });
    expect((await store.listSkillProposals(projectDir, "g")).map((p) => p.id)).toEqual([first.id]);
    let approved = await store.approveSkillProposal(projectDir, "g", first.id);
    expect(approved?.id).toBe(first.id);
    expect((await store.get("review", projectDir))!.content).toBe("v1");
    expect(await store.listSkillProposals(projectDir, "g")).toEqual([]);
    expect(await store.approveSkillProposal(projectDir, "g", first.id)).toBeUndefined();

    const second = await store.proposeSkill(projectDir, "g", "project", input("review", { content: "v2" }));
    expect(second.kind).toBe("update");
    expect(second.previous?.content).toBe("v1");
    expect(await store.rejectSkillProposal(projectDir, "g", second.id)).toBe(true);
    expect((await store.get("review", projectDir))!.content).toBe("v1");
    expect(await store.listSkillProposals(projectDir, "g")).toEqual([]);
    expect(await store.rejectSkillProposal(projectDir, "g", second.id)).toBe(false);
    await expect(store.proposeSkill(projectDir, "g", "global", input("Bad"))).rejects.toMatchObject({ status: 400 });
  });
});

describe("skills API", () => {
  it("serves global CRUD and project overrides through Hono", async () => {
    const app = createApp({ projectDir, skills: store });
    expect(await call(app, "GET", "/global/skills")).toEqual({ status: 200, body: [] });
    expect((await call(app, "PUT", "/global/skills/review", input("review", { default: true }))).status).toBe(200);
    expect((await call(app, "GET", "/global/skills")).body.map((s: any) => s.name)).toEqual(["review"]);
    expect((await call(app, "PATCH", "/global/skills/review", { default: false })).body.default).toBe(false);
    expect((await call(app, "PUT", "/global/skills/Bad", input("Bad"))).status).toBe(400);

    expect((await call(app, "PUT", "/projects/x/skills/review", input("review", { content: "local" }))).status).toBe(404);
    const pid = (await (await app.request("/api/projects")).json())[0].id;
    const base = `/projects/${pid}`;
    expect((await call(app, "PUT", `${base}/skills/review`, input("review", { content: "local" }))).body).toMatchObject({ scope: "project" });
    const merged = (await call(app, "GET", `${base}/skills`)).body;
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ name: "review", scope: "project", overridesGlobal: true, content: "local" });
    expect((await call(app, "GET", `${base}/skills/project`)).body).toHaveLength(1);
    expect((await call(app, "DELETE", `${base}/skills/review`)).status).toBe(200);
    expect((await call(app, "DELETE", "/global/skills/review")).status).toBe(200);
  });

  it("legacy /api/skills is the default project, not the global list (Q-117)", async () => {
    await store.save("global", input("glob-skill"));
    await store.save("project", input("proj-skill"), projectDir);
    const app = createApp({ projectDir, skills: store });
    // Legacy mount = default project: merged project > global, with the project skill present.
    const legacy = (await call(app, "GET", "/skills")).body;
    expect(legacy.map((s: any) => s.name)).toEqual(["glob-skill", "proj-skill"]);
    expect(legacy.find((s: any) => s.name === "proj-skill")).toMatchObject({ scope: "project" });
    // Global list is only at /global/skills and does not include the project skill.
    expect((await call(app, "GET", "/global/skills")).body.map((s: any) => s.name)).toEqual(["glob-skill"]);
    // Writes on the legacy mount save to the project, not to global.
    expect((await call(app, "PUT", "/skills/legacy-proj", input("legacy-proj"))).body).toMatchObject({ scope: "project" });
    expect((await call(app, "GET", "/global/skills")).body.map((s: any) => s.name)).not.toContain("legacy-proj");
    expect((await call(app, "DELETE", "/skills/legacy-proj")).status).toBe(200);
    expect((await call(app, "GET", "/skills/project")).body.map((s: any) => s.name)).not.toContain("legacy-proj");
  });

  it("includes skill proposals in graph views and list, and notifies the Architect", async () => {
    mkdirSync(join(projectDir, ".graph", "g"), { recursive: true });
    writeFileSync(join(projectDir, ".graph", "g", "graph.json"), JSON.stringify({
      name: "g", goal: "g", version: 1,  nodes: [], edges: [],
    }));
    const notified: string[] = [];
    const engine = { notify: async (_id: number, text: string) => { notified.push(text); }, run: { runView: async () => null } };
    await writeArchitect(projectDir, "g", { conversationId: 7, goal: "g", model: "faux/m" });
    const proposal = await store.proposeSkill(projectDir, "g", "project", input("review"));
    const app = createApp({ projectDir, skills: store, engine: engine as any });

    expect((await call(app, "GET", "/graphs/g")).body.skillProposals).toEqual([proposal]);
    expect((await call(app, "GET", "/graphs")).body[0].needYou).toBe(1);
    const pid = (await (await app.request("/api/projects")).json())[0].id;
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/skill-proposals/${proposal.id}/approve`)).body).toMatchObject({ ok: true });
    expect(notified).toEqual(['The user approved your skill "review" (project scope); it is saved and usable now.']);
    expect((await call(app, "GET", `${`/projects/${pid}`}/skills/project`)).body.map((s: any) => s.name)).toEqual(["review"]);

    const second = await store.proposeSkill(projectDir, "g", "global", input("note"));
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/skill-proposals/${second.id}/reject`)).status).toBe(200);
    expect(notified[1]).toBe('The user rejected your proposed skill "note". Ask what to change.');
    expect(await store.get("note")).toBeUndefined();
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/skill-proposals/${second.id}/approve`)).status).toBe(404);
  });

  it("answers 400, not 500, for an invalid graph name on approve and reject", async () => {
    const app = createApp({ projectDir, skills: store });
    const pid = (await (await app.request("/api/projects")).json())[0].id;
    const id = "01234567-89ab-cdef-0123-456789abcdef";
    for (const graph of ["bad.name", "..%2Fetc"]) {
      for (const action of ["approve", "reject"]) {
        const res = await call(app, "POST", `/projects/${pid}/graphs/${graph}/skill-proposals/${id}/${action}`);
        expect({ graph, action, status: res.status }).toEqual({ graph, action, status: 400 });
      }
    }
  });
});
