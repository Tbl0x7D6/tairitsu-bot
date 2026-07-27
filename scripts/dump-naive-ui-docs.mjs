import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";

const root = resolve(import.meta.dirname, "..");
const lockPath = join(root, "docs", "naive-ui.lock.json");
const lock = JSON.parse(await readFile(lockPath, "utf8"));
const cacheRoot = join(root, ".cache", "naive-ui-docs");
const destination = join(cacheRoot, lock.version);
const force = process.argv.includes("--force");
const componentEntryPattern =
  /^src\/[^/]+\/demos\/zhCN\/index\.demo-entry\.md$/;

await verifyPackageVersion();

if (!force && (await cacheIsCurrent())) {
  console.log(`Naive UI ${lock.version} docs already cached at ${destination}`);
  process.exit(0);
}

await mkdir(cacheRoot, { recursive: true });
const staging = await mkdtemp(join(cacheRoot, ".tmp-"));

try {
  await verifyRemoteTag();
  const response = await fetch(lock.archiveUrl, {
    headers: { "user-agent": "sakiko-bot-doc-dump" },
  });
  if (!response.ok || !response.body) {
    throw new Error(
      `download failed: ${response.status} ${response.statusText}`,
    );
  }

  const extract = tar.extract();
  const files = [];
  extract.on("entry", (header, stream, next) => {
    void consumeEntry(header, stream, files).then(next, (error) => {
      extract.destroy(error);
    });
  });

  await pipeline(Readable.fromWeb(response.body), createGunzip(), extract);

  const counts = countDocs(files);
  for (const [key, expected] of Object.entries(lock.expected)) {
    if (counts[key] !== expected) {
      throw new Error(`${key}: expected ${expected}, received ${counts[key]}`);
    }
  }

  const components = files
    .filter((file) => componentEntryPattern.test(file.path))
    .map((file) => {
      const slug = file.path.split("/")[1];
      const title =
        file.content.toString("utf8").match(/^#\s+(.+)$/m)?.[1] ?? slug;
      const demos = files.filter(
        (candidate) =>
          candidate.path.startsWith(`src/${slug}/demos/zhCN/`) &&
          candidate.path.endsWith(".demo.vue"),
      ).length;
      return { slug, title, demos };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));

  const manifest = {
    generatedAt: new Date().toISOString(),
    source: {
      version: lock.version,
      tag: lock.tag,
      commit: lock.commit,
      archiveUrl: lock.archiveUrl,
    },
    counts,
    files: files
      .map(({ path, content }) => ({
        path,
        bytes: content.byteLength,
        sha256: createHash("sha256").update(content).digest("hex"),
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };

  await writeFile(
    join(staging, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeFile(join(staging, "INDEX.md"), renderIndex(components, counts));

  await rm(destination, { recursive: true, force: true });
  await rename(staging, destination);
  console.log(
    `Cached Naive UI ${lock.version}: ${counts.componentEntries} component entries, ` +
      `${counts.componentDemos} demos, ${counts.guideFiles} guide files`,
  );
  console.log(destination);
} catch (error) {
  await rm(staging, { recursive: true, force: true });
  throw error;
}

function selectedPath(path) {
  return (
    [
      "LICENSE",
      "README.zh-CN.md",
      "CHANGELOG.zh-CN.md",
      "demo/store/menu-options.js",
      "demo/routes/routes.js",
    ].includes(path) ||
    /^demo\/pages\/docs\/[^/]+\/zhCN\/.+/.test(path) ||
    /^src\/[^/]+\/demos\/zhCN\/.+/.test(path)
  );
}

async function consumeEntry(header, stream, files) {
  if (header.type !== "file") {
    stream.resume();
    return;
  }
  const path = header.name.split("/").slice(1).join("/");
  if (!selectedPath(path)) {
    stream.resume();
    return;
  }
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const content = Buffer.concat(chunks);
  const output = safeOutputPath(staging, path);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, content);
  files.push({ path, content });
}

function safeOutputPath(base, path) {
  const normalized = normalize(path);
  if (
    normalized.startsWith(`..${sep}`) ||
    normalized === ".." ||
    normalized.startsWith(sep)
  ) {
    throw new Error(`unsafe archive path: ${path}`);
  }
  const output = resolve(base, normalized);
  if (relative(base, output).startsWith("..")) {
    throw new Error(`archive path escaped destination: ${path}`);
  }
  return output;
}

function countDocs(files) {
  return {
    componentEntries: files.filter((file) =>
      componentEntryPattern.test(file.path),
    ).length,
    componentDemos: files.filter((file) =>
      /^src\/[^/]+\/demos\/zhCN\/.+\.demo\.vue$/.test(file.path),
    ).length,
    guideFiles: files.filter((file) =>
      /^demo\/pages\/docs\/[^/]+\/zhCN\/.+/.test(file.path),
    ).length,
    totalFiles: files.length,
  };
}

function renderIndex(components, counts) {
  const rows = components
    .map(({ slug, title, demos }) => `| ${slug} | ${title} | ${demos} |`)
    .join("\n");
  return `# Naive UI ${lock.version} 中文文档索引

- Tag: \`${lock.tag}\`
- Commit: \`${lock.commit}\`
- 组件入口：${counts.componentEntries}
- 中文示例：${counts.componentDemos}
- 中文指南文件：${counts.guideFiles}

| 路径 | 标题 | 示例数 |
| --- | --- | ---: |
${rows}
`;
}

async function verifyPackageVersion() {
  const packagePath = join(root, "web", "package.json");
  const pkg = JSON.parse(await readFile(packagePath, "utf8"));
  const declared = pkg.dependencies?.["naive-ui"];
  if (declared !== lock.version) {
    throw new Error(
      `web uses naive-ui ${declared ?? "(missing)"}, but docs are locked to ${lock.version}`,
    );
  }
}

async function verifyRemoteTag() {
  const refUrl = `https://api.github.com/repos/tusen-ai/naive-ui/git/ref/tags/${encodeURIComponent(lock.tag)}`;
  const response = await fetch(refUrl, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "sakiko-bot-doc-dump",
    },
  });
  if (!response.ok) {
    throw new Error(`tag verification failed: ${response.status}`);
  }
  const ref = await response.json();
  let sha = ref.object?.sha;
  if (ref.object?.type === "tag" && ref.object?.url) {
    const tagResponse = await fetch(ref.object.url, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "sakiko-bot-doc-dump",
      },
    });
    if (!tagResponse.ok) {
      throw new Error(
        `annotated tag verification failed: ${tagResponse.status}`,
      );
    }
    sha = (await tagResponse.json()).object?.sha;
  }
  if (sha !== lock.commit) {
    throw new Error(
      `tag ${lock.tag} points to ${sha}, expected ${lock.commit}`,
    );
  }
}

async function cacheIsCurrent() {
  try {
    const manifest = JSON.parse(
      await readFile(join(destination, "manifest.json"), "utf8"),
    );
    await stat(join(destination, "INDEX.md"));
    const metadataMatches =
      manifest.source?.version === lock.version &&
      manifest.source?.commit === lock.commit &&
      Object.entries(lock.expected).every(
        ([key, expected]) => manifest.counts?.[key] === expected,
      ) &&
      manifest.files?.length === manifest.counts?.totalFiles;
    if (!metadataMatches) return false;
    for (const file of manifest.files) {
      const content = await readFile(safeOutputPath(destination, file.path));
      const digest = createHash("sha256").update(content).digest("hex");
      if (content.byteLength !== file.bytes || digest !== file.sha256)
        return false;
    }
    return true;
  } catch {
    return false;
  }
}
