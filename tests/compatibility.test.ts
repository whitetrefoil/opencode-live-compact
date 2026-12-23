import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertOpenCodeVersion,
  isSupportedOpenCodeVersion,
  openCodeCliPackage,
  openCodeVersions,
  parseOpenCodeVersionOutput,
} from "../benchmarks/runner/opencode.ts";
import {
  findInstalledOpenCodeBinary,
  openCodePackageSpec,
  openCodePlatformPackageNames,
  verifyOpenCodeBinary,
} from "../scripts/check-host-compatibility.ts";
import {
  checkDshDrift,
  DSH_BASELINE,
  dshDriftExitCode,
  formatDshDrift,
  type DshFetch,
} from "../scripts/check-dsh-drift.ts";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("宿主版本列表单一来源且 CLI 版本偏差会失败", () => {
  assert.equal(openCodeCliPackage, "@opencode/cli");
  assert.ok(openCodeVersions.length >= 2);
  const [first, second] = openCodeVersions;
  assert.ok(first && second);
  assert.notEqual(first, second);
  for (const version of openCodeVersions) assert.equal(isSupportedOpenCodeVersion(version), true);
  assert.equal(isSupportedOpenCodeVersion("0.0.0"), false);
  assert.equal(parseOpenCodeVersionOutput(`opencode v${first}\n`), first);
  assert.equal(parseOpenCodeVersionOutput(`${second}\n`), second);
  assert.equal(parseOpenCodeVersionOutput("opencode --version failed"), undefined);
  assertOpenCodeVersion(first, first);
  assert.throws(() => assertOpenCodeVersion(first, second), /version mismatch/);
  assert.equal(openCodePackageSpec(first), `${openCodeCliPackage}@${first}`);
  // 用当前 Node 进程充当版本不符的真实 CLI，验证矩阵的二进制版本门禁会失败。
  assert.throws(() => verifyOpenCodeBinary(process.execPath, first), /version mismatch/);
});

test("已安装 CLI 路径解析跳过占位 shim 并校验平台包版本", async (t) => {
  const prefix = await mkdtemp(join(tmpdir(), "lc-compat-cli-"));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  assert.equal(await findInstalledOpenCodeBinary(prefix), undefined);
  const platform = process.platform;
  const arch = process.arch;
  const platformKey = platform === "win32" ? "windows" : platform;
  const platformName = `${openCodeCliPackage}-${platformKey}-${arch}`;
  const dependencies = { [platformName]: "1.2.3" };
  assert.deepEqual(
    openCodePlatformPackageNames(dependencies, { platform, arch, avx2: true, musl: false, windowsArm64: false }),
    [platformName],
  );
  const cliDir = join(prefix, "node_modules", ...openCodeCliPackage.split("/"));
  const shimDir = join(cliDir, "bin");
  const shim = join(shimDir, "opencode.exe");
  await mkdir(shimDir, { recursive: true });
  await writeFile(join(cliDir, "package.json"), JSON.stringify({
    bin: { opencode: "./bin/opencode.exe" },
    optionalDependencies: dependencies,
  }));
  // 仅有 npm 未运行 postinstall 时留下的占位 shim，不能作为可用二进制。
  await writeFile(shim, "#!/bin/sh\necho placeholder\n");
  assert.equal(await findInstalledOpenCodeBinary(prefix), undefined);
  const platformDir = join(prefix, "node_modules", ...platformName.split("/"));
  const platformBinDir = join(platformDir, "bin");
  const platformBinary = join(platformBinDir, platform === "win32" ? "opencode.exe" : "opencode");
  await mkdir(platformBinDir, { recursive: true });
  await writeFile(platformBinary, "placeholder");
  await writeFile(join(platformDir, "package.json"), JSON.stringify({ version: "9.9.9" }));
  // 平台包版本与 CLI 可选依赖声明不一致时拒绝使用。
  assert.equal(await findInstalledOpenCodeBinary(prefix), undefined);
  await writeFile(join(platformDir, "package.json"), JSON.stringify({ version: "1.2.3" }));
  assert.equal(await findInstalledOpenCodeBinary(prefix), platformBinary);
  assert.notEqual(await findInstalledOpenCodeBinary(prefix), shim);
});

test("按 postinstall 规则选择 Ubuntu glibc/musl 与 baseline 平台包", () => {
  const pkg = (suffix: string) => `${openCodeCliPackage}-${suffix}`;
  const dependencies = {
    [pkg("linux-x64")]: "1.0.0",
    [pkg("linux-x64-baseline")]: "1.0.0",
    [pkg("linux-x64-musl")]: "1.0.0",
    [pkg("linux-x64-baseline-musl")]: "1.0.0",
    [pkg("linux-arm64")]: "1.0.0",
    [pkg("linux-arm64-musl")]: "1.0.0",
    [pkg("darwin-arm64")]: "1.0.0",
  };
  assert.deepEqual(
    openCodePlatformPackageNames(dependencies, { platform: "linux", arch: "x64", avx2: true, musl: false }),
    [pkg("linux-x64"), pkg("linux-x64-baseline"), pkg("linux-x64-musl"), pkg("linux-x64-baseline-musl")],
  );
  assert.deepEqual(
    openCodePlatformPackageNames(dependencies, { platform: "linux", arch: "x64", avx2: false, musl: false }),
    [pkg("linux-x64-baseline"), pkg("linux-x64"), pkg("linux-x64-baseline-musl"), pkg("linux-x64-musl")],
  );
  assert.deepEqual(
    openCodePlatformPackageNames(dependencies, { platform: "linux", arch: "x64", avx2: true, musl: true }),
    [pkg("linux-x64-musl"), pkg("linux-x64-baseline-musl"), pkg("linux-x64"), pkg("linux-x64-baseline")],
  );
  assert.deepEqual(
    openCodePlatformPackageNames(dependencies, { platform: "linux", arch: "x64", avx2: false, musl: true }),
    [pkg("linux-x64-baseline-musl"), pkg("linux-x64-musl"), pkg("linux-x64-baseline"), pkg("linux-x64")],
  );
  assert.deepEqual(
    openCodePlatformPackageNames(dependencies, { platform: "linux", arch: "arm64", avx2: true, musl: true }),
    [pkg("linux-arm64-musl"), pkg("linux-arm64")],
  );
  assert.deepEqual(
    openCodePlatformPackageNames(dependencies, { platform: "darwin", arch: "arm64", avx2: true, musl: false }),
    [pkg("darwin-arm64")],
  );
  assert.deepEqual(
    openCodePlatformPackageNames({ "../../evil-linux-x64": "1.0.0" }, { platform: "linux", arch: "x64", avx2: true, musl: false }),
    [],
  );
});

