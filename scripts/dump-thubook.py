#!/usr/bin/env python3
"""Dump THUBook pages into generic JSONL knowledge chunks.

This is a temporary, standalone crawler. It uses only the Python standard
library and does not participate in the bot runtime or package dependencies.

Usage:
    python3 scripts/dump-thubook.py
    python3 scripts/dump-thubook.py --max-pages 5 --delay-ms 500
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from typing import Iterable


ROOT = Path(__file__).resolve().parent.parent
CACHE_ROOT = ROOT / ".cache"
DEFAULT_OUTPUT = CACHE_ROOT / "knowledge" / "thubook"
BASE_URL = "https://thubook.help/thubook/"
ROBOTS_URL = "https://thubook.help/robots.txt"
SITEMAP_URL = "https://thubook.help/sitemap.xml"
USER_AGENT = (
    "sakiko-bot-document-dump/0.1 "
    "(+private search index; contact site owner via thubook.help)"
)
MAX_RESPONSE_BYTES = 10_000_000
VOID_TAGS = {
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
}
CONTENT_TAGS = {
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p",
    "blockquote",
    "li",
    "pre",
    "table",
    "img",
}
IGNORED_TAGS = {"script", "style", "svg"}
IGNORED_CLASSES = {
    "header-anchor",
    "external-link-icon",
    "external-link-icon-sr-only",
    "sr-only",
}


@dataclass
class Node:
    tag: str
    attrs: dict[str, str]
    children: list[Node | str] = field(default_factory=list)


@dataclass(frozen=True)
class SitemapEntry:
    url: str
    last_modified: str | None


@dataclass
class Section:
    headings: list[str]
    text: str


@dataclass
class Page:
    id: str
    url: str
    last_modified: str | None
    title: str
    text: str
    content_sha256: str
    sections: list[Section]


class ContentTreeParser(HTMLParser):
    """Build a tiny DOM for the first VuePress content container only."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root: Node | None = None
        self.stack: list[Node] = []

    def handle_starttag(
        self, tag: str, attrs: list[tuple[str, str | None]]
    ) -> None:
        values = {key: value or "" for key, value in attrs}
        if not self.stack:
            classes = set(values.get("class", "").split())
            if self.root is None and tag == "div" and "theme-hope-content" in classes:
                self.root = Node(tag, values)
                self.stack.append(self.root)
            return

        node = Node(tag, values)
        self.stack[-1].children.append(node)
        if tag not in VOID_TAGS:
            self.stack.append(node)

    def handle_startendtag(
        self, tag: str, attrs: list[tuple[str, str | None]]
    ) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        if not self.stack:
            return
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                return

    def handle_data(self, data: str) -> None:
        if self.stack and data:
            self.stack[-1].children.append(data)


