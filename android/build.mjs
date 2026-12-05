#!/usr/bin/env node
/**
 * 手工构建安卓 APK（不依赖 Gradle / AndroidX / 外网）。
 *
 * 流程：aapt2 compile → aapt2 link → javac(JDK8, android.jar) → jar → d8 → 塞 classes.dex
 *      → zipalign → apksigner 签名 → 复制到 data/android/。
 *
 * 需要的本机环境：
 *   - Android SDK（aapt2 / zipalign / d8 / apksigner / android.jar）
 *   - JDK 8（javac / keytool / jar）
 *   - 一个 Java 8+ 运行时跑 d8 与 apksigner（默认用 Android Studio 自带 JBR）
 *   - python3（把 classes.dex 塞进 APK 用标准库 zipfile）
 *
 * 可用环境变量覆盖：ANDROID_SDK_ROOT / JAVA8_HOME / JAVA_HOME / PYTHON
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const androidDir = path.join(root, "android");
const buildDir = path.join(androidDir, "build");
const genDir = path.join(androidDir, "gen");
const outDir = path.join(root, "data", "android");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const versionName = String(pkg.version || "0.0.0");

const parts = versionName.split(".").map((n) => Number(n) || 0);
const versionCode = parts[0] * 1000000 + (parts[1] || 0) * 10000 + (parts[2] || 0) * 100 + (parts[3] || 0);

const log = (msg) => console.log(`\n[android:build] ${msg}`);
const die = (msg, extra) => {
  console.error(`\n[android:build] 失败：${msg}`);
  if (extra) console.error(extra);
  process.exit(1);
};

const exists = (p) => {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
};

const cmpVersion = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
};

const run = (label, cmd, args, cwd = androidDir) => {
  log(`${label}：${path.basename(cmd)} ${args.filter((a) => !a.startsWith("@")).slice(0, 3).join(" ")} …`);
  const res = spawnSync(cmd, args, { cwd, stdio: "inherit", env: process.env, shell: false });
  if (res.error) die(`${label} 无法启动（${res.error.message}）`);
  if (res.status !== 0) die(`${label} 失败（退出码 ${res.status}）`);
};

// ---------------------------------------------------------------- 找工具

const sdkCandidates = [
  process.env.ANDROID_SDK_ROOT,
  process.env.ANDROID_HOME,
  "D:/and/sdk",
  path.join(process.env.LOCALAPPDATA || "C:/Users/Public/AppData/Local", "Android", "Sdk"),
].filter(Boolean);
const sdkRoot = sdkCandidates.find((p) => exists(path.join(p, "build-tools")));
if (!sdkRoot) die(`找不到 Android SDK（找过：${sdkCandidates.join("、")}）。设置 ANDROID_SDK_ROOT 后重试。`);

const btRoot = path.join(sdkRoot, "build-tools");
const btVersions = fs
  .readdirSync(btRoot)
  .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
  .sort(cmpVersion);
if (!btVersions.length) die(`build-tools 目录是空的：${btRoot}`);
const buildTools = path.join(btRoot, btVersions.includes("30.0.3") ? "30.0.3" : btVersions[btVersions.length - 1]);

const platformsRoot = path.join(sdkRoot, "platforms");
const platformVersions = fs.existsSync(platformsRoot)
  ? fs
      .readdirSync(platformsRoot)
      .filter((v) => /^android-\d+$/.test(v))
      .sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]))
  : [];
const platformDir = platformVersions.includes("android-30")
  ? path.join(platformsRoot, "android-30")
  : platformVersions.length
    ? path.join(platformsRoot, platformVersions[platformVersions.length - 1])
    : null;
const androidJar = platformDir ? path.join(platformDir, "android.jar") : null;
if (!androidJar || !exists(androidJar)) die("找不到 android.jar（需要一个 android-30 或更新的 platform）。");

const aapt2 = path.join(buildTools, "aapt2.exe");
const zipalign = path.join(buildTools, "zipalign.exe");
const d8Jar = path.join(buildTools, "lib", "d8.jar");
const apksignerJar = path.join(buildTools, "lib", "apksigner.jar");
for (const [name, p] of [
  ["aapt2", aapt2],
  ["zipalign", zipalign],
  ["d8.jar", d8Jar],
  ["apksigner.jar", apksignerJar],
]) {
  if (!exists(p)) die(`build-tools 里缺少 ${name}：${p}`);
}

const java8Candidates = [process.env.JAVA8_HOME, "D:/Program Files/Java/jdk-1.8", "C:/Program Files/Java/jdk1.8.0_202"].filter(Boolean);
const java8Home = java8Candidates.find((p) => exists(path.join(p, "bin", "javac.exe")));
if (!java8Home) die(`找不到 JDK 8（找过：${java8Candidates.join("、")}）。设置 JAVA8_HOME 后重试。`);
const javac = path.join(java8Home, "bin", "javac.exe");
const keytool = path.join(java8Home, "bin", "keytool.exe");
const jar = path.join(java8Home, "bin", "jar.exe");

const runtimeJavaCandidates = [
  process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", "java.exe") : null,
  "D:/and/Android Studio/jre/bin/java.exe",
  "C:/Program Files/Android/Android Studio/jre/bin/java.exe",
  "java",
].filter(Boolean);
const runtimeJava = runtimeJavaCandidates.find((p) => p === "java" || exists(p));
if (!runtimeJava) die("找不到运行 d8/apksigner 的 Java。设置 JAVA_HOME 为 Java 8+，或安装 Android Studio。");

const python = process.env.PYTHON || "python";

// ---------------------------------------------------------------- 生成 BuildInfo

fs.rmSync(buildDir, { recursive: true, force: true });
fs.mkdirSync(buildDir, { recursive: true });
fs.rmSync(genDir, { recursive: true, force: true });
fs.mkdirSync(path.join(genDir, "com", "novelreader", "app"), { recursive: true });
fs.writeFileSync(
  path.join(genDir, "com", "novelreader", "app", "BuildInfo.java"),
  `package com.novelreader.app;\n\n/** 由 android/build.mjs 生成，不要手改。 */\npublic final class BuildInfo {\n    public static final String VERSION = "${versionName}";\n    public static final int VERSION_CODE = ${versionCode};\n\n    private BuildInfo() {}\n}\n`,
  "utf8",
);

// ---------------------------------------------------------------- 1. 资源

const resZip = path.join(buildDir, "res.zip");
run("编译资源", aapt2, ["compile", "--dir", "res", "-o", resZip]);

const baseApk = path.join(buildDir, "base.apk");
const rJavaDir = path.join(buildDir, "r-java");
fs.mkdirSync(rJavaDir, { recursive: true });
run("链接资源", aapt2, [
  "link",
  "-o", baseApk,
  "-I", androidJar,
  "--manifest", path.join(androidDir, "AndroidManifest.xml"),
  "-A", path.join(androidDir, "assets"),
  "--java", rJavaDir,
  "--min-sdk-version", "23",
  "--target-sdk-version", "30",
  "--version-code", String(versionCode),
  "--version-name", versionName,
  "--auto-add-overlay",
  resZip,
]);

// ---------------------------------------------------------------- 2. 编译 Java

const javaFiles = [];
const collectJava = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJava(full);
    else if (entry.name.endsWith(".java")) javaFiles.push(full);
  }
};
collectJava(path.join(androidDir, "java"));
collectJava(genDir);
collectJava(rJavaDir);

const classesDir = path.join(buildDir, "classes");
fs.mkdirSync(classesDir, { recursive: true });
const sourcesFile = path.join(buildDir, "sources.txt");
fs.writeFileSync(sourcesFile, javaFiles.map((f) => `"${f.replace(/\\/g, "/")}"`).join("\n"), "utf8");

run("编译 Java（JDK8, android.jar）", javac, [
  "-source", "8",
  "-target", "8",
  "-encoding", "UTF-8",
  "-nowarn",
  "-bootclasspath", androidJar,
  "-d", classesDir,
  `@${sourcesFile}`,
]);

const classesJar = path.join(buildDir, "classes.jar");
run("打包 class", jar, ["cf", classesJar, "-C", classesDir, "."]);

// ---------------------------------------------------------------- 3. dex

const dexDir = path.join(buildDir, "dex");
fs.mkdirSync(dexDir, { recursive: true });
run("D8 转 dex", runtimeJava, [
  "-cp", d8Jar,
  "com.android.tools.r8.D8",
  "--release",
  "--min-api", "23",
  "--lib", androidJar,
  "--output", dexDir,
  classesJar,
]);

const dexFile = path.join(dexDir, "classes.dex");
if (!exists(dexFile)) die(`d8 没有产出 classes.dex（${dexFile}）`);

// ---------------------------------------------------------------- 4. 组装 APK

const dexApk = path.join(buildDir, "with-dex.apk");
run("塞入 classes.dex", python, [path.join(androidDir, "tools", "add-dex.py"), baseApk, dexFile, dexApk]);

const alignedApk = path.join(buildDir, "aligned.apk");
run("zip 对齐", zipalign, ["-f", "4", dexApk, alignedApk]);

// ---------------------------------------------------------------- 5. 签名

fs.mkdirSync(outDir, { recursive: true });
const keystore = path.join(outDir, "keystore.jks");
if (!exists(keystore)) {
  log("生成签名 keystore（只做一次，之后复用）");
  const gen = spawnSync(
    keytool,
    [
      "-genkeypair",
      "-keystore", keystore,
      "-alias", "novel",
      "-keyalg", "RSA",
      "-keysize", "2048",
      "-validity", "10000",
      "-storepass", "novelreader",
      "-keypass", "novelreader",
      "-dname", "CN=Novel Reader, OU=local, O=local, L=local, ST=local, C=CN",
      "-noprompt",
    ],
    { stdio: "inherit", env: process.env, shell: false },
  );
  if (gen.status !== 0) die("生成 keystore 失败（keytool）");
}

// 只保留最新一版，避免下载接口拿到旧包
for (const name of fs.readdirSync(outDir)) {
  if (name.endsWith(".apk") || name.endsWith(".apk.idsig")) fs.rmSync(path.join(outDir, name), { force: true });
}

const finalApk = path.join(outDir, `novel-reader-${versionName}.apk`);
run("签名 APK", runtimeJava, [
  "-jar", apksignerJar,
  "sign",
  "--ks", keystore,
  "--ks-key-alias", "novel",
  "--ks-pass", "pass:novelreader",
  "--key-pass", "pass:novelreader",
  "--out", finalApk,
  alignedApk,
]);

run("校验签名", runtimeJava, ["-jar", apksignerJar, "verify", "--print-certs", finalApk]);

const size = fs.statSync(finalApk).size;
log(`完成：${finalApk}`);
log(`大小：${(size / 1024 / 1024).toFixed(2)} MB · versionName ${versionName} · versionCode ${versionCode}`);
log(`安装：adb install -r "${finalApk}"`);