test("真实兼容缓存跳过占位 shim 并校验指定版本 --version", async (t) => {
  const root = fileURLToPath(new URL("../.runs/host-compatibility", import.meta.url));
  const checked: string[] = [];
  for (const version of openCodeVersions) {
    const prefix = join(root, version);
    if (!existsSync(join(prefix, "node_modules", ...openCodeCliPackage.split("/"), "package.json"))) continue;
    const binary = await findInstalledOpenCodeBinary(prefix);
    assert.ok(binary, `OpenCode ${version} 缓存未解析到平台二进制`);
    const cliBin = join(prefix, "node_modules", ...openCodeCliPackage.split("/"), "bin");
    assert.equal(binary.startsWith(`${cliBin}${sep}`), false);
    assert.equal(verifyOpenCodeBinary(binary, version), version);
    checked.push(version);
  }
  if (checked.length === 0) t.skip("本机没有已安装的宿主兼容缓存");
});

test("离线检查 DSH 漂移时区分更新与网络异常", async () => {
  const current: DshFetch = async (input) => {
    if (input.endsWith("/releases/latest")) return jsonResponse({ tag_name: DSH_BASELINE.tag });
    if (input.endsWith("/commits?per_page=1")) return jsonResponse([{ sha: DSH_BASELINE.commit }]);
    throw new Error(`unexpected URL: ${input}`);
  };
  const currentResult = await checkDshDrift({ fetch: current });
  assert.equal(currentResult.status, "current");
  assert.equal(dshDriftExitCode(currentResult), 0);
  const currentText = formatDshDrift(currentResult);
  assert.match(currentText, /CURRENT/);
  assert.doesNotMatch(currentText, /compare\//);

  const newerTag = "v9.9.9";
  const newerHead = "a".repeat(40);
  const updateResult = await checkDshDrift({
    fetch: async (input) => input.endsWith("/releases/latest")
      ? jsonResponse({ tag_name: newerTag })
      : jsonResponse([{ sha: newerHead }]),
  });
  assert.equal(updateResult.status, "update");
  assert.equal(updateResult.stableTag, newerTag);
  assert.equal(updateResult.defaultBranchHead, newerHead);
  assert.equal(updateResult.stableCompareUrl,
    `https://github.com/${DSH_BASELINE.repository}/compare/${DSH_BASELINE.tag}...${newerTag}`);
  assert.equal(updateResult.defaultBranchCompareUrl,
    `https://github.com/${DSH_BASELINE.repository}/compare/${DSH_BASELINE.commit}...${newerHead}`);
  assert.equal(dshDriftExitCode(updateResult), 1);
  const updateText = formatDshDrift(updateResult);
  assert.match(updateText, /UPDATE/);
  assert.ok(updateText.includes(updateResult.stableCompareUrl!));
  assert.ok(updateText.includes(updateResult.defaultBranchCompareUrl!));

  const networkResult = await checkDshDrift({
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
  });
  assert.equal(networkResult.status, "network-error");
  assert.equal(dshDriftExitCode(networkResult), 2);
  assert.match(networkResult.error ?? "", /fetch failed/);
  const networkText = formatDshDrift(networkResult);
  assert.match(networkText, /NETWORK_ERROR/);
  assert.doesNotMatch(networkText, /发现更新|发现漂移|compare\//);

  const httpError = await checkDshDrift({
    fetch: async (input) => input.endsWith("/releases/latest")
      ? jsonResponse({}, 503)
      : jsonResponse([{ sha: DSH_BASELINE.commit }]),
  });
  assert.equal(httpError.status, "network-error");
  assert.match(httpError.error ?? "", /503/);

  const malformed = await checkDshDrift({
    fetch: async (input) => input.endsWith("/releases/latest")
      ? jsonResponse({ tag_name: DSH_BASELINE.tag })
      : jsonResponse({ not: "an array" }),
  });
  assert.equal(malformed.status, "network-error");

  const partialFailure = await checkDshDrift({
    fetch: async (input) => {
      if (input.endsWith("/releases/latest")) return jsonResponse({ tag_name: newerTag });
      throw new Error("offline");
    },
  });
  assert.equal(partialFailure.status, "network-error");
  assert.equal(partialFailure.stableCompareUrl, undefined);
});
