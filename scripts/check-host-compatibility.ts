import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertOpenCodeVersion,
  openCodeCliPackage,
  openCodeVersions,
  parseOpenCodeVersionOutput,
} from "../benchmarks/runner/opencode.ts";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const cacheRoot = join(projectRoot, ".runs", "host-compatibility");

/** 矩阵只从 runner 导出的版本列表派生，避免版本号散落。 */
export function openCodePackageSpec(version: string): string {
  return `${openCodeCliPackage}@${version}`;
}

export interface OpenCodePlatformOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  avx2?: boolean;
  musl?: boolean;
  windowsArm64?: boolean;
}

function supportsAvx2(platform: NodeJS.Platform, arch: string): boolean {
  if (arch !== "x64") return false;
  try {
    if (platform === "linux") {
      return /(^|\s)avx2(\s|$)/i.test(readFileSync("/proc/cpuinfo", "utf8"));
    }
    if (platform === "darwin") {
      const result = spawnSync("sysctl", ["-n", "hw.optional.avx2_0"], { encoding: "utf8", timeout: 1_500, windowsHide: true });
      return result.status === 0 && (result.stdout ?? "").trim() === "1";
    }
    if (platform === "win32") {
      const script = '(Add-Type -MemberDefinition "[DllImport(""kernel32.dll"")] public static extern bool IsProcessorFeaturePresent(int ProcessorFeature);" -Name Kernel32 -Namespace Win32 -PassThru)::IsProcessorFeaturePresent(40)';
      for (const executable of ["powershell.exe", "pwsh.exe", "pwsh", "powershell"]) {
        const result = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", script], {
          encoding: "utf8",
          timeout: 3_000,
          windowsHide: true,
        });
        if (result.status !== 0) continue;
        const output = (result.stdout ?? "").trim().toLowerCase();
        if (output === "true" || output === "1") return true;
        if (output === "false" || output === "0") return false;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isMusl(platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  try {
    if (existsSync("/etc/alpine-release")) return true;
    const result = spawnSync("ldd", ["--version"], { encoding: "utf8", timeout: 3_000, windowsHide: true });
    return `${result.stdout ?? ""}${result.stderr ?? ""}`.toLowerCase().includes("musl");
  } catch {
    return false;
  }
}

/** 复刻官方 postinstall 的候选顺序，直接选取当前平台已安装的可选依赖包。 */
export function openCodePlatformPackageNames(
  dependencies: Readonly<Record<string, string>>,
  options: OpenCodePlatformOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const nodeArch = options.arch ?? process.arch;
  const windowsArm64 = options.windowsArm64 ?? (process.env.PROCESSOR_IDENTIFIER?.startsWith("ARM") === true);
  const arch = platform === "win32" && nodeArch === "x64" && windowsArm64 ? "arm64" : nodeArch;
  const platformKey = platform === "win32" ? "windows" : platform;
  const base = Object.keys(dependencies).find((name) => name.endsWith(`-${platformKey}-${arch}`));
  if (!base) return [];
  const musl = options.musl ?? isMusl(platform);
  const avx2 = options.avx2 ?? supportsAvx2(platform, arch);
  const baseline = arch === "x64" && !avx2;
  const names = platform === "linux"
    ? musl
      ? arch === "x64"
        ? baseline
          ? [`${base}-baseline-musl`, `${base}-musl`, `${base}-baseline`, base]
          : [`${base}-musl`, `${base}-baseline-musl`, base, `${base}-baseline`]
        : [`${base}-musl`, base]
      : arch === "x64"
        ? baseline
          ? [`${base}-baseline`, base, `${base}-baseline-musl`, `${base}-musl`]
          : [base, `${base}-baseline`, `${base}-musl`, `${base}-baseline-musl`]
        : [base, `${base}-musl`]
    : arch === "x64"
      ? baseline
        ? [`${base}-baseline`, base]
        : [base, `${base}-baseline`]
      : [base];
  const x64 = base.replace(/-arm64$/, "-x64");
  const emulated = platform === "win32" && arch === "arm64" ? [`${x64}-baseline`, x64] : [];
  const allowedPrefix = `${openCodeCliPackage}-`;
  return [...names, ...emulated].filter((name) =>
    typeof dependencies[name] === "string" && name.startsWith(allowedPrefix) &&
    /^[a-z0-9-]+$/.test(name.slice(allowedPrefix.length)));
}

function firstCommand(bin: string | Record<string, string> | undefined): string | undefined {
  if (typeof bin === "string") return "opencode";
  return Object.keys(bin ?? {})[0];
}

export async function findInstalledOpenCodeBinary(prefix: string): Promise<string | undefined> {
  const packageDir = join(prefix, "node_modules", ...openCodeCliPackage.split("/"));
  let packageJson: {
    bin?: string | Record<string, string>;
    opencodeSourceBinary?: string;
    optionalDependencies?: Record<string, string>;
  };
  try {
    packageJson = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  } catch {
    return;
  }
  const dependencies = packageJson.optionalDependencies;
  if (typeof dependencies !== "object" || dependencies === null) return;
  const command = typeof packageJson.opencodeSourceBinary === "string"
    ? packageJson.opencodeSourceBinary
    : firstCommand(packageJson.bin);
  if (typeof command !== "string" || !/^[A-Za-z0-9._-]+$/.test(command)) return;
  const sourceBinary = process.platform === "win32" ? `${command}.exe` : command;
  for (const name of openCodePlatformPackageNames(dependencies)) {
    const expectedVersion = dependencies[name];
    if (typeof expectedVersion !== "string") continue;
    const platformDir = join(prefix, "node_modules", ...name.split("/"));
    try {
      const platformPackage = JSON.parse(await readFile(join(platformDir, "package.json"), "utf8")) as { version?: unknown };
      if (platformPackage.version !== expectedVersion) continue;
    } catch {
      continue;
    }
    const binary = resolve(platformDir, "bin", sourceBinary);
    if (!binary.startsWith(`${resolve(platformDir)}${sep}`)) continue;
    try {
      if (statSync(binary).isFile()) return binary;
    } catch {
      // 当前候选缺失时继续尝试下一个官方平台包。
    }
  }
  return undefined;
}

export function verifyOpenCodeBinary(binary: string, expected: string): string {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (result.error) throw new Error(`无法执行 ${binary} --version：${result.error.message}`);
  if (result.status !== 0) {
    const stderr = result.stderr?.trim();
    throw new Error(`${binary} --version 退出码 ${result.status ?? "unknown"}${stderr ? `：${stderr}` : ""}`);
  }
  const actual = parseOpenCodeVersionOutput(result.stdout ?? "");
  if (!actual) throw new Error(`无法解析 ${binary} --version 输出：${JSON.stringify((result.stdout ?? "").trim())}`);
  assertOpenCodeVersion(actual, expected, binary);
  return actual;
}

function npmInvocation() {
  const execPath = process.env.npm_execpath;
  if (execPath?.endsWith("npm-cli.js")) return { command: process.execPath, args: [execPath] };
  return { command: process.platform === "win32" ? "npm.cmd" : "npm", args: [] as string[] };
}

async function installOpenCodeBinary(version: string, prefix: string): Promise<string> {
  await rm(prefix, { recursive: true, force: true });
  await mkdir(prefix, { recursive: true, mode: 0o700 });
  const npm = npmInvocation();
  const install = spawnSync(npm.command, [
    ...npm.args,
    "install",
    "--prefix", prefix,
    // 不执行任何安装脚本或放宽 npm 权限；平台二进制直接从官方可选依赖包解析。
    "--ignore-scripts",
    "--no-save",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
    openCodePackageSpec(version),
  ], {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      npm_config_cache: join(cacheRoot, "npm-cache"),
      npm_config_update_notifier: "false",
    },
  });
  if (install.error) throw new Error(`无法执行 npm：${install.error.message}`);
  if (install.status !== 0) throw new Error(`安装 ${openCodePackageSpec(version)} 失败（退出码 ${install.status ?? "unknown"}）`);
  const binary = await findInstalledOpenCodeBinary(prefix);
  if (!binary) throw new Error(`安装 ${openCodePackageSpec(version)} 后未找到当前平台的官方可选依赖二进制`);
  verifyOpenCodeBinary(binary, version);
  return binary;
}

async function ensureOpenCodeBinary(version: string): Promise<{ binary: string; reused: boolean }> {
  const prefix = join(cacheRoot, version);
  const cached = await findInstalledOpenCodeBinary(prefix);
  if (cached) {
    try {
      verifyOpenCodeBinary(cached, version);
      return { binary: cached, reused: true };
    } catch {
      // 缓存二进制版本不符或不可运行时重新安装，确保实际版本等于指定版本。
    }
  }
  return { binary: await installOpenCodeBinary(version, prefix), reused: false };
}

function runIntegration(binary: string, version: string): number {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "tests/plugin.integration.ts"], {
    cwd: projectRoot,
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      OPENCODE_BIN: binary,
      OPENCODE_EXPECTED_VERSION: version,
      OPENCODE_PLUGIN_DIR: projectRoot,
    },
  });
  if (result.error) throw new Error(`无法启动集成测试：${result.error.message}`);
  return result.status ?? 1;
}

async function main() {
  if (!existsSync(join(projectRoot, "dist", "index.js"))) {
    throw new Error("缺少 dist/index.js，请先运行 npm run build");
  }
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const failures: string[] = [];
  for (const version of openCodeVersions) {
    process.stdout.write(`\n=== OpenCode ${version} 兼容矩阵 ===\n`);
    try {
      const { binary, reused } = await ensureOpenCodeBinary(version);
      process.stdout.write(`${reused ? "复用" : "已安装"}隔离 CLI：${binary}\n`);
      const status = runIntegration(binary, version);
      if (status !== 0) failures.push(`OpenCode ${version} 集成测试退出码 ${status}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`OpenCode ${version}：${message}`);
      process.stderr.write(`${message}\n`);
    }
  }
  if (failures.length > 0) {
    process.stderr.write(`兼容矩阵失败：\n${failures.map((item) => `- ${item}`).join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`\n兼容矩阵通过：${openCodeVersions.join("、")}\n`);
  }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