class RateLimitedFetcher:
    def __init__(self, delay_ms: int, timeout_ms: int) -> None:
        self.delay_seconds = delay_ms / 1000
        self.timeout_seconds = timeout_ms / 1000
        self.lock = threading.Lock()
        self.next_start = 0.0

    def fetch(self, url: str, accept: str) -> str:
        last_error: Exception | None = None
        for attempt in range(1, 4):
            self._wait_for_turn()
            request = urllib.request.Request(
                normalize_url(url),
                headers={"Accept": accept, "User-Agent": USER_AGENT},
            )
            try:
                with urllib.request.urlopen(
                    request, timeout=self.timeout_seconds
                ) as response:
                    data = response.read(MAX_RESPONSE_BYTES + 1)
                    if len(data) > MAX_RESPONSE_BYTES:
                        raise RuntimeError(
                            f"response exceeded {MAX_RESPONSE_BYTES} bytes"
                        )
                    charset = response.headers.get_content_charset() or "utf-8"
                    return data.decode(charset, errors="replace")
            except Exception as error:  # urllib exposes several unrelated errors
                last_error = error
                if attempt < 3:
                    retry_seconds = attempt * 0.75
                    print(
                        f"Retrying {url} in {retry_seconds:.2f}s ({error})",
                        file=sys.stderr,
                    )
                    time.sleep(retry_seconds)
        assert last_error is not None
        raise last_error

    def _wait_for_turn(self) -> None:
        with self.lock:
            now = time.monotonic()
            wait = max(0.0, self.next_start - now)
            if wait:
                time.sleep(wait)
            self.next_start = time.monotonic() + self.delay_seconds


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help="output directory below .cache/ (default: .cache/knowledge/thubook)",
    )
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--delay-ms", type=int, default=300)
    parser.add_argument("--timeout-ms", type=int, default=20_000)
    parser.add_argument("--max-pages", type=int)
    parser.add_argument("--chunk-chars", type=int, default=1_200)
    parser.add_argument("--overlap-chars", type=int, default=120)
    args = parser.parse_args()
    require_range("concurrency", args.concurrency, 1, 8)
    require_range("delay-ms", args.delay_ms, 100, 10_000)
    require_range("timeout-ms", args.timeout_ms, 1_000, 120_000)
    require_range("chunk-chars", args.chunk_chars, 400, 4_000)
    require_range(
        "overlap-chars", args.overlap_chars, 0, args.chunk_chars // 3
    )
    if args.max_pages is not None:
        require_range("max-pages", args.max_pages, 1, 1_000_000)
    args.output = (ROOT / args.output).resolve() if not args.output.is_absolute() else args.output.resolve()
    assert_safe_output(args.output)
    return args


def require_range(name: str, value: int, minimum: int, maximum: int) -> None:
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}")


def assert_safe_output(output: Path) -> None:
    try:
        relative = output.relative_to(CACHE_ROOT.resolve())
    except ValueError as error:
        raise ValueError("output must be below this project's .cache/") from error
    if not relative.parts:
        raise ValueError("output must be a child directory of .cache/")


def normalize_url(value: str) -> str:
    parts = urllib.parse.urlsplit(value)
    path = urllib.parse.quote(urllib.parse.unquote(parts.path), safe="/%:@")
    query = urllib.parse.quote(urllib.parse.unquote(parts.query), safe="=&?/%:@")
    return urllib.parse.urlunsplit(
        (parts.scheme, parts.netloc, path, query, parts.fragment)
    )


def parse_robots(text: str) -> tuple[list[tuple[str, str]], dict[str, str]]:
    groups: list[tuple[list[str], list[tuple[str, str]]]] = []
    agents: list[str] = []
    directives: list[tuple[str, str]] = []

    def flush() -> None:
        nonlocal agents, directives
        if agents:
            groups.append((agents, directives))
        agents = []
        directives = []

    for raw_line in text.splitlines():
        line = re.sub(r"\s+#.*$", "", raw_line).strip()
        if not line or ":" not in line:
            continue
        key, value = (part.strip() for part in line.split(":", 1))
        key = key.lower()
        if key == "user-agent":
            if directives:
                flush()
            agents.append(value.lower())
        elif agents:
            directives.append((key, value))
    flush()

    wildcard = [rules for names, rules in groups if "*" in names]
    flattened = [directive for rules in wildcard for directive in rules]
    crawl_rules = [
        directive for directive in flattened if directive[0] in {"allow", "disallow"}
    ]
    signals: dict[str, str] = {}
    for key, value in flattened:
        if key != "content-signal":
            continue
        for item in value.split(","):
            if "=" in item:
                signal, setting = (part.strip() for part in item.split("=", 1))
                signals[signal] = setting
    return crawl_rules, signals


def robots_allows(path: str, rules: list[tuple[str, str]]) -> bool:
    matches: list[tuple[int, bool]] = []
    for kind, pattern in rules:
        if not pattern:
            continue
        anchored = pattern.endswith("$")
        body = pattern[:-1] if anchored else pattern
        expression = "^" + ".*".join(re.escape(part) for part in body.split("*"))
        if anchored:
            expression += "$"
        if re.search(expression, path):
            matches.append((len(body), kind == "allow"))
    if not matches:
        return True
    matches.sort(key=lambda match: (match[0], match[1]), reverse=True)
    return matches[0][1]


