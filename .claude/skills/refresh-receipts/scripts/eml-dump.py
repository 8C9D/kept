#!/usr/bin/env python3
"""Read saved .eml files without a mail client.

  eml-dump.py <file.eml>...               print headers, body text, attachments
  eml-dump.py --extract <dir> <file.eml>  also write body.html and every
                                          attachment into <dir>
  eml-dump.py --html <page.html>...       print a saved web page as text

Standard library only. Nothing is fetched: remote images in a body are never
loaded, and nothing is written unless --extract names a directory.

The body text is the message's own text part, or its HTML with the tags
removed, table cells separated by " | " so a label stays beside its amount.
"""
import email
import email.policy
import html
import os
import re
import sys
from html.parser import HTMLParser

BLOCK = {"p", "div", "tr", "br", "li", "h1", "h2", "h3", "h4", "table", "hr"}
CELL = {"td", "th"}
HIDDEN = {"style", "script", "head", "title"}


class Text(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in HIDDEN:
            self.hidden += 1
        elif tag in BLOCK:
            self.out.append("\n")
        elif tag in CELL:
            self.out.append(" | ")

    def handle_endtag(self, tag):
        if tag in HIDDEN and self.hidden:
            self.hidden -= 1
        elif tag in BLOCK:
            self.out.append("\n")

    def handle_data(self, data):
        if not self.hidden:
            self.out.append(data)


def html_to_text(markup):
    parser = Text()
    parser.feed(markup)
    text = "".join(parser.out).replace("\xa0", " ").replace("‌", "")
    lines = [re.sub(r"[ \t]+", " ", line).strip(" |") for line in text.splitlines()]
    kept, blank = [], False
    for line in lines:
        if line:
            kept.append(line)
            blank = False
        elif not blank:
            kept.append("")
            blank = True
    return "\n".join(kept).strip()


def safe_name(name, fallback):
    name = os.path.basename(name or fallback)
    return re.sub(r"[^A-Za-z0-9._-]+", "_", name)[:120] or fallback


def dump(path, extract_dir):
    with open(path, "rb") as handle:
        message = email.message_from_binary_file(handle, policy=email.policy.default)

    print("=" * 78)
    print(f"File: {path}")
    for header in ("Date", "From", "To", "Subject", "Message-ID"):
        print(f"{header}: {message.get(header, '')}")

    plain, rich, attachments = None, None, []
    for part in message.walk():
        if part.is_multipart():
            continue
        kind = part.get_content_type()
        filename = part.get_filename()
        disposition = part.get_content_disposition()
        if disposition == "attachment" or (filename and not kind.startswith("text/")):
            attachments.append(part)
        elif kind == "text/plain" and plain is None:
            plain = part.get_content()
        elif kind == "text/html" and rich is None:
            rich = part.get_content()

    if attachments:
        print("Attachments:")
        for index, part in enumerate(attachments, 1):
            payload = part.get_payload(decode=True) or b""
            print(f"  {index}. {part.get_filename() or '(unnamed)'}  {part.get_content_type()}  {len(payload)} bytes")
    else:
        print("Attachments: none")

    body = html_to_text(rich) if rich is not None else (plain or "").strip()
    print(f"\n--- body ({'html' if rich is not None else 'plain'}, {len(body)} chars) ---")
    print(body)

    if extract_dir:
        os.makedirs(extract_dir, mode=0o700, exist_ok=True)
        written = []
        if rich is not None:
            target = os.path.join(extract_dir, "body.html")
            # A charset declaration first, so a headless browser renders the
            # saved body the way the mail client did.
            with open(target, "w", encoding="utf-8") as out:
                out.write('<meta charset="utf-8">\n' + rich)
            written.append(target)
        elif plain is not None:
            target = os.path.join(extract_dir, "body.html")
            with open(target, "w", encoding="utf-8") as out:
                out.write(
                    '<meta charset="utf-8">\n<pre style="white-space:pre-wrap;font:13px monospace">'
                    + html.escape(plain)
                    + "</pre>"
                )
            written.append(target)
        for index, part in enumerate(attachments, 1):
            name = safe_name(part.get_filename(), f"attachment-{index}")
            target = os.path.join(extract_dir, f"{index:02d}-{name}")
            with open(target, "wb") as out:
                out.write(part.get_payload(decode=True) or b"")
            written.append(target)
        print("\n--- extracted ---")
        for target in written:
            print(f"  {target}  {os.path.getsize(target)} bytes")


def main(argv):
    extract_dir = None
    if argv[:1] == ["--html"]:
        # A saved web page (an order or receipt page): the same text reading.
        for path in argv[1:]:
            print("=" * 78)
            print(f"File: {path}")
            with open(path, encoding="utf-8", errors="replace") as handle:
                print(html_to_text(handle.read()))
        return 0 if argv[1:] else 2
    if argv[:1] == ["--extract"]:
        if len(argv) != 3:
            print("usage: eml-dump.py --extract <dir> <file.eml>", file=sys.stderr)
            return 2
        extract_dir, argv = argv[1], argv[2:]
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    for path in argv:
        dump(path, extract_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