def assert_reference_indexing_allowed(
    rules: list[tuple[str, str]], signals: dict[str, str]
) -> None:
    if signals.get("search") == "no":
        raise RuntimeError("robots.txt forbids building a search index")
    if signals.get("ai-input") == "no":
        raise RuntimeError("robots.txt forbids retrieval-augmented AI use")
    if signals.get("use") in {"no", "none"}:
        raise RuntimeError("robots.txt forbids AI use of the content")
    if not robots_allows(urllib.parse.urlsplit(BASE_URL).path, rules):
        raise RuntimeError("robots.txt disallows /thubook/")


def parse_sitemap(xml: str) -> list[SitemapEntry]:
    root = ET.fromstring(xml)
    entries: list[SitemapEntry] = []
    seen: set[str] = set()
    for element in root.findall("{*}url"):
        location = element.findtext("{*}loc", "").strip()
        if not location:
            continue
        url = normalize_url(location)
        if url in seen:
            continue
        seen.add(url)
        last_modified = element.findtext("{*}lastmod", "").strip() or None
        entries.append(SitemapEntry(url, last_modified))
    return entries


def in_scope(value: str) -> bool:
    url = urllib.parse.urlsplit(value)
    base = urllib.parse.urlsplit(BASE_URL)
    return (
        url.scheme == "https"
        and url.netloc == base.netloc
        and url.path.startswith(base.path)
        and not url.query
        and not url.fragment
    )


def extract_page(html: str, entry: SitemapEntry) -> Page | None:
    parser = ContentTreeParser()
    parser.feed(html)
    root = parser.root
    if root is None:
        raise RuntimeError("missing .theme-hope-content")

    sections: list[Section] = []
    headings: list[str] = []
    lines: list[str] = []
    title = ""

    def flush() -> None:
        nonlocal lines
        text = normalize_text("\n".join(lines))
        if text:
            sections.append(Section(list(headings), text))
        lines = []

    for node, ancestors in walk_nodes(root):
        tag = node.tag
        if tag not in CONTENT_TAGS or ignored(node):
            continue
        if tag.startswith("h") and len(tag) == 2 and tag[1].isdigit():
            flush()
            heading = node_text(node)
            if not heading:
                continue
            level = int(tag[1])
            headings[:] = headings[: level - 1]
            while len(headings) < level - 1:
                headings.append("")
            headings.append(heading)
            headings[:] = [value for value in headings if value]
            if not title:
                title = heading
            continue

        if any(ancestor.tag == "table" for ancestor in ancestors) and tag != "table":
            continue
        if tag == "p" and any(
            ancestor.tag in {"li", "blockquote"} for ancestor in ancestors
        ):
            continue
        if tag == "pre" and any(ancestor.tag == "pre" for ancestor in ancestors):
            continue
        if tag == "img":
            # Most pages use filename-like alt text. Without downloading/OCR the
            # image contributes no searchable knowledge, so omit it entirely.
            continue
        if tag == "table":
            rows = table_rows(node)
            if rows:
                lines.append("\n".join(rows))
            continue

        text = node_text(node, skip_tags={"ul", "ol"} if tag == "li" else set())
        if not text:
            continue
        if tag == "blockquote":
            lines.append(f"> {text}")
        elif tag == "li":
            lines.append(f"- {text}")
        else:
            lines.append(text)
    flush()

    if not sections:
        return None
    if not title:
        title = sections[0].headings[0] if sections[0].headings else "Untitled"
    text = "\n\n".join(section.text for section in sections)
    return Page(
        id=digest(entry.url)[:24],
        url=entry.url,
        last_modified=entry.last_modified,
        title=title,
        text=text,
        content_sha256=digest(text),
        sections=sections,
    )


def walk_nodes(
    node: Node, ancestors: tuple[Node, ...] = ()
) -> Iterable[tuple[Node, tuple[Node, ...]]]:
    yield node, ancestors
    for child in node.children:
        if isinstance(child, Node):
            yield from walk_nodes(child, ancestors + (node,))


def ignored(node: Node) -> bool:
    classes = set(node.attrs.get("class", "").split())
    return node.tag in IGNORED_TAGS or bool(classes & IGNORED_CLASSES)


def node_text(node: Node, skip_tags: set[str] | None = None) -> str:
    skipped = skip_tags or set()

    def collect(value: Node | str) -> str:
        if isinstance(value, str):
            return value
        if value.tag in skipped or ignored(value):
            return ""
        if value.tag == "br":
            return "\n"
        return "".join(collect(child) for child in value.children)

    return normalize_text(collect(node))


def table_rows(table: Node) -> list[str]:
    rows: list[str] = []
    for row, _ in walk_nodes(table):
        if row.tag != "tr":
            continue
        cells = [
            node_text(child)
            for child in row.children
            if isinstance(child, Node) and child.tag in {"th", "td"}
        ]
        cells = [cell for cell in cells if cell]
        if cells:
            rows.append(" | ".join(cells))
    return rows


def normalize_text(value: str) -> str:
    value = value.replace("\u00a0", " ")
    value = re.sub(r"[\u200b-\u200d\ufeff]", "", value)
    lines = [re.sub(r"[\t ]+", " ", line).strip() for line in value.splitlines()]
    return "\n".join(line for line in lines if line).strip()


def chunk_pages(
    pages: list[Page], chunk_chars: int, overlap_chars: int
) -> list[dict[str, object]]:
    chunks: list[dict[str, object]] = []
    for page in pages:
        for section_index, section in enumerate(page.sections):
            for part_index, text in enumerate(
                split_text(section.text, chunk_chars, overlap_chars)
            ):
                identity = f"{page.url}\n{section_index}\n{part_index}"
                chunks.append(
                    {
                        "id": digest(identity)[:24],
                        "title": page.title,
                        "headings": section.headings,
                        "text": text,
                        "lastModified": page.last_modified,
                    }
                )
    return chunks


def split_text(text: str, maximum: int, overlap: int) -> list[str]:
    if len(text) <= maximum:
        return [text]
    parts: list[str] = []
    start = 0
    while start < len(text):
        end = min(len(text), start + maximum)
        if end < len(text):
            minimum = start + int(maximum * 0.6)
            for candidate in range(end, minimum - 1, -1):
                if text[candidate - 1] in "\n。！？；.!?;":
                    end = candidate
                    break
        part = text[start:end].strip()
        if part:
            parts.append(part)
        if end >= len(text):
            break
        start = max(start + 1, end - overlap)
    return parts


def publish(
    output: Path,
    pages: list[Page],
    chunks: list[dict[str, object]],
    skipped: list[dict[str, object]],
    signals: dict[str, str],
    args: argparse.Namespace,
    discovered_pages: int,
    selected_pages: int,
) -> None:
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    staging = Path(tempfile.mkdtemp(prefix=".thubook-", dir=output.parent))
    try:
        page_records = [
            {
                "id": page.id,
                "url": page.url,
                "lastModified": page.last_modified,
                "title": page.title,
                "text": page.text,
                "contentSha256": page.content_sha256,
                "sections": [
                    {"headings": section.headings, "text": section.text}
                    for section in page.sections
                ],
            }
            for page in pages
        ]
        pages_text = json_lines(page_records)
        chunks_text = json_lines(chunks)
        write_private(staging / "pages.jsonl", pages_text)
        write_private(staging / "chunks.jsonl", chunks_text)
        manifest = {
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "source": {
                "baseUrl": BASE_URL,
                "robotsUrl": ROBOTS_URL,
                "sitemapUrl": SITEMAP_URL,
                "contentSignals": signals,
                "usage": "search index and reference-only retrieval; not model training",
            },
            "format": {
                "knowledgeFile": "chunks.jsonl",
                "requiredFields": ["id", "title", "headings", "text"],
            },
            "parameters": {
                "concurrency": args.concurrency,
                "delayMs": args.delay_ms,
                "timeoutMs": args.timeout_ms,
                "chunkChars": args.chunk_chars,
                "overlapChars": args.overlap_chars,
            },
            "counts": {
                "discoveredPages": discovered_pages,
                "selectedPages": selected_pages,
                "crawledPages": len(pages),
                "skippedPages": len(skipped),
                "sections": sum(len(page.sections) for page in pages),
                "chunks": len(chunks),
                "sourceCharacters": sum(len(page.text) for page in pages),
            },
            "skipped": skipped,
            "files": {
                "pages.jsonl": file_record(pages_text),
                "chunks.jsonl": file_record(chunks_text),
            },
        }
        write_private(
            staging / "manifest.json",
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        )
        if output.exists():
            shutil.rmtree(output)
        staging.rename(output)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def write_private(path: Path, contents: str) -> None:
    path.write_text(contents, encoding="utf-8")
    path.chmod(0o600)


def json_lines(records: Iterable[object]) -> str:
    return "".join(
        json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
        for record in records
    )


def file_record(contents: str) -> dict[str, object]:
    return {
        "bytes": len(contents.encode("utf-8")),
        "sha256": digest(contents),
    }


def digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def main() -> None:
    args = parse_args()
    fetcher = RateLimitedFetcher(args.delay_ms, args.timeout_ms)
    robots_text = fetcher.fetch(ROBOTS_URL, "text/plain")
    rules, signals = parse_robots(robots_text)
    assert_reference_indexing_allowed(rules, signals)
    sitemap_text = fetcher.fetch(SITEMAP_URL, "application/xml,text/xml")
    discovered = [entry for entry in parse_sitemap(sitemap_text) if in_scope(entry.url)]
    selected = [
        entry
        for entry in discovered
        if robots_allows(urllib.parse.urlsplit(entry.url).path, rules)
    ]
    if args.max_pages is not None:
        selected = selected[: args.max_pages]
    if not selected:
        raise RuntimeError("sitemap contains no allowed /thubook/ pages")

    print(
        f"Dumping {len(selected)} pages from {BASE_URL} "
        f"(concurrency={args.concurrency}, delay={args.delay_ms}ms)",
        file=sys.stderr,
    )
    pages: list[Page | None] = [None] * len(selected)
    skipped: list[dict[str, object]] = []
    failures: list[tuple[str, str]] = []

    def crawl(index: int, entry: SitemapEntry) -> tuple[int, Page | None]:
        html = fetcher.fetch(entry.url, "text/html")
        return index, extract_page(html, entry)

    with ThreadPoolExecutor(max_workers=args.concurrency) as executor:
        futures = {
            executor.submit(crawl, index, entry): (index, entry)
            for index, entry in enumerate(selected)
        }
        for future in as_completed(futures):
            index, entry = futures[future]
            try:
                _, page = future.result()
                if page is None:
                    skipped.append(
                        {
                            "url": entry.url,
                            "lastModified": entry.last_modified,
                            "reason": "empty taxonomy page",
                        }
                    )
                    print(
                        f"[{index + 1}/{len(selected)}] SKIPPED empty taxonomy page {entry.url}",
                        file=sys.stderr,
                    )
                else:
                    pages[index] = page
                    print(
                        f"[{index + 1}/{len(selected)}] {page.title} "
                        f"({len(page.text)} chars, {len(page.sections)} sections)",
                        file=sys.stderr,
                    )
            except Exception as error:
                failures.append((entry.url, str(error)))
                print(
                    f"[{index + 1}/{len(selected)}] FAILED {entry.url}: {error}",
                    file=sys.stderr,
                )

    if failures:
        details = "\n".join(f"- {url}: {error}" for url, error in failures)
        raise RuntimeError(
            f"dump failed for {len(failures)} page(s); output was not replaced:\n{details}"
        )

    completed = [page for page in pages if page is not None]
    chunks = chunk_pages(completed, args.chunk_chars, args.overlap_chars)
    publish(
        args.output,
        completed,
        chunks,
        sorted(skipped, key=lambda item: str(item["url"])),
        signals,
        args,
        len(discovered),
        len(selected),
    )
    print(
        f"Wrote {len(completed)} pages and {len(chunks)} chunks to {args.output}"
        + (f" ({len(skipped)} empty taxonomy pages skipped)" if skipped else "")
    )


if __name__ == "__main__":
    main()
